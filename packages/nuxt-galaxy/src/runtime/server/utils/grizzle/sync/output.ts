import type { SupabaseClient } from '@supabase/supabase-js'
import type { Layer } from 'effect'
import type { Database } from '../../../../types/database'
import * as bt from 'blendtype'
import { Data, Effect } from 'effect'
import { datasetStoragePath } from '../storage-path'
import { logStreamBytes } from '../stream-log'
import { uploadStreamToStorage } from '../supabase'

// Sync trace fields: see docs/LOGGING-SPEC.md ## Sync trace field allowlist

export class SyncOutputError extends Data.TaggedError('SyncOutputError')<{
  readonly message: string
  readonly cause?: unknown
}> {}

async function updateStorageObjectOwner(
  supabase: SupabaseClient<Database>,
  ownerId: string,
  objectId: string,
): Promise<{ data: unknown, error: { message: string } | null }> {
  // The generated Database type does not include the Supabase storage schema,
  // so we cast to a minimal schema-aware client for this single operation.
  const storageClient = supabase as unknown as SupabaseClient<{
    storage: {
      Tables: {
        objects: {
          Update: { owner?: string }
        }
      }
    }
  }>
  return storageClient
    .schema('storage')
    .from('objects')
    .update({ owner: ownerId })
    .eq('id', objectId)
}

