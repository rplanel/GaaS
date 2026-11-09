import type { Layer } from 'effect'
import type { ShowFullJobResponse } from './types'
import { Effect } from 'effect'
import { extractStatusCode, formatErrorMessage, JobError } from './errors'
import { GalaxyFetch, toGalaxyServiceUnavailable, withRetry } from './galaxy'
import { galaxyCall } from './galaxyCall'

export function getJobEffect(jobId: string) {
  return Effect.gen(function* () {
    const fetchApi = yield* GalaxyFetch
    return yield* galaxyCall(
      signal => fetchApi<ShowFullJobResponse>(`api/jobs/${jobId}?full=true`, {
        method: 'GET',
        signal,
      }),
      caughtError => new JobError({
        message: formatErrorMessage('job', jobId, 'Error getting', caughtError),
        jobId,
        statusCode: extractStatusCode(caughtError),
        cause: caughtError,
      }),
    )
  }).pipe(withRetry)
}

export function getJob(jobId: string, layer: Layer.Layer<GalaxyFetch>) {
  return getJobEffect(jobId).pipe(
    toGalaxyServiceUnavailable,
    Effect.provide(layer),
    Effect.runPromise,
  )
}
