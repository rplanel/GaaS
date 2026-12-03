import type { DatasetState, DatasetTerminalState } from 'blendtype'
import type { EventHandlerRequest, H3Event } from 'h3'

import type { NewDataset } from '../../../types/nuxt-galaxy'
import { Buffer } from 'node:buffer'
import { useRuntimeConfig } from '#imports'
import * as bt from 'blendtype'
import { Data, Effect } from 'effect'
import * as ufo from 'ufo'
import { datasets } from '../../db/schema/galaxy/datasets.js'
import { objects } from '../../db/schema/storage/objects.js'
import { Drizzle, eq } from '../drizzle.js'
import { UrlFetch } from '../fetch'
import { takeUniqueOrNull } from './helper.js'
import { createSignedUrl } from './supabase'

export class NoStorageObjectError extends Data.TaggedError('NoStorageObjectError')<{
  readonly message: string
}> {}

export class MissingStorageObjectIdError extends Data.TaggedError('MissingStorageObjectIdError')<{
  readonly message: string
}> {}

export class MissingSignedUrlError extends Data.TaggedError('MissingSignedUrlError')<{
  readonly message: string
}> {}

/**
 * An input's storage object that could not be read, to send to Galaxy as a
 * blob: its fetch failed, storage answered it with an error status, its body
 * could not be read, or it was empty. Named by `storageObjectId`, never by
 * the signed URL it was read through (#255).
 */
export class ReadStorageObjectError extends Data.TaggedError('ReadStorageObjectError')<{
  readonly message: string
  readonly storageObjectId: string
  readonly cause?: unknown
}> {}

export class UnexpectedUploadResultError extends Data.TaggedError('UnexpectedUploadResultError')<{
  readonly message: string
}> {}

export class GetStorageObjectError extends Data.TaggedError('GetStorageObjectError')<{
  readonly message: string
}> {}

export class NotDefinedInsertedDatasetError extends Data.TaggedError('NotDefinedInsertedDatasetError')<{
  readonly message: string
}> {}

export class InsertDatasetError extends Data.TaggedError('InsertDatasetError')<{
  readonly message: string
}> {}

export class UpdateDatasetError extends Data.TaggedError('UpdateDatasetError')<{
  readonly message: string
}> {}

/**
 * What this reads off a datamap entry, and nothing more: the storage object
 * behind the dataset. It used to be typed as `blendtype`'s `Datamap`, whose
 * `DataFromMap` also requires an `id` and a `name` that the form never sends
 * and this code never reads, so the type claimed more than the request could
 * satisfy (#47). A missing identifier is still answered below with
 * `MissingStorageObjectIdError`, so a caller typed more loosely than the
 * request body is refused rather than uploaded from nothing.
 */
export interface UploadableDatamapEntry {
  readonly storage_object_id?: string | null
}

export interface UploadDatasetParams {
  datamap: Record<string, UploadableDatamapEntry>
  galaxyHistoryId: string
  historyId: number
  ownerId: string
  event: H3Event<EventHandlerRequest>
}

interface UploadSingleDatasetParams {
  step: string
  storageObjectId: string | null | undefined
  galaxyHistoryId: string
  historyId: number
  ownerId: string
  event: H3Event<EventHandlerRequest>
  shouldUseFileUpload: boolean
}

