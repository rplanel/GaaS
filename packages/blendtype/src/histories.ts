import type { Layer } from 'effect'
import type { Buffer } from 'node:buffer'
import type { BlendTypeLogLevel } from './logger'
import type { GalaxyHistoryDetailed, GalaxyUploadedDataset } from './types'
import { Data, Effect, Scope } from 'effect'
import * as tus from 'tus-js-client'
import { BlendTypeConfig } from './config'
import { getDatasetEffect } from './datasets'
import { extractStatusCode, formatErrorMessage, HistoryError } from './errors'
import { GalaxyFetch, toGalaxyServiceUnavailable, withRetry } from './galaxy'
import { galaxyCall, galaxyStreamCall } from './galaxyCall'
import { blendTypeLog } from './logger'

export class TusUploadError extends Data.TaggedError('TusUploadError')<{
  readonly message: string
  readonly cause?: unknown
}> {}

export type TusUploadSource = File | Blob | Buffer | Pick<ReadableStreamDefaultReader, 'read'>

export function uploadWithTus(
  source: TusUploadSource,
  tusEndpoint: string,
  metadata: Record<string, string>,
  apiKey: string,
  chunkSize: number = 10485760,
): Effect.Effect<string, TusUploadError> {
  return Effect.async((resume) => {
    const upload = new tus.Upload(source, {
      endpoint: tusEndpoint,
      retryDelays: [0, 3000, 10000],
      chunkSize,
      metadata,
      headers: {
        'x-api-key': apiKey,
      },
      onError: (error) => {
        resume(
          Effect.fail(
            new TusUploadError({
              message: `TUS upload failed: ${error.message}`,
              cause: error,
            }),
          ),
        )
      },
      onSuccess: () => {
        const sessionId = upload.url?.split('/').at(-1) || ''
        resume(Effect.succeed(sessionId))
      },
    })

    upload.start()
  })
}

export function createHistoryEffect(name: string) {
  return Effect.gen(function* () {
    const fetchApi = yield* GalaxyFetch
    return yield* galaxyCall(
      signal => fetchApi<GalaxyHistoryDetailed>('api/histories', {
        method: 'POST',
        signal,
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: `name=${name}`,
      }),
      caughtError =>
        new HistoryError({
          message: formatErrorMessage(
            'history',
            name,
            'Error creating',
            caughtError,
          ),
          statusCode: extractStatusCode(caughtError),
          cause: caughtError,
        }),
    )
  })
}

export function createHistory(name: string, layer: Layer.Layer<GalaxyFetch>) {
  return createHistoryEffect(name).pipe(
    toGalaxyServiceUnavailable,
    Effect.provide(layer),
    Effect.runPromise,
  )
}

export function getHistoryEffect(historyId: string) {
  return Effect.gen(function* () {
    const fetchApi = yield* GalaxyFetch
    return yield* galaxyCall(
      signal => fetchApi<GalaxyHistoryDetailed>(`api/histories/${historyId}`, {
        method: 'GET',
        signal,
      }),
      caughtError =>
        new HistoryError({
          message: formatErrorMessage(
            'history',
            historyId,
            'Error getting',
            caughtError,
          ),
          historyId,
          statusCode: extractStatusCode(caughtError),
          cause: caughtError,
        }),
    )
  }).pipe(withRetry)
}

export function getHistory(historyId: string, layer: Layer.Layer<GalaxyFetch>) {
  return getHistoryEffect(historyId).pipe(
    toGalaxyServiceUnavailable,
    Effect.provide(layer),
    Effect.runPromise,
  )
}

export function getHistoriesEffect() {
  return Effect.gen(function* () {
    const fetchApi = yield* GalaxyFetch
    return yield* galaxyCall(
      signal => fetchApi<GalaxyHistoryDetailed[]>('api/histories', {
        method: 'GET',
        signal,
      }),
      caughtError =>
        new HistoryError({
          message: formatErrorMessage(
            'histories',
            undefined,
            'Error getting',
            caughtError,
          ),
          statusCode: extractStatusCode(caughtError),
          cause: caughtError,
        }),
    )
  }).pipe(withRetry)
}

export function getHistories(layer: Layer.Layer<GalaxyFetch>) {
  return getHistoriesEffect().pipe(
    toGalaxyServiceUnavailable,
    Effect.provide(layer),
    Effect.runPromise,
  )
}

export function deleteHistoryEffect(historyId: string) {
  return Effect.gen(function* () {
    const fetchApi = yield* GalaxyFetch
    return yield* galaxyCall(
      signal => fetchApi<GalaxyHistoryDetailed>(`api/histories/${historyId}`, {
        method: 'DELETE',
        signal,
        body: { purge: true },
      }),
      caughtError =>
        new HistoryError({
          message: formatErrorMessage(
            'history',
            historyId,
            'Error deleting',
            caughtError,
          ),
          historyId,
          statusCode: extractStatusCode(caughtError),
          cause: caughtError,
        }),
    ).pipe(
      Effect.tap(() =>
        blendTypeLog('info', `[deleteHistoryEffect] deleted history ${historyId}`, {
          historyId,
          function: 'deleteHistoryEffect',
        }),
      ),
    )
  })
}

