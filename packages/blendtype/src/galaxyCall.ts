import { Effect } from 'effect'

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
  return Effect.tryPromise({
    try: signal => request(signal),
    catch: caughtError => toError(caughtError),
  })
}
