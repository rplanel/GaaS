import type { Layer } from 'effect'
import { Effect, Stream } from 'effect'
import { z } from 'zod'
import { extractStatusCode, formatErrorMessage, GalaxyEventStreamError } from './errors'
import { GalaxyFetch, serviceUnavailableOr } from './galaxy'
import { galaxyOpenStream } from './galaxyCall'
import { withoutRequest } from './redact'

/**
 * A history, or a dataset or collection in it, changed in Galaxy. It says
 * which histories, never what changed: read them to find out.
 */
export interface GalaxyHistoryUpdate {
  readonly _tag: 'HistoryUpdate'
  /** The histories that changed, as Galaxy's encoded ids. */
  readonly historyIds: ReadonlyArray<string>
}

/**
 * Any other event Galaxy sent, as it came: its type (`notification_update`,
 * `entry_point_update`, a type a later Galaxy adds) and its `data`, not
 * decoded. A `history_update` whose `data` does not read as history ids is
 * handed on here too, rather than dropped.
 */
export interface GalaxyOtherEvent {
  readonly _tag: 'OtherEvent'
  /** The event's type, from its `event:` line. */
  readonly event: string
  /** The event's `data:` lines, joined by newlines. */
  readonly data: string
}

/** A **Galaxy event**: Galaxy announcing that something changed. */
export type GalaxyEvent = GalaxyHistoryUpdate | GalaxyOtherEvent

/**
 * The connection is registered: Galaxy sends this first, once per
 * connection, before any event. Not a change.
 */
export interface GalaxyEventStreamReady {
  readonly _tag: 'Ready'
}

/**
 * Galaxy is still there: a comment it sends after 30 s with no event. Not a
 * change; a caller that watches the connection's health counts on it.
 */
export interface GalaxyEventStreamKeepalive {
  readonly _tag: 'Keepalive'
}

/** What Galaxy's event stream hands its caller. */
export type GalaxyEventStreamItem = GalaxyEvent | GalaxyEventStreamReady | GalaxyEventStreamKeepalive

/**
 * One frame being read: the fields seen since the last blank line. `data` is
 * `undefined` until a `data:` line comes.
 */
interface Frame {
  readonly event: string
  readonly data: ReadonlyArray<string> | undefined
}

const EMPTY_FRAME: Frame = { event: '', data: undefined }

/**
 * One line of the stream read into the frame (the WHATWG rules for an event
 * stream, cut to what Galaxy sends): a blank line ends a frame and hands it
 * on, a line starting with `:` is a comment, and any other line is a field,
 * its name before the first `:` and its value after it, less one leading
 * space. `id:` and `retry:` serve a reconnecting `EventSource`, which this is
 * not, and are read past like any field not named here.
 *
 * One departure from those rules, on purpose: a frame whose data are empty is
 * handed on, where an `EventSource` drops it, because Galaxy's `ready`
 * (`event: ready`, `data: ` with nothing after) is such a frame.
 */
function readLine(frame: Frame, line: string): readonly [Frame, ReadonlyArray<GalaxyEventStreamItem>] {
  if (line === '') {
    if (frame.event === '' && frame.data === undefined)
      return [EMPTY_FRAME, []]
    return [EMPTY_FRAME, [itemOf(frame.event === '' ? 'message' : frame.event, (frame.data ?? []).join('\n'))]]
  }
  if (line.startsWith(':'))
    return [frame, [{ _tag: 'Keepalive' }]]
  const colon = line.indexOf(':')
  const field = colon === -1 ? line : line.slice(0, colon)
  const raw = colon === -1 ? '' : line.slice(colon + 1)
  const value = raw.startsWith(' ') ? raw.slice(1) : raw
  if (field === 'event')
    return [{ ...frame, event: value }, []]
  if (field === 'data')
    return [{ ...frame, data: [...(frame.data ?? []), value] }, []]
  return [frame, []]
}

const historyUpdateData = z.object({ history_ids: z.array(z.string()) })

/** A whole frame as what the caller is handed. */
function itemOf(event: string, data: string): GalaxyEventStreamItem {
  if (event === 'ready')
    return { _tag: 'Ready' }
  if (event === 'history_update') {
    const parsed = historyUpdateData.safeParse(parseJson(data))
    if (parsed.success)
      return { _tag: 'HistoryUpdate', historyIds: parsed.data.history_ids }
  }
  return { _tag: 'OtherEvent', event, data }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text)
  }
  catch {
    return undefined
  }
}

/**
 * Whether a `content-type` header names an event stream: its media type,
 * before any parameter (`; charset=utf-8`), read case-insensitively. A
 * missing header is not one: Galaxy always sends it, so an answer without it
 * comes from something in front of Galaxy.
 */
function isEventStream(contentType: string | null | undefined): boolean {
  return contentType?.split(';')[0]?.trim().toLowerCase() === 'text/event-stream'
}

