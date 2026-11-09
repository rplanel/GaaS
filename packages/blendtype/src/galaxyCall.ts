import type { Scope } from 'effect'
import { Cause, Effect, Option } from 'effect'
import { BlendTypeConfig } from './config'

/**
 * The config's `callTimeoutMs`, or `null` when there is none. Unset by
 * default: a host that passes no `callTimeoutMs` — every request handler —
 * gets a call with no limit. A limit that is not a positive finite number
 * reads as none too (R7 of the !255 first review), ofetch's own reading of
 * `timeout: 0`: a `Number(process.env…)` the variable behind came back
 * `NaN` or `0` must not fail every call at once.
 */
const callTimeoutMsOf: Effect.Effect<number | null> = Effect.map(
  Effect.serviceOption(BlendTypeConfig),
  (config) => {
    const configured = Option.getOrNull(
      Option.flatMap(config, ({ callTimeoutMs }) => Option.fromNullable(callTimeoutMs)),
    )
    return typeof configured === 'number' && Number.isFinite(configured) && configured > 0
      ? configured
      : null
  },
)

/**
 * The one function every Galaxy HTTP call goes through (#246).
 *
 * Each operation describes its request and the domain error a failure
 * becomes; this function is the only place that turns both into an `Effect`,
 * so it is the only place that has to care how Effect runs a Promise. It
 * passes the `AbortSignal` Effect hands a running `tryPromise` to the
 * request, so an interrupted call — a timeout, a cancelled request, a
 * shutdown — aborts its HTTP request instead of letting it run on.
 *
 * `withRetry` is not here on purpose: a read wraps its request with it, a
 * write does not, and the caller says which it is. Set ofetch's `timeout`
 * option nowhere in reach of this function: ofetch ignores it once a request
 * carries a signal, so a per-call timeout plugs in with `Effect.timeout`
 * around the call instead (#238), and the Galaxy-call counters plug in here
 * (#251), and the Effect v4 bump migrates this one function, not nineteen
 * call sites (#249).
 *
 * Not part of the package's surface: `src/index.ts` re-exports nothing of
 * this module, so only blendtype's own operations call Galaxy through it.
 *
 * @example
 * ```ts
 * galaxyCall(
 *   signal => fetchApi<GalaxyVersion>('/api/version', { signal }),
 *   caughtError => new GalaxyApiError({ message: '…', cause: caughtError }),
 * )
 * ```
 */
export function galaxyCall<T, E>(
  request: (signal: AbortSignal) => Promise<T>,
  toError: (caught: unknown) => E,
): Effect.Effect<T, E> {
  return Effect.flatMap(callTimeoutMsOf, (callTimeoutMs) => {
    const call = Effect.tryPromise({
      try: signal => request(signal),
      catch: caughtError => toError(caughtError),
    })
    if (callTimeoutMs === null) {
      return call
    }
    return call.pipe(
      Effect.timeout(callTimeoutMs),
      Effect.catchIf(Cause.isTimeoutException, () =>
        Effect.fail(toError(new Cause.TimeoutException(`Galaxy did not answer within ${describeTimeout(callTimeoutMs)}`)))),
    )
  })
}

/**
 * A Galaxy call whose answer is a body to stream (#238, R1 of the !255 first
 * review). The call resolves when Galaxy sends the headers, long before the
 * body is read, so `galaxyCall` alone would leave the body outside every
 * limit: its `Effect.timeout` has nothing left to time, and the signal it
 * aborts belonged to a `tryPromise` that has already succeeded. This keeps
 * the body under the same two rules as the call:
 *
 * - **The scope owns the request.** The request is sent with a signal of
 *   its own, aborted when the scope closes, so a reader interrupted while
 *   the body is still coming (a time limit, a shutdown) aborts it, and the
 *   stream it was reading fails rather than waiting on. Read the stream
 *   inside the scope: once it closes, the body is gone.
 * - **`callTimeoutMs` limits silence.** While a read waits on Galaxy, Galaxy
 *   has `callTimeoutMs` to send the next chunk. Past it the request is
 *   aborted and the stream fails with `toError` of a `TimeoutException`, as
 *   a call past its limit fails. A body that keeps sending is never cut
 *   off, however long it takes; that is the reader's own limit to set. The
 *   wait starts when the reader asks, so a slow reader does not count
 *   against Galaxy.
 *
 * Cancelling the stream aborts the request too, which is what ends it for a
 * caller with no scope to close (a Promise wrapper).
 *
 * The limit applies to a web `ReadableStream`, which is what ofetch answers
 * `responseType: 'stream'` with; any other stream is handed on as it came,
 * under the scope's abort alone.
 */
export function galaxyStreamCall<E>(
  request: (signal: AbortSignal) => Promise<ReadableStream<Uint8Array> | NodeJS.ReadableStream>,
  toError: (caught: unknown) => E,
): Effect.Effect<ReadableStream<Uint8Array> | NodeJS.ReadableStream, E, Scope.Scope> {
  return Effect.gen(function* () {
    const transfer = yield* Effect.acquireRelease(
      Effect.sync(() => new AbortController()),
      transfer => Effect.sync(() => transfer.abort()),
    )
    const body = yield* galaxyCall(
      (signal) => {
        // Until the headers arrive, the call's own signal — its timeout,
        // an interruption — ends the request as it ends any call.
        signal.addEventListener('abort', () => transfer.abort(signal.reason), { once: true })
        return request(transfer.signal)
      },
      toError,
    )
    if (typeof ReadableStream === 'undefined' || !(body instanceof ReadableStream)) {
      return body
    }
    return guardBody(body, transfer, yield* callTimeoutMsOf, toError)
  })
}

/**
 * The body as a stream read on demand: each read waits at most `idleMs` for
 * Galaxy, and a read that fails — a stall, or the transfer aborted under
 * it — aborts the transfer and fails the stream with `toError`.
 */
function guardBody<E>(
  body: ReadableStream<Uint8Array>,
  transfer: AbortController,
  idleMs: number | null,
  toError: (caught: unknown) => E,
): ReadableStream<Uint8Array> {
  const reader = body.getReader()
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        const next = idleMs === null
          ? await reader.read()
          : await Promise.race([
              reader.read(),
              new Promise<never>((_resolve, reject) => {
                timer = setTimeout(
                  () => reject(new Cause.TimeoutException(`Galaxy sent no data within ${describeTimeout(idleMs)}`)),
                  idleMs,
                )
              }),
            ])
        if (next.done)
          controller.close()
        else
          controller.enqueue(next.value)
      }
      catch (caught) {
        transfer.abort(caught)
        controller.error(toError(caught))
      }
      finally {
        clearTimeout(timer)
      }
    },
    async cancel(reason) {
      transfer.abort(reason)
      // The abort may already have failed the body, which a cancel then
      // reports; the request is over either way.
      await reader.cancel(reason).catch(() => {})
    },
  }, { highWaterMark: 0 })
}

/** `50 ms` under a second, `60 s` above it, as the timeout's message reads. */
function describeTimeout(callTimeoutMs: number): string {
  return callTimeoutMs >= 1000 ? `${Math.round(callTimeoutMs / 1000)} s` : `${callTimeoutMs} ms`
}
