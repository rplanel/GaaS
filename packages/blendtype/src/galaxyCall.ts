import type { Scope } from 'effect'
import type { $Fetch, FetchOptions, FetchRequest, ResponseType } from 'ofetch'
import type { EvlogLoggerService } from './wideEvent'
import { Cause, Effect, Option } from 'effect'
import { EvlogLogger } from 'evlog/effect'
import { BlendTypeConfig } from './config'
import { extractStatusCode } from './errors'
import { elapsedMsSince, recordBodyTimeout, recordGalaxyCall } from './wideEvent'

/**
 * What one attempt of one Galaxy call carries while it runs: when its request
 * was sent, and every response it received, counted by status code.
 */
interface GalaxyCallSink {
  /** When the attempt's request was sent. Unset before that. */
  startedAt?: number
  /** How many responses the attempt received, by status code. Unset until the first. */
  statuses?: Record<string, number>
}

/**
 * One attempt's sink, by the signal its request carries. `galaxyCall` writes
 * the sink here before the request goes out, and a `trackCallStatus` fetch
 * — which cannot see the call's own closure — finds it there again when a
 * response arrives. The map holds one entry per attempt and lets them go when
 * the signal does.
 */
const sinks = new WeakMap<AbortSignal, GalaxyCallSink>()

/** The sink the request's options carry, or none when the request is not one of this wrapper's attempts. */
function sinkFor(options: { signal?: AbortSignal | null } | undefined): GalaxyCallSink | undefined {
  return options?.signal == null ? undefined : sinks.get(options.signal)
}

/**
 * The request's options with an `onResponse` hook that counts the response's
 * status into the attempt's sink. The hook fires before the call resolves and
 * also when it fails, where no call site sees the response — and once per
 * response ofetch answers with, including its own internal retry's, so the
 * sink holds every response the attempt received, not only the last.
 */
function withStatusHook<R extends ResponseType>(options: FetchOptions<R> | undefined, sink: GalaxyCallSink): FetchOptions<R> {
  const onResponse = options?.onResponse
  return {
    ...options,
    // ofetch awaits its hooks one by one, so the request's own hooks keep
    // that: the status is counted after they have all run.
    async onResponse(context) {
      if (Array.isArray(onResponse)) {
        for (const hook of onResponse) {
          await hook(context)
        }
      }
      else if (onResponse !== undefined) {
        await onResponse(context)
      }
      const code = String(context.response.status)
      sink.statuses = { ...sink.statuses, [code]: (sink.statuses?.[code] ?? 0) + 1 }
    },
  }
}

/** Whether the attempt's hook counted any response into its statuses. */
function anyResponse(statuses: Record<string, number> | undefined): boolean {
  return statuses !== undefined && Object.keys(statuses).length > 0
}

/**
 * The statuses a failure that had none counted records: the status of the
 * error it became, once — or none, when the error carries no status, as a
 * network error or an abort does not.
 */
function statusFallback(code: number | undefined): Record<string, number> | undefined {
  return code === undefined ? undefined : { [String(code)]: 1 }
}

/**
 * Wraps a `$fetch` instance so the response of every request whose options
 * carry one of this module's attempt sinks reports its status into that sink.
 * A request whose options carry no sink — a host's own call, or one of the
 * fetch's `raw`, `native` and `create`, which no blendtype call site reaches —
 * passes through as the wrapped fetch built it.
 */