function toEventStreamError(action: string) {
  return (caught: unknown) => new GalaxyEventStreamError({
    message: formatErrorMessage('event stream', undefined, action, caught),
    statusCode: extractStatusCode(caught),
    cause: withoutRequest(caught),
  })
}

/**
 * Opens Galaxy's event stream (`GET /api/events/stream`, Galaxy 26.1 and
 * later, when its admin set `enable_sse_updates`) and hands on what it sends:
 * each **Galaxy event**, a `HistoryUpdate` decoded to its history ids and any
 * other type as it came, plus the `Ready` that opens every connection and
 * each `Keepalive`, which say the connection is alive and are not changes.
 *
 * One run of the stream is one connection, sent with the API key in the
 * `x-api-key` header, never in the URL. It ends when Galaxy closes the
 * stream, and fails with a `GalaxyEventStreamError` when Galaxy refuses it,
 * the connection drops, or Galaxy answers with something other than an event
 * stream: a `content-type` that is not `text/event-stream` (parameters and
 * case aside), or none, fails it on opening, before any item, with the
 * content type in the message, so a maintenance page served with a 200 is
 * never read as a stream that ended. It does not retry, has no per-call timeout and never
 * reconnects. Galaxy does not replay what it sent while nobody was
 * connected, so reconnecting, and knowing what a gap means, are the
 * caller's. Closing the stream's scope, or interrupting whatever runs it,
 * closes the connection.
 *
 * Nothing is opened until the stream runs.
 *
 * @example
 * ```typescript
 * const wakeUps = streamGalaxyEventsEffect().pipe(
 *   Stream.filter(item => item._tag === 'HistoryUpdate'),
 *   Stream.runForEach(update => Effect.logInfo('changed').pipe(
 *     Effect.annotateLogs({ historyIds: update.historyIds }),
 *   )),
 * )
 * ```
 */
export function streamGalaxyEventsEffect(): Stream.Stream<GalaxyEventStreamItem, GalaxyEventStreamError, GalaxyFetch> {
  return Stream.unwrap(Effect.gen(function* () {
    const fetchApi = yield* GalaxyFetch
    const { body, contentType } = yield* galaxyOpenStream(
      async (signal) => {
        // `undefined` until the hook sees the response, `null` when it
        // carries no content type
        const answered: { contentType?: string | null } = {}
        const body = await fetchApi<ReadableStream<Uint8Array>, 'stream'>('api/events/stream', {
          method: 'GET',
          responseType: 'stream',
          headers: { accept: 'text/event-stream' },
          // ofetch retries a GET once by default, at once, on a 408, 409,
          // 425, 429 or 5xx or a network error: one run is one request.
          retry: false,
          signal,
          onResponse({ response }) {
            answered.contentType = response.headers.get('content-type')
          },
        })
        return { body, contentType: answered.contentType }
      },
      toEventStreamError('Error opening'),
    )
    if (body == null)
      return yield* toEventStreamError('Error opening')(new Error('Galaxy answered with no body'))
    // A 200 that is not an event stream (a front end's maintenance page)
    // would otherwise be read as a stream that ends with nothing in it, which
    // a caller cannot tell from Galaxy closing the stream. Failing here, in
    // the scope, also closes the connection with the unread body.
    if (!isEventStream(contentType)) {
      const answer = contentType == null ? 'with no content type' : contentType
      return yield* toEventStreamError('Error opening')(new Error(`Galaxy answered ${answer}, not an event stream`))
    }
    return Stream.fromReadableStream({ evaluate: () => body, onError: toEventStreamError('Error reading') })
  })).pipe(
    Stream.decodeText,
    Stream.splitLines,
    // A frame Galaxy did not finish before the stream ended is dropped, as
    // an `EventSource` drops it.
    Stream.mapAccum(() => EMPTY_FRAME, readLine),
  )
}

/**
 * The Promise-side twin of {@link streamGalaxyEventsEffect}: the same
 * connection as an async iterable. Each `for await` over it opens one
 * connection, when it starts; leaving the loop (`break`, `return`, a throw)
 * closes it, as does calling `return()` on its iterator. A refused or dropped
 * connection, or an answer that is not an event stream, throws the
 * `GalaxyEventStreamError` from the loop, or
 * `GalaxyServiceUnavailable` when Galaxy answered 503; a layer that fails to
 * build, such as `makeGalaxyLayer`'s with no URL or key, throws its own error.
 *
 * @example
 * ```typescript
 * for await (const item of streamGalaxyEvents(layer)) {
 *   if (item._tag === 'HistoryUpdate')
 *     wakeUp(item.historyIds)
 * }
 * ```
 */
export function streamGalaxyEvents<LayerError = never>(layer: Layer.Layer<GalaxyFetch, LayerError>): AsyncIterable<GalaxyEventStreamItem> {
  return streamGalaxyEventsEffect().pipe(
    Stream.mapError(serviceUnavailableOr),
    Stream.provide(layer),
    Stream.toAsyncIterable,
  )
}
