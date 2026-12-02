import type { Layer } from 'effect'
import type { Buffer } from 'node:buffer'
import type { GalaxyHistoryDetailed, GalaxyUploadedDataset } from './types'
import { Data, Effect, Scope } from 'effect'
import * as tus from 'tus-js-client'
import { BlendTypeConfig } from './config'
import { getDatasetEffect } from './datasets'
import { extractStatusCode, formatErrorMessage, HistoryError } from './errors'
import { GalaxyFetch, toGalaxyServiceUnavailable, withRetry } from './galaxy'
import { galaxyCall, galaxyStreamCall } from './galaxyCall'
import { redactUrl, withoutUrl } from './redact'
import { elapsedMsSince, recordGalaxyUpload } from './wideEvent'

export class TusUploadError extends Data.TaggedError('TusUploadError')<{
  readonly message: string
  /** The retries tus-js-client made before giving up. */
  readonly retries: number
  readonly cause?: unknown
}> {}

/**
 * The HTTP status a tus-js-client `DetailedError` got back, or `null` when the
 * failure carries no response (a network error, or not a tus error at all).
 */
function responseStatus(cause: unknown): number | null {
  const response = (cause as Partial<tus.DetailedError> | undefined)?.originalResponse
  return response ? response.getStatus() : null
}

/** What a finished TUS upload hands back. */
export interface TusUploadResult {
  /** The session Galaxy's `files_0|file_data` refers to. */
  readonly sessionId: string
  /** The retries tus-js-client made on the way, by its own decision. */
  readonly retries: number
}

export type TusUploadSource = File | Blob | Buffer | Pick<ReadableStreamDefaultReader, 'read'>

