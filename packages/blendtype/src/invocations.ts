import type { Layer } from 'effect'
import type { GalaxyInvocation, InvocationJobsSummary } from './types'
import { Effect } from 'effect'
import { extractStatusCode, formatErrorMessage, InvocationError } from './errors'
import { GalaxyFetch, toGalaxyServiceUnavailable, withRetry } from './galaxy'
import { galaxyCall } from './galaxyCall'

/** How much of an invocation to ask Galaxy for. */
export interface GetInvocationOptions {
  /**
   * Serialise each step with its jobs. Without it a step that maps over a
   * collection reports `job_id: null` and its jobs are unreachable, so any
   * caller that records or counts a step's jobs needs this on.
   */
  readonly stepDetails?: boolean
}

export function getInvocationEffect(invocationId: string, options: GetInvocationOptions = {}) {
  const query = options.stepDetails ? { step_details: true } : undefined
  return Effect.gen(function* () {
    const fetchApi = yield* GalaxyFetch
    return yield* galaxyCall(
      signal => fetchApi<GalaxyInvocation>(`api/invocations/${encodeURIComponent(invocationId)}`, {
        method: 'GET',
        signal,
        ...(query === undefined ? {} : { query }),
      }),
      caughtError => new InvocationError({
        message: formatErrorMessage('invocation', invocationId, 'Error getting', caughtError),
        invocationId,
        statusCode: extractStatusCode(caughtError),
        cause: caughtError,
      }),
    )
  }).pipe(withRetry)
}

export function getInvocationJobsSummaryEffect(invocationId: string) {
  return Effect.gen(function* () {
    const fetchApi = yield* GalaxyFetch
    return yield* galaxyCall(
      signal => fetchApi<InvocationJobsSummary>(`api/invocations/${encodeURIComponent(invocationId)}/jobs_summary`, {
        method: 'GET',
        signal,
      }),
      caughtError => new InvocationError({
        message: formatErrorMessage('invocation jobs summary', invocationId, 'Error getting', caughtError),
        invocationId,
        statusCode: extractStatusCode(caughtError),
        cause: caughtError,
      }),
    )
  }).pipe(withRetry)
}

export function getInvocationJobsSummary(invocationId: string, layer: Layer.Layer<GalaxyFetch>) {
  return getInvocationJobsSummaryEffect(invocationId).pipe(
    toGalaxyServiceUnavailable,
    Effect.provide(layer),
    Effect.runPromise,
  )
}

export function getInvocation(invocationId: string, layer: Layer.Layer<GalaxyFetch>, options: GetInvocationOptions = {}) {
  return getInvocationEffect(invocationId, options).pipe(
    toGalaxyServiceUnavailable,
    Effect.provide(layer),
    Effect.runPromise,
  )
}
