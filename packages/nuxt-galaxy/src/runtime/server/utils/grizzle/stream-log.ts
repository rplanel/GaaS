import type { Context } from 'effect'
import { PassThrough } from 'node:stream'
import { Effect } from 'effect'

/**
 * Wraps a dataset's stream to log each chunk, its end and its error.
 * `onError` hears the error the source stream failed with, before the
 * wrapper fails with it: whoever reads the wrapper may report only its own
 * failure (a storage upload answers "fetch failed"), and the source's error
 * is the one that says why.
 *
 * The error's text travels as the `streamError` annotation, not `error`: an
 * `error` annotation on a non-error line is written flat onto the wide
 * event's own `error` field (docs/LOGGING-SPEC.md, §6).
 */
export function logStreamBytes(
  stream: ReadableStream<Uint8Array> | NodeJS.ReadableStream,
  context: Context.Context<never>,
  historyId: string,
  datasetId: string,
  onError: (error: unknown) => void = () => {},
): ReadableStream<Uint8Array> | NodeJS.ReadableStream {
  const log = (message: string, extra: Record<string, unknown> = {}) =>
    Effect.runSyncWith(context)(
      Effect.log(`[sync-output] ${message}`).pipe(
        Effect.annotateLogs({ context: 'sync-output', historyId, datasetId, ...extra }),
      ),
    )

  if (stream instanceof ReadableStream) {
    let totalBytes = 0
    let reader: ReadableStreamDefaultReader<Uint8Array>
    return new ReadableStream({
      start(controller) {
        reader = stream.getReader()
        const pump = () =>
          reader.read().then(({ done, value }) => {
            if (done) {
              log('stream finished', { totalBytes })
              controller.close()
              return
            }
            totalBytes += value.byteLength
            log('stream chunk', { chunkBytes: value.byteLength, totalBytes })
            controller.enqueue(value)
            pump()
          }, (error) => {
            log('stream error', { streamError: error instanceof Error ? error.message : String(error) })
            onError(error)
            controller.error(error)
          })
        pump()
      },
      cancel(reason) {
        return reader.cancel(reason).finally(() => reader.releaseLock())
      },
    })
  }

  const pass = new PassThrough()
  let totalBytes = 0
  // eslint-disable-next-line node/prefer-global/buffer
  stream.on('data', (chunk: Buffer) => {
    totalBytes += chunk.length
    log('stream chunk', { chunkBytes: chunk.length, totalBytes })
  })
  stream.on('end', () => log('stream finished', { totalBytes }))
  stream.on('error', (error) => {
    log('stream error', { streamError: error.message })
    onError(error)
    pass.destroy(error)
  })
  stream.pipe(pass)
  return pass
}