export function uploadWithTus(
  source: TusUploadSource,
  tusEndpoint: string,
  metadata: Record<string, string>,
  apiKey: string,
  chunkSize: number = 10485760,
): Effect.Effect<TusUploadResult, TusUploadError> {
  return Effect.callback<TusUploadResult, TusUploadError>((resume) => {
    let retries = 0
    const upload = new tus.Upload(source, {
      endpoint: tusEndpoint,
      retryDelays: [0, 3000, 10000],
      chunkSize,
      metadata,
      headers: {
        'x-api-key': apiKey,
      },
      // tus-js-client's own decision, unchanged, only counted: passing any
      // `onShouldRetry` replaces its default, so this asks the default.
      onShouldRetry: (error, retryAttempt, options) => {
        const retry = tus.defaultOptions.onShouldRetry?.(error, retryAttempt, options) ?? false
        if (retry)
          retries++
        return retry
      },
      onError: (error) => {
        resume(
          Effect.fail(
            new TusUploadError({
              message: `TUS upload failed: ${error.message}`,
              retries,
              cause: error,
            }),
          ),
        )
      },
      onSuccess: () => {
        const sessionId = upload.url?.split('/').at(-1) || ''
        resume(Effect.succeed({ sessionId, retries }))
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
        Effect.logInfo('[deleteHistoryEffect] deleted history').pipe(
          Effect.annotateLogs({ historyId, function: 'deleteHistoryEffect' }),
        ),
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
  const { historyId, buffer, name } = params
  return Effect.gen(function* () {
    const fetchApi = yield* GalaxyFetch
    const config = yield* BlendTypeConfig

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

    // The endpoint and the API key stay out of every line: the key is a
    // secret, and the endpoint says nothing the history id does not.
    yield* Effect.logInfo('[uploadFileToHistoryFromBufferEffect] starting TUS upload').pipe(
      Effect.annotateLogs({ size: buffer.byteLength }),
    )

    // Perform TUS chunked upload
    const uploadStartedAt = Date.now()
    const { sessionId, retries } = yield* uploadWithTus(
      uploadSource,
      tusEndpoint,
      metadata,
      config.apiKey,
    ).pipe(
      // The retries matter most when the upload gives up, and the error that
      // reaches a handler's log does not name them. The status, not the
      // message: tus ends its message with the response's whole body, a raw
      // Galaxy (or proxy) response no log may carry (docs/LOGGING-SPEC.md).
      // Not the Cause either, for the same reason as
      // downloadDatasetStreamEffect's lines.
      Effect.tapError(error =>
        Effect.logError('[uploadFileToHistoryFromBufferEffect] TUS upload failed').pipe(
          Effect.annotateLogs({ retries: error.retries, status: responseStatus(error.cause) }),
        ),
      ),
    )

    // The upload's numbers go on the wide event under `galaxy.upload` (ADR
    // 0010): a failed upload records nothing, so a handler that retries the
    // whole effect still sees only the upload that completed.
    yield* recordGalaxyUpload({
      sessionId,
      bytes: buffer.byteLength,
      retries,
      durationMs: elapsedMsSince(uploadStartedAt),
    })

    yield* Effect.logInfo('[uploadFileToHistoryFromBufferEffect] TUS upload complete').pipe(
      Effect.annotateLogs({ sessionId, retries }),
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
      Effect.tap(() => Effect.logInfo('[uploadFileToHistoryFromBufferEffect] uploaded file to history')),
      Effect.catch((error) => {
        return deleteHistoryEffect(historyId).pipe(
          Effect.flatMap(() => Effect.fail(error)),
        )
      }),
    )

    return uploadedDataset
  }).pipe(
    // Every line the upload logs names the history and the file.
    Effect.annotateLogs({ historyId, name, function: 'uploadFileToHistoryFromBufferEffect' }),
  )
}

export function uploadFileToHistoryFromUrlEffect(params: uploadFileFromUrl) {
  const { historyId, srcUrl, name } = params
  return Effect.gen(function* () {
    const fetchApi = yield* GalaxyFetch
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
      // A host passes a signed URL as `srcUrl`, whose query string is an
      // access token, and this failure reaches a host's log whole, `cause`
      // included (#255). So the message names the file, not the URL, and
      // Galaxy's sentence, which can quote the URL back, and the cause, which
      // keeps the request that sent it, both lose its token.
      caughtError =>
        new HistoryError({
          message: redactUrl(
            formatErrorMessage('file', name, 'Error uploading', caughtError),
            srcUrl,
          ),
          historyId,
          statusCode: extractStatusCode(caughtError),
          cause: withoutUrl(caughtError, srcUrl),
        }),
    ).pipe(
      Effect.tap(() => Effect.logInfo('[uploadFileToHistoryFromUrlEffect] uploaded file to history')),
      Effect.catch((error) => {
        return deleteHistoryEffect(historyId).pipe(
          Effect.flatMap(() => Effect.fail(error)),
        )
      }),
    )
  }).pipe(
    // srcUrl is left out on purpose: a host passes a signed URL here, whose
    // query string is an access token no log may carry (docs/LOGGING-SPEC.md,
    // "Do not put secrets into wide events").
    Effect.annotateLogs({ historyId, name, function: 'uploadFileToHistoryFromUrlEffect' }),
  )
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
    downloadDatasetStreamEffect(historyId, datasetId).pipe(Scope.provide(scope))).pipe(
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
 * `HistoryError`, its cause the `TimeoutError`, as a download whose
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
    const fetchApi = yield* GalaxyFetch
    yield* Effect.logInfo('[downloadDatasetStreamEffect] start')
    const datasetDescription = yield* getDatasetEffect(datasetId, historyId).pipe(
      // The message, not the Cause: a Cause prints a stack trace, which the
      // sync path this runs on may not log (docs/LOGGING-SPEC.md, "Sync trace
      // field allowlist").
      Effect.tapError(error =>
        Effect.logError('[downloadDatasetStreamEffect] error getting dataset').pipe(
          Effect.annotateLogs({ error: error.message }),
        ),
      ),
      Effect.mapError(error =>
        new HistoryError({
          message: formatErrorMessage('dataset', datasetId, 'Error getting dataset', error),
          historyId,
          statusCode: error.statusCode,
          cause: error,
        }),
      ),
    )
    yield* Effect.logInfo('[downloadDatasetStreamEffect] dataset file_size and state').pipe(
      Effect.annotateLogs({ file_size: datasetDescription.file_size, state: datasetDescription.state }),
    )
    if (datasetDescription.file_size === 0) {
      yield* Effect.logInfo('[downloadDatasetStreamEffect] returning null because file_size === 0')
      return null
    }
    const url = `api/histories/${historyId}/contents/${datasetId}/display`
    yield* Effect.logInfo('[downloadDatasetStreamEffect] fetching stream').pipe(Effect.annotateLogs({ url }))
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
      Effect.tapError(error =>
        Effect.logError('[downloadDatasetStreamEffect] error fetching stream').pipe(
          Effect.annotateLogs({ error: String(error.cause) }),
        ),
      ),
      withRetry,
    )
    yield* Effect.logInfo('[downloadDatasetStreamEffect] stream fetched successfully').pipe(
      Effect.annotateLogs({ streamType: stream.constructor.name }),
    )
    return stream
  }).pipe(
    // Every line this effect logs names the dataset it reads.
    Effect.annotateLogs({ historyId, datasetId, function: 'downloadDatasetStreamEffect' }),
  )
}