export function trackCallStatus(fetch: $Fetch): $Fetch {
  const tracked = ((request: FetchRequest, options?: FetchOptions) => {
    const sink = sinkFor(options)
    if (sink === undefined)
      return fetch(request, options)
    return fetch(request, withStatusHook(options, sink))
  }) as $Fetch
  return Object.assign(tracked, { raw: fetch.raw.bind(fetch), native: fetch.native, create: fetch.create })
}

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
      Option.flatMap(config, ({ callTimeoutMs }) => Option.fromNullishOr(callTimeoutMs)),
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
 * around the call instead (#238), and the Effect v4 bump migrates this one
 * function, not nineteen call sites (#249).
 *
 * Each attempt is recorded on the wide event under `galaxy.calls` (ADR 0010):
 * one settled attempt is one entry in `count`, and `statuses` counts every
 * response the attempt received — the hook fires once per response, so
 * ofetch's own internal retry's are among them — or, when no response was
 * counted for the attempt (a network error, or a fetch that is not the
 * wrapped one), the status of the domain error it became, recorded once. The
 * recording sits before `Effect.timeout`, so an attempt the timeout
 * interrupts is recorded only by the handler below, and an attempt an
 * interruption interrupts is recorded by neither.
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
    const sink: GalaxyCallSink = {}
    const call = Effect.tryPromise({
      try: (signal) => {
        sinks.set(signal, sink)
        sink.startedAt = Date.now()
        return request(signal)
      },
      catch: caughtError => toError(caughtError),
    })
    // The attempt's totals, recorded before the timeout so a call the timeout
    // interrupts is counted once, by the handler below.
    const recorded = call.pipe(
      Effect.tap(() => recordGalaxyCall({ durationMs: elapsedMsSince(sink.startedAt), statuses: sink.statuses })),
      Effect.tapError(error => recordGalaxyCall({
        durationMs: elapsedMsSince(sink.startedAt),
        // The hook never fires for a fetch that is not the wrapped one — a
        // host's hand-built layer, a test's mock — so a failure of theirs
        // carries the status the error became from. Through the wrapped fetch
        // the hook has already counted every response the attempt received,
        // and the fallback must not add a second entry for one.
        statuses: anyResponse(sink.statuses) ? sink.statuses : statusFallback(extractStatusCode(error)),
      })),
    )
    if (callTimeoutMs === null) {
      return recorded
    }
    return recorded.pipe(
      Effect.timeout(callTimeoutMs),
      Effect.catchIf(Cause.isTimeoutError, () =>
        recordGalaxyCall({ durationMs: elapsedMsSince(sink.startedAt), timedOut: true, statuses: sink.statuses }).pipe(
          Effect.andThen(Effect.fail(toError(new Cause.TimeoutError(`Galaxy did not answer within ${describeTimeout(callTimeoutMs)}`)))),
        )),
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
 *   aborted and the stream fails with `toError` of a `TimeoutError`, as
 *   a call past its limit fails. A body that keeps sending is never cut
 *   off, however long it takes; that is the reader's own limit to set. The
 *   wait starts when the reader asks, so a slow reader does not count
 *   against Galaxy. The stall is recorded under `galaxy.calls.timeouts`,
 *   and only there: the attempt already settled at its headers, which
 *   `galaxyCall` counted (see `guardBody`).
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
        // The body's request carries the transfer's signal, not the call's,
        // so the attempt's sink must follow it there for `trackCallStatus`
        // to find it.
        const sink = sinks.get(signal)
        if (sink !== undefined)
          sinks.set(transfer.signal, sink)
        return request(transfer.signal)
      },
      toError,
    )
    if (typeof ReadableStream === 'undefined' || !(body instanceof ReadableStream)) {
      return body
    }
    // The stall's recording happens inside the stream's `pull`, outside
    // Effect, so the logger is looked up here, where the Effect still runs.
    const loggerOption = yield* Effect.serviceOption(EvlogLogger)
    return guardBody(
      body,
      transfer,
      yield* callTimeoutMsOf,
      toError,
      Option.isSome(loggerOption) ? loggerOption.value : undefined,
    )
  })
}

/**
 * A Galaxy call that opens a stream meant to stay open, Galaxy's event stream
 * (#307), and answers what `request` resolves to once Galaxy has sent its
 * headers: the body, with whatever of the response the caller needs to judge
 * it (the event stream reads its content type through ofetch's `onResponse`
 * hook). Judging the answer is the caller's; this function checks nothing of
 * it, and a caller that fails on it does so inside the scope, so the body it
 * leaves unread goes with the request when the scope closes.
 *
 * As in `galaxyStreamCall`, the scope owns the request: it is sent with a
 * signal of its own, aborted when the scope closes, and until the headers
 * arrive an interruption aborts it too. Unlike every other call it has no
 * limit at all: `callTimeoutMs` would cut off a stream that is quiet between
 * keepalives, and a connection that must stay open has no "too long". Nor is
 * it recorded under `galaxy.calls`, whose duration and count describe a
 * request that ends; the caller holding the stream reports on it.
 */
export function galaxyOpenStream<T, E>(
  request: (signal: AbortSignal) => Promise<T>,
  toError: (caught: unknown) => E,
): Effect.Effect<T, E, Scope.Scope> {
  return Effect.gen(function* () {
    const transfer = yield* Effect.acquireRelease(
      Effect.sync(() => new AbortController()),
      transfer => Effect.sync(() => transfer.abort()),
    )
    return yield* Effect.tryPromise({
      try: (signal) => {
        signal.addEventListener('abort', () => transfer.abort(signal.reason), { once: true })
        return request(transfer.signal)
      },
      catch: toError,
    })
  })
}

/**
 * The body as a stream read on demand: each read waits at most `idleMs` for
 * Galaxy, and a read that fails — a stall, or the transfer aborted under
 * it — aborts the transfer and fails the stream with `toError`.
 *
 * `logger` carries the `EvlogLogger` `galaxyStreamCall` looked up, or nothing
 * when there was none: `pull` runs outside Effect, so the stall's recording
 * cannot ask the context for it.
 */
function guardBody<E>(
  body: ReadableStream<Uint8Array>,
  transfer: AbortController,
  idleMs: number | null,
  toError: (caught: unknown) => E,
  logger: EvlogLoggerService | undefined,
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
                  () => reject(new Cause.TimeoutError(`Galaxy sent no data within ${describeTimeout(idleMs)}`)),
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
        // The wait's own timer is the only thing that rejects with a
        // `TimeoutError` here — with no `idleMs` there is no timer — so only
        // a stall records one under `galaxy.calls.timeouts`: an
        // interruption's abort (a scope close, a cancel) and a mid-body
        // network error are not timeouts, and record nothing. A stall
        // records only that: the attempt already settled at its headers,
        // which `galaxyCall` counted.
        if (Cause.isTimeoutError(caught) && logger !== undefined)
          recordBodyTimeout(logger)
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