export function uploadSingleDatasetEffect(params: UploadSingleDatasetParams) {
  const { step, storageObjectId, galaxyHistoryId, historyId, ownerId, event, shouldUseFileUpload } = params
  return Effect.gen(function* () {
    if (!storageObjectId) {
      return yield* Effect.fail(new MissingStorageObjectIdError({ message: `Datamap step "${step}" has no storage_object_id` }))
    }

    const storageObject = yield* getStorageObject(storageObjectId)
    if (!storageObject?.name) {
      return yield* Effect.fail(new GetStorageObjectError({ message: `Storage object ${storageObjectId} has no name` }))
    }

    const signedUrl = yield* createSignedUrl(event, storageObject.name)
    if (!signedUrl) {
      return yield* Effect.fail(new MissingSignedUrlError({ message: `Failed to create a signed URL for storage object ${storageObjectId}` }))
    }

    const filename = ufo.parseFilename(ufo.decode(signedUrl), { strict: true }) || `gaas-input-dataset-${storageObject.name}`

    let historyDatasetEffect: ReturnType<typeof bt.uploadFileToHistoryFromBufferEffect> | ReturnType<typeof bt.uploadFileToHistoryFromUrlEffect>
    if (shouldUseFileUpload) {
      // The signed URL's query string is an access token, and these failures
      // reach the start endpoint's 500 log whole, cause included (#255): each
      // names the storage object, and none of their causes holds the token.
      // `UrlFetch` already takes it out of its own failure.
      const readFailure = (message: string, cause?: unknown) =>
        new ReadStorageObjectError({ message: `${message} storage object ${storageObjectId}`, storageObjectId, cause })
      const fetcher = yield* UrlFetch
      const response = yield* fetcher(signedUrl).pipe(
        Effect.mapError(fetchError => readFailure('Error fetching', fetchError)),
      )
      // `fetch` resolves on an error status, and storage answers a token it
      // refuses, or an object removed since, with one and a JSON body that
      // would otherwise go to Galaxy as the dataset (#266).
      if (!response.ok) {
        return yield* Effect.fail(readFailure(`Status ${response.status} reading`))
      }
      const buffer = yield* Effect.tryPromise({
        try: async () => Buffer.from(await response.arrayBuffer()),
        catch: caughtError => readFailure('Error reading', bt.withoutUrl(caughtError, signedUrl)),
      })
      if (buffer.length === 0) {
        return yield* Effect.fail(readFailure('Empty'))
      }
      historyDatasetEffect = bt.uploadFileToHistoryFromBufferEffect({
        historyId: galaxyHistoryId,
        buffer,
        name: filename,
      })
    }
    else {
      historyDatasetEffect = bt.uploadFileToHistoryFromUrlEffect({
        historyId: galaxyHistoryId,
        srcUrl: signedUrl,
        name: filename,
      })
    }

    // No compensation here any more: `POST /api/db/analyses` unwinds the
    // prepared analysis around everything it does after preparing it, so an
    // upload failure is covered there along with every other one. Doing it
    // from here as well meant removing the same container twice — the second
    // removal failing, and its failure replacing the cause that started it
    // (#39).
    // blendtype logs the upload itself, with the Galaxy history and the file
    // name as annotations (#117), so there is nothing to add here.
    const historyDataset = yield* historyDatasetEffect

    const uploadedDatasets = historyDataset.outputs
    if (uploadedDatasets.length !== 1 || !uploadedDatasets[0]) {
      return yield* Effect.fail(new UnexpectedUploadResultError({
        message: `Galaxy returned ${uploadedDatasets.length} outputs for step "${step}", expected exactly 1`,
      }))
    }

    const { id: uploadedGalaxyId, name, uuid, file_ext: extension, create_time: createdAt } = uploadedDatasets[0]
    const insertedDataset = yield* insertDatasetEffect({
      datasetName: name,
      ownerId,
      storageObjectId,
      storagePath: storageObject.name,
      historyId,
      uuid,
      createdAt: new Date(createdAt),
      galaxyId: uploadedGalaxyId,
      galaxyMetadata: {
        extension,
        data_lines: 0,
        peek: undefined,
      },
    })

    if (!insertedDataset) {
      return yield* Effect.fail(new NotDefinedInsertedDatasetError({ message: 'inserted dataset is undefined' }))
    }

    return {
      step,
      insertedId: insertedDataset.id,
      galaxyId: insertedDataset.galaxyId,
    }
  })
}

export function uploadDatasetsEffect(params: UploadDatasetParams) {
  const { datamap, galaxyHistoryId, historyId, ownerId, event } = params

  // Detect if we're in local development (localhost/127.0.0.1 Supabase).
  // In dev mode, signed URLs are not accessible to remote Galaxy instances,
  // so we always use blob upload instead of URL-based upload.
  const config = useRuntimeConfig()
  const supabaseUrl = config.public.supabaseUrl || ''
  const isLocalDev = supabaseUrl.includes('127.0.0.1') || supabaseUrl.includes('localhost')
  const shouldUseFileUpload = config.public.galaxy?.useBlobUpload ?? isLocalDev

  return Effect.all(
    Object.entries(datamap).map(([step, { storage_object_id: storageObjectId }]) =>
      uploadSingleDatasetEffect({ step, storageObjectId, galaxyHistoryId, historyId, ownerId, event, shouldUseFileUpload }),
    ),
  )
}

export function uploadFileToSupabase() {
  return Effect.gen(function* () {
    const useDrizzle = yield* Drizzle
    return yield* Effect.tryPromise({
      try: () => useDrizzle
        .select()
        .from(objects)
        .where(eq(objects.id, ''))
        .then(takeUniqueOrNull),
      catch: error => new NoStorageObjectError({ message: `Error getting storage object: ${error}` }),
    })
  })
}

export function getStorageObject(storageObjectId: string) {
  return Effect.gen(function* () {
    const useDrizzle = yield* Drizzle
    return yield* Effect.tryPromise({
      try: () => useDrizzle
        .select()
        .from(objects)
        .where(eq(objects.id, storageObjectId))
        .then(takeUniqueOrNull),
      catch: error => new GetStorageObjectError({ message: `Error getting storage object: ${error}` }),
    })
  })
}

export function isDatasetTerminalState(state: DatasetState): boolean {
  return bt.DatasetsTerminalStates.includes(state as DatasetTerminalState)
}

export function insertDatasetEffect(dataset: NewDataset) {
  return Effect.gen(function* () {
    const useDrizzle = yield* Drizzle
    return yield* Effect.tryPromise({
      try: () => useDrizzle.insert(datasets).values(
        dataset,
      ).onConflictDoNothing().returning().then(takeUniqueOrNull),
      catch: error => new InsertDatasetError({ message: `Error inserting dataset: ${error}` }),
    })
  })
}