export function deleteHistory(historyId: string, layer: Layer.Layer<GalaxyFetch>) {
  return deleteHistoryEffect(historyId).pipe(
    toGalaxyServiceUnavailable,
    Effect.provide(layer),
    Effect.runPromise,
  )
}

interface UploadFileBaseParams {
  historyId: string
  name: string
}
export interface uploadFileFromUrl extends UploadFileBaseParams {
  srcUrl: string
}

export interface uploadFileFromFile extends UploadFileBaseParams {
  buffer: Buffer
}

export function uploadFileToHistoryFromBufferEffect(params: uploadFileFromFile) {
  return Effect.gen(function* () {
    const fetchApi = yield* GalaxyFetch
    const config = yield* BlendTypeConfig
    const { historyId, buffer, name } = params

    const uploadSource = buffer

    // TUS resumable upload endpoint
    const tusEndpoint = `${config.url}/api/upload/resumable_upload/`

    // Build metadata for TUS upload
    const metadata: Record<string, string> = {
      history_id: historyId,
      file_type: 'auto',
      dbkey: '?',
      name,
    }

    yield* blendTypeLog(
      'info',
      `[uploadFileToHistoryFromBufferEffect] starting TUS upload for ${name}`,
      { historyId, name, function: 'uploadFileToHistoryFromBufferEffect' },
    )

    // Perform TUS chunked upload
    const sessionId = yield* uploadWithTus(
      uploadSource,
      tusEndpoint,
      metadata,
      config.apiKey,
    )

    yield* blendTypeLog(
      'info',
      `[uploadFileToHistoryFromBufferEffect] TUS upload complete`,
      { historyId, name, sessionId, function: 'uploadFileToHistoryFromBufferEffect' },
    )

    // Submit the uploaded file reference to Galaxy
    const payload: Record<string, unknown> = {
      history_id: historyId,
      targets: [
        {
          destination: { type: 'hdas' },
          elements: [
            {
              src: 'files',
              name,
              dbkey: '?',
              ext: 'auto',
              space_to_tab: false,
              to_posix_lines: true,
            },
          ],
        },
      ],
      auto_decompress: true,
      [`files_0|file_data`]: {
        session_id: sessionId,
        name,
      },
    }

    const uploadedDataset = yield* galaxyCall(
      signal => fetchApi<GalaxyUploadedDataset>('api/tools/fetch', {
        method: 'POST',
        signal,
        body: JSON.stringify(payload),
      }),
      caughtError =>
        new HistoryError({
          message: formatErrorMessage(
            'file',
            name,
            'Error uploading',
            caughtError,
          ),
          historyId,
          statusCode: extractStatusCode(caughtError),
          cause: caughtError,
        }),
    ).pipe(
      Effect.tap(() =>
        blendTypeLog(
          'info',
          `[uploadFileToHistoryFromBufferEffect] uploaded file ${name} to history ${historyId}`,
          { historyId, name, function: 'uploadFileToHistoryFromBufferEffect' },
        ),
      ),
      Effect.catchAll((error) => {
        return deleteHistoryEffect(historyId).pipe(
          Effect.flatMap(() => Effect.fail(error)),
        )
      }),
    )

    return uploadedDataset
  })
}

export function uploadFileToHistoryFromUrlEffect(params: uploadFileFromUrl) {
  return Effect.gen(function* () {
    const fetchApi = yield* GalaxyFetch
    const { historyId, srcUrl, name } = params
    const payload: Record<string, unknown> = {
      history_id: historyId,
      targets: [
        {
          destination: { type: 'hdas' },
          elements: [
            {
              src: 'url',
              url: srcUrl,
              name,
              dbkey: '?',
              ext: 'auto',
              space_to_tab: false,
              to_posix_lines: true,
            },
          ],
        },
      ],
      auto_decompress: true,
      files: [],
    }

    return yield* galaxyCall(
      signal => fetchApi<GalaxyUploadedDataset>('api/tools/fetch', {
        method: 'POST',
        signal,
        body: JSON.stringify(payload),
      }),
      caughtError =>
        new HistoryError({
          message: formatErrorMessage(
            'file from URL',
            srcUrl,
            'Error uploading',
            caughtError,
          ),
          historyId,
          statusCode: extractStatusCode(caughtError),
          cause: caughtError,
        }),
    ).pipe(
      Effect.tap(() =>
        blendTypeLog(
          'info',
          `[uploadFileToHistoryFromUrlEffect] uploaded file ${name} to history ${historyId}`,
          // srcUrl is left out on purpose: a host passes a signed URL here,
          // whose query string is an access token no log may carry
          // (docs/LOGGING-SPEC.md, "Do not put secrets into wide events").
          { historyId, name, function: 'uploadFileToHistoryFromUrlEffect' },
        ),
      ),
      Effect.catchAll((error) => {
        return deleteHistoryEffect(historyId).pipe(
          Effect.flatMap(() => Effect.fail(error)),
        )
      }),
    )
  })
}

