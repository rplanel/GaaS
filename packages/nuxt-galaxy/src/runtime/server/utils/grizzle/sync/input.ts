import type { SupabaseClient } from '@supabase/supabase-js'
import type { Layer } from 'effect'
import type { Database } from '../../../../types/database'
import * as bt from 'blendtype'
import { Data, Effect } from 'effect'
import { galaxyMetadataOf } from './datasetMetadata'

// Sync trace fields: see docs/LOGGING-SPEC.md ## Sync trace field allowlist

export class SyncInputError extends Data.TaggedError('SyncInputError')<{
  readonly message: string
  readonly cause?: unknown
}> {}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function isTerminal(state: bt.DatasetState): boolean {
  return (bt.DatasetsTerminalStates as readonly string[]).includes(state)
}

/**
 * Whether Galaxy answered that it holds no such dataset. Only a 404: a 401
 * or a 403 can mean Galaxy refuses GaaS's key, which concerns every
 * analysis, and skipping on it would hide that.
 */
function isGoneFromGalaxy(error: unknown): boolean {
  return typeof error === 'object' && error !== null
    && (error as { statusCode?: unknown }).statusCode === 404
}

/**
 * Brings the dataset of each of the analysis's inputs up to date with Galaxy
 * (#291): its `galaxy_metadata`, and the input's state.
 *
 * Starting an analysis records each input's state, and Galaxy's metadata of
 * the dataset it was given, as Galaxy reported them then (`runAnalysis`). An
 * input whose state is terminal in GaaS is not read again: the start or an
 * earlier sync wrote what Galaxy reported once its state had ended. Galaxy
 * runs no job before its inputs are `ok`, so the inputs settle early and
 * later syncs cost nothing here.
 *
 * Only the metadata and the state are written, never storage: an input's
 * file is the Datasets page's (#264, #265). The metadata is written before
 * the state, so an attempt stopped between the two leaves the input
 * unsettled, and the next sync reads it again.
 *
 * A failed read or write fails the attempt, as the output step does (#238):
 * the cause rides along, so a timed-out call keeps its `TimeoutError`. The
 * one exception is a dataset Galaxy answers 404 for: it is skipped with a
 * warning and left as it was. Failing on it would fail every attempt before
 * the jobs, and the analysis would never be marked synced; the input is
 * read again by any later sync of the analysis.
 */
export function syncInputDatasetsEffect(
  analysisId: number,
  historyId: number,
  supabase: SupabaseClient<Database>,
  galaxyLayer: Layer.Layer<bt.GalaxyFetch>,
): Effect.Effect<void, SyncInputError, never> {
  return Effect.gen(function* () {
    const { data: inputs, error: inputsError } = yield* Effect.tryPromise({
      try: () =>
        supabase
          .schema('galaxy')
          .from('analysis_inputs')
          .select('id, state, dataset_id, datasets(galaxy_id)')
          .eq('analysis_id', analysisId),
      catch: error =>
        new SyncInputError({ message: `Failed to query analysis inputs: ${getErrorMessage(error)}` }),
    })

    if (inputsError) {
      return yield* Effect.fail(
        new SyncInputError({ message: `Failed to query analysis inputs: ${inputsError.message}` }),
      )
    }

    const unsettled = (inputs ?? []).filter(input => !isTerminal(input.state))
    if (unsettled.length === 0) {
      return
    }

    const { data: history, error: historyError } = yield* Effect.tryPromise({
      try: () =>
        supabase
          .schema('galaxy')
          .from('histories')
          .select('galaxy_id')
          .eq('id', historyId)
          .single(),
      catch: error =>
        new SyncInputError({ message: `Failed to query history: ${getErrorMessage(error)}` }),
    })

    if (historyError || !history) {
      return yield* Effect.fail(
        new SyncInputError({ message: `Failed to query history: ${historyError?.message ?? `history ${historyId} not found`}` }),
      )
    }

    for (const input of unsettled) {
      const galaxyDatasetId = input.datasets.galaxy_id
      const galaxyDataset = yield* bt
        .getDatasetEffect(galaxyDatasetId, history.galaxy_id)
        .pipe(
          Effect.catch(error => isGoneFromGalaxy(error) ? Effect.succeed(null) : Effect.fail(error)),
          Effect.mapError(error =>
            new SyncInputError({
              message: `Failed to fetch input dataset from Galaxy: ${getErrorMessage(error)}`,
              cause: error,
            }),
          ),
          Effect.provide(galaxyLayer),
        )

      if (galaxyDataset === null) {
        yield* Effect.logWarning('input dataset not found in Galaxy, skipped', { datasetId: galaxyDatasetId })
        continue
      }

      const { error: datasetUpdateError } = yield* Effect.tryPromise({
        try: () =>
          supabase
            .schema('galaxy')
            .from('datasets')
            .update({ galaxy_metadata: galaxyMetadataOf(galaxyDataset) })
            .eq('id', input.dataset_id),
        catch: error =>
          new SyncInputError({ message: `Failed to update input dataset: ${getErrorMessage(error)}` }),
      })

      if (datasetUpdateError) {
        return yield* Effect.fail(
          new SyncInputError({ message: `Failed to update input dataset: ${datasetUpdateError.message}` }),
        )
      }

      const { error: inputUpdateError } = yield* Effect.tryPromise({
        try: () =>
          supabase
            .schema('galaxy')
            .from('analysis_inputs')
            .update({ state: galaxyDataset.state })
            .eq('id', input.id),
        catch: error =>
          new SyncInputError({ message: `Failed to update analysis input: ${getErrorMessage(error)}` }),
      })

      if (inputUpdateError) {
        return yield* Effect.fail(
          new SyncInputError({ message: `Failed to update analysis input: ${inputUpdateError.message}` }),
        )
      }

      yield* Effect.logDebug('input dataset synced', { datasetId: galaxyDatasetId, state: galaxyDataset.state })
    }
  }).pipe(
    Effect.annotateLogs({
      analysisId: String(analysisId),
      historyId: String(historyId),
      datasetId: null,
    }),
  )
}