export function syncOutputDatasetEffect(
  galaxyDatasetId: string,
  analysisId: number,
  historyId: number,
  jobId: number,
  ownerId: string,
  supabase: SupabaseClient<Database>,
  galaxyLayer: Layer.Layer<bt.GalaxyFetch>,
): Effect.Effect<void, SyncOutputError, never> {
  return Effect.gen(function* () {
    // The dataset row itself is what tells an existing output from a new one
    // (#263): an attempt writes it first and the analysis_outputs row second,
    // and one that stops between the two writes leaves a dataset row a lookup
    // through analysis_outputs could never see — which sent every later
    // attempt down the new-dataset path to fail on the
    // unique(history_id, galaxy_id) constraint, forever. The optional embed
    // carries the analysis_outputs row for this job when there is one; its
    // job_id filter keeps another job's output out of it.
    const { data: existing, error: existingError } = yield* Effect.tryPromise({
      try: () =>
        supabase
          .schema('galaxy')
          .from('datasets')
          .select('id, storage_object_id, analysis_outputs!left(id, state)')
          .eq('history_id', historyId)
          .eq('galaxy_id', galaxyDatasetId)
          .eq('analysis_outputs.job_id', jobId)
          .maybeSingle(),
      catch: error =>
        new SyncOutputError({
          message: `Failed to query existing output dataset: ${error instanceof Error ? error.message : String(error)}`,
        }),
    })

    if (existingError) {
      yield* Effect.logError('failed to query existing output dataset', { message: existingError.message })
      return yield* Effect.fail(
        new SyncOutputError({ message: `Failed to query existing output dataset: ${existingError.message}` }),
      )
    }

    // The analysis_outputs row for this job: absent for a dataset row an
    // interrupted attempt left orphaned, which is the case #263 heals.
    const output = existing?.analysis_outputs?.[0] ?? null

    const { data: history, error: historyError } = yield* Effect.tryPromise({
      try: () =>
        supabase
          .schema('galaxy')
          .from('histories')
          .select('galaxy_id')
          .eq('id', historyId)
          .single(),
      catch: error =>
        new SyncOutputError({
          message: `Failed to query history: ${error instanceof Error ? error.message : String(error)}`,
        }),
    })

    if (historyError) {
      yield* Effect.logError('failed to query history', { message: historyError.message })
      return yield* Effect.fail(
        new SyncOutputError({ message: `Failed to query history: ${historyError.message}` }),
      )
    }

    if (!history) {
      return yield* Effect.fail(
        new SyncOutputError({ message: `History ${historyId} not found` }),
      )
    }

    const historyGalaxyId = history.galaxy_id

    const galaxyDataset = yield* bt
      .getDatasetEffect(galaxyDatasetId, historyGalaxyId)
      .pipe(
        Effect.mapError(error =>
          // The cause rides along: a timed-out Galaxy call keeps its
          // `TimeoutError` under the domain error, which is how the sync
          // contract describes a timed-out call (#238).
          new SyncOutputError({
            message: `Failed to fetch dataset from Galaxy: ${error instanceof Error ? error.message : String(error)}`,
            cause: error,
          }),
        ),
        Effect.provide(galaxyLayer),
      )

    if (existing && output && existing.storage_object_id && output.state === galaxyDataset.state) {
      yield* Effect.logDebug('output dataset unchanged, skipping upload', { datasetId: galaxyDatasetId })
      return
    }

    // An orphaned row that already holds the stored file and that Galaxy
    // still reports `ok` needs no download (#263): only an `ok` dataset is
    // ever uploaded and `ok` is terminal in Galaxy, so the stored file is
    // already the final content. The missing analysis_outputs row is the
    // only write left; the dataset row keeps its file as it is. Any other
    // orphaned row goes through the changed-output path below, like any
    // other existing dataset.
    if (existing && !output && existing.storage_object_id && galaxyDataset.state === 'ok') {
      const { error: outputInsertError } = yield* Effect.tryPromise({
        try: () =>
          supabase
            .schema('galaxy')
            .from('analysis_outputs')
            .insert({
              analysis_id: analysisId,
              dataset_id: existing.id,
              job_id: jobId,
              state: galaxyDataset.state,
            }),
        catch: error =>
          new SyncOutputError({
            message: `Failed to insert analysis output: ${error instanceof Error ? error.message : String(error)}`,
          }),
      })

      if (outputInsertError) {
        return yield* Effect.fail(
          new SyncOutputError({ message: `Failed to insert analysis output: ${outputInsertError.message}` }),
        )
      }

      yield* Effect.logInfo('orphaned output dataset completed', {
        datasetId: galaxyDatasetId,
        reusedStoredFile: true,
      })
      return
    }

    const isTerminalOk = galaxyDataset.state === 'ok'

    let storageObjectId: string | null = null
    let storagePath: string | null = null

    if (isTerminalOk) {
      const downloadResult = yield* Effect.gen(function* () {
        const context = yield* Effect.context()
        yield* Effect.logDebug('dataset download started', {
          analysisId,
          ownerId,
          galaxyInvocationId: null,
          historyId: historyGalaxyId,
          jobId,
          datasetId: galaxyDatasetId,
        })
        const stream = yield* bt
          .downloadDatasetStreamEffect(historyGalaxyId, galaxyDatasetId)
          .pipe(
            Effect.tapError(error =>
              Effect.logError('failed to download dataset stream from Galaxy', {
                message: error instanceof Error ? error.message : String(error),
              }),
            ),
            Effect.mapError(error =>
              // The cause rides along, as above: a timed-out download
              // keeps its `TimeoutError` under the domain error (#238).
              new SyncOutputError({
                message: `Failed to download dataset stream from Galaxy: ${error instanceof Error ? error.message : String(error)}`,
                cause: error,
              }),
            ),
            Effect.provide(galaxyLayer),
          )
        yield* Effect.logDebug('dataset download returned', {
          hasStream: stream !== null,
          analysisId,
          ownerId,
          galaxyInvocationId: null,
          historyId: historyGalaxyId,
          jobId,
          datasetId: galaxyDatasetId,
        })

        let resultStorageObjectId: string | null = null
        let resultStoragePath: string | null = null

        if (stream) {
          // A fixed path, so a retry overwrites this upload (#264).
          const path = datasetStoragePath(historyId, galaxyDataset.uuid, galaxyDataset.name)
          // The upload reads the download as its body, and answers only its
          // own failure ("fetch failed") when the download fails under it.
          // The download's error says why — a body that sent nothing past
          // the call limit keeps its `TimeoutError`, which is how the sync
          // contract describes a timed-out call (#238) — so it is the one
          // this fails with.
          let downloadFailure: { readonly error: unknown } | undefined
          const loggedStream = logStreamBytes(stream, context, historyGalaxyId, galaxyDatasetId, (error) => {
            downloadFailure = { error }
          })
          const uploaded = yield* uploadStreamToStorage(supabase, path, loggedStream).pipe(
            Effect.mapError(error =>
              downloadFailure
                ? new SyncOutputError({
                    message: `Failed to download dataset stream from Galaxy: ${downloadFailure.error instanceof Error ? downloadFailure.error.message : String(downloadFailure.error)}`,
                    cause: downloadFailure.error,
                  })
                : new SyncOutputError({ message: `Failed to upload stream to storage: ${error.message}` }),
            ),
          )
          resultStorageObjectId = uploaded.id
          resultStoragePath = uploaded.path

          // Service-role uploads have no authenticated user context, so Supabase Storage
          // leaves storage.objects.owner empty. Set it to the dataset owner so the
          // standard "Users can view their own files" RLS policy covers these outputs.
          const { error: ownerUpdateError } = yield* Effect.tryPromise({
            try: () => updateStorageObjectOwner(supabase, ownerId, uploaded.id),
            catch: error =>
              new SyncOutputError({
                message: `Failed to update storage object owner: ${error instanceof Error ? error.message : String(error)}`,
              }),
          })

          if (ownerUpdateError) {
            return yield* Effect.fail(
              new SyncOutputError({ message: `Failed to update storage object owner: ${ownerUpdateError.message}` }),
            )
          }
        }

        return { storageObjectId: resultStorageObjectId, storagePath: resultStoragePath }
      }).pipe(
        // The download's request lives in this scope (#238, R1 of the !255
        // first review): the upload reads its body inside it, and an
        // attempt cut off mid-body — the analysis's time limit, a shutdown —
        // closes it, which aborts the request, so the upload's read fails
        // and no body Galaxy finishes later lands in storage.
        Effect.scoped,
        Effect.annotateLogs({
          analysisId: String(analysisId),
          ownerId,
          galaxyInvocationId: null,
          historyId: historyGalaxyId,
          jobId,
          datasetId: galaxyDatasetId,
        }),
      )

      storageObjectId = downloadResult.storageObjectId
      storagePath = downloadResult.storagePath
    }

    if (existing) {
      const { error: datasetUpdateError } = yield* Effect.tryPromise({
        try: () =>
          supabase
            .schema('galaxy')
            .from('datasets')
            .update({
              dataset_name: galaxyDataset.name,
              galaxy_metadata: {
                extension: galaxyDataset.extension,
                data_lines: galaxyDataset.metadata_data_lines || 0,
                column_types: galaxyDataset.metadata_column_types,
                column_names: galaxyDataset.metadata_column_names,
                misc_blurb: galaxyDataset.misc_blurb || undefined,
                peek: galaxyDataset.peek || undefined,
              },
              storage_object_id: storageObjectId,
              storage_path: storagePath,
            })
            .eq('id', existing.id),
        catch: error =>
          new SyncOutputError({
            message: `Failed to update dataset: ${error instanceof Error ? error.message : String(error)}`,
          }),
      })

      if (datasetUpdateError) {
        return yield* Effect.fail(
          new SyncOutputError({ message: `Failed to update dataset: ${datasetUpdateError.message}` }),
        )
      }

      if (output) {
        const { error: outputUpdateError } = yield* Effect.tryPromise({
          try: () =>
            supabase
              .schema('galaxy')
              .from('analysis_outputs')
              .update({ state: galaxyDataset.state })
              .eq('id', output.id),
          catch: error =>
            new SyncOutputError({
              message: `Failed to update analysis output: ${error instanceof Error ? error.message : String(error)}`,
            }),
        })

        if (outputUpdateError) {
          return yield* Effect.fail(
            new SyncOutputError({ message: `Failed to update analysis output: ${outputUpdateError.message}` }),
          )
        }
      }
      else {
        // The dataset row an interrupted attempt left orphaned (#263): its
        // analysis_outputs row was never written, so this attempt writes it
        // against the row it just updated instead of failing on the
        // unique(history_id, galaxy_id) constraint a second dataset insert
        // would hit.
        const { error: outputInsertError } = yield* Effect.tryPromise({
          try: () =>
            supabase
              .schema('galaxy')
              .from('analysis_outputs')
              .insert({
                analysis_id: analysisId,
                dataset_id: existing.id,
                job_id: jobId,
                state: galaxyDataset.state,
              }),
          catch: error =>
            new SyncOutputError({
              message: `Failed to insert analysis output: ${error instanceof Error ? error.message : String(error)}`,
            }),
        })

        if (outputInsertError) {
          return yield* Effect.fail(
            new SyncOutputError({ message: `Failed to insert analysis output: ${outputInsertError.message}` }),
          )
        }

        yield* Effect.logInfo('orphaned output dataset completed', {
          datasetId: galaxyDatasetId,
          reusedStoredFile: false,
        })
      }

      yield* Effect.logDebug('dataset upsert complete', { datasetId: galaxyDatasetId, state: galaxyDataset.state })
      return
    }

    const { data: datasetRow, error: datasetError } = yield* Effect.tryPromise({
      try: () =>
        supabase
          .schema('galaxy')
          .from('datasets')
          .insert({
            owner_id: ownerId,
            history_id: historyId,
            storage_object_id: storageObjectId,
            storage_path: storagePath,
            uuid: galaxyDataset.uuid,
            galaxy_id: galaxyDatasetId,
            dataset_name: galaxyDataset.name,
            galaxy_metadata: {
              extension: galaxyDataset.extension,
              data_lines: galaxyDataset.metadata_data_lines || 0,
              column_types: galaxyDataset.metadata_column_types,
              column_names: galaxyDataset.metadata_column_names,
              misc_blurb: galaxyDataset.misc_blurb || undefined,
              peek: galaxyDataset.peek || undefined,
            },
          })
          .select('id')
          .single(),
      catch: error =>
        new SyncOutputError({
          message: `Failed to insert dataset: ${error instanceof Error ? error.message : String(error)}`,
        }),
    })

    if (datasetError) {
      return yield* Effect.fail(
        new SyncOutputError({ message: `Insert dataset failed: ${datasetError.message}` }),
      )
    }

    const { error: outputInsertError } = yield* Effect.tryPromise({
      try: () =>
        supabase
          .schema('galaxy')
          .from('analysis_outputs')
          .insert({
            analysis_id: analysisId,
            dataset_id: datasetRow!.id,
            job_id: jobId,
            state: galaxyDataset.state,
          }),
      catch: error =>
        new SyncOutputError({
          message: `Failed to insert analysis output: ${error instanceof Error ? error.message : String(error)}`,
        }),
    })

    if (outputInsertError) {
      return yield* Effect.fail(
        new SyncOutputError({ message: `Failed to insert analysis output: ${outputInsertError.message}` }),
      )
    }

    yield* Effect.logDebug('dataset upsert complete', { datasetId: galaxyDatasetId, state: galaxyDataset.state })
  }).pipe(
    Effect.annotateLogs({
      analysisId: String(analysisId),
      ownerId,
      galaxyInvocationId: null,
      historyId: String(historyId),
      jobId: String(jobId),
      datasetId: galaxyDatasetId,
    }),
  )
}