export function downloadDatasetEffect(historyId: string, datasetId: string) {
  return Effect.gen(function* () {
    const fetchApi = yield* GalaxyFetch
    const datasetDescription = yield* getDatasetEffect(datasetId, historyId)
    if (datasetDescription.file_size === 0) {
      return yield* Effect.succeed(new Blob([]))
    }
    else {
      const dataset = galaxyCall(
        signal => fetchApi<Blob>(
          `api/histories/${historyId}/contents/${datasetId}/display`,
          {
            method: 'GET',
            signal,
          },
        ),
        caughtError =>
          new HistoryError({
            message: formatErrorMessage(
              'dataset',
              datasetId,
              'Error downloading',
              caughtError,
            ),
            historyId,
            statusCode: extractStatusCode(caughtError),
            cause: caughtError,
          }),
      ).pipe(withRetry)
      return yield* dataset
    }
  })
}

export function downloadDataset(historyId: string, datasetId: string, layer: Layer.Layer<GalaxyFetch>) {
  return downloadDatasetEffect(historyId, datasetId).pipe(
    toGalaxyServiceUnavailable,
    Effect.provide(layer),
    Effect.runPromise,
  )
}

/**
 * The Promise wrapper of {@link downloadDatasetStreamEffect}. Its caller
 * reads the stream after this resolves, so no scope may close under it: the
 * stream owns its request. Reading it to its end finishes the request;
 * cancelling it, or a body that sends nothing for `callTimeoutMs`, aborts it.
 */
export function downloadDatasetStream(historyId: string, datasetId: string, layer: Layer.Layer<GalaxyFetch>) {
  return Effect.flatMap(Scope.make(), scope =>
    downloadDatasetStreamEffect(historyId, datasetId).pipe(Scope.extend(scope))).pipe(
    toGalaxyServiceUnavailable,
    Effect.provide(layer),
    Effect.runPromise,
  )
}

/**
 * Streams a dataset's content, or answers `null` for an empty one.
 *
 * The stream lives in the caller's scope (#238): read it before the scope
 * closes, since closing it aborts the request, as an interrupted reader —
 * one past its time limit, one shut down — must. With `callTimeoutMs` set,
 * a body that sends nothing for that long fails the stream with a
 * `HistoryError`, its cause the `TimeoutException`, as a download whose
 * headers never come fails the effect; a body that keeps sending is never
 * cut off.
 *
 * @example
 * ```typescript
 * const stored = downloadDatasetStreamEffect(historyId, datasetId).pipe(
 *   Effect.flatMap(stream => store(stream)),
 *   Effect.scoped,
 * )
 * ```
 */
export function downloadDatasetStreamEffect(historyId: string, datasetId: string): Effect.Effect<ReadableStream<Uint8Array> | NodeJS.ReadableStream | null, HistoryError, GalaxyFetch | Scope.Scope> {
  return Effect.gen(function* () {
    const log = (level: BlendTypeLogLevel, message: string, extra: Record<string, unknown> = {}) =>
      blendTypeLog(level, `[downloadDatasetStreamEffect] ${message}`, {
        historyId,
        datasetId,
        function: 'downloadDatasetStreamEffect',
        ...extra,
      })

    const fetchApi = yield* GalaxyFetch
    yield* log('info', 'start')
    const datasetDescription = yield* getDatasetEffect(datasetId, historyId).pipe(
      Effect.tapError(error => log('error', 'error getting dataset', { error: error.message })),
      Effect.mapError(error =>
        new HistoryError({
          message: formatErrorMessage('dataset', datasetId, 'Error getting dataset', error),
          historyId,
          statusCode: error.statusCode,
          cause: error,
        }),
      ),
    )
    yield* log('info', 'dataset file_size and state', { file_size: datasetDescription.file_size, state: datasetDescription.state })
    if (datasetDescription.file_size === 0) {
      yield* log('info', 'returning null because file_size === 0')
      return null
    }
    const url = `api/histories/${historyId}/contents/${datasetId}/display`
    yield* log('info', 'fetching stream', { url })
    // One error for the headers and the body alike: a body that fails
    // mid-read fails the stream with what a failed request fails the
    // effect with.
    const stream = yield* galaxyStreamCall(
      signal => fetchApi<ReadableStream<Uint8Array>, 'stream'>(url, { method: 'GET', responseType: 'stream', signal }),
      caughtError =>
        new HistoryError({
          message: formatErrorMessage('dataset', datasetId, 'Error downloading stream', caughtError),
          historyId,
          statusCode: extractStatusCode(caughtError),
          cause: caughtError,
        }),
    ).pipe(
      Effect.tapError(error => log('error', 'error fetching stream', { error: String(error.cause) })),
      withRetry,
    )
    yield* log('info', 'stream fetched successfully', { streamType: stream.constructor.name })
    return stream
  })
}
