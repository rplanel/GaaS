import type { BlendTypeConfigImpl } from './config'
import type { GalaxyVersion } from './types'
import { Context, Data, Effect, Layer, Schedule } from 'effect'
import { $fetch } from 'ofetch'
import { BlendTypeConfig, makeConfigLayer, NoConfigError } from './config'
import { extractStatusCode, formatErrorMessage, GalaxyApiError } from './errors'
import { galaxyCall, trackCallStatus } from './galaxyCall'
import { recordGalaxyRetry } from './wideEvent'

/**
 * GalaxyFetch is a service that provides a fetch function that is configured with the Galaxy API key.
 * @description
 * Represents a service tag for creating a customized $fetch instance configured
 * with the Galaxy API key. This class extends the Effect Context.Service, allowing
 * it to be provided as a layer within an Effect-based application.
 *
 * @remarks
 * The created $fetch instance automatically includes the necessary headers and
 * base URL for interacting with the Galaxy API. This setup streamlines requests
 * and error handling when used alongside other layers in the Effect library.
 *
 * @example
 * ```ts
 * import { Effect } from 'effect'
 * import { GalaxyFetch, makeGalaxyLayer } from 'blendtype'
 *
 * const myEffect = Effect.gen(function* () {
 *   const fetchApi = yield* GalaxyFetch
 *   yield* Effect.logInfo(`GalaxyFetch is a ${typeof fetchApi}`)
 * }).pipe(Effect.provide(makeGalaxyLayer({ url: 'https://galaxy.example.com', apiKey: 'key' })))
 *
 * Effect.runPromise(myEffect)
 * ```
 */
export class GalaxyFetch extends Context.Service<
  GalaxyFetch,
  ReturnType<typeof $fetch.create>
>()('blendtype/GalaxyFetch') {
  static readonly layer = Layer.effect(
    GalaxyFetch,
    Effect.gen(function* () {
      const { apiKey, url } = yield* BlendTypeConfig
      if (!url || !apiKey) {
        return yield* Effect.fail(new NoConfigError({
          message: 'Galaxy URL and API key are not configured. Set GALAXY_URL and GALAXY_API_KEY environment variables or pass them in the config.',
        }))
      }
      return trackCallStatus($fetch.create({
        headers: {
          'x-api-key': apiKey,
          'accept': 'application/json, text/plain, */*',
          'Content-Type': 'application/json',
        },
        baseURL: url,
      }))
    }),
  )
}

/**
 * Builds a complete layer that satisfies GalaxyFetch (and its BlendTypeConfig dependency).
 *
 * Use this to create a single layer you can provide to any Effect that requires GalaxyFetch.
 *
 * @param config - Galaxy API configuration (url + apiKey)
 * @returns A Layer that provides GalaxyFetch (backed by a real $fetch client)
 *
 * @example
 * ```typescript
 * const layer = makeGalaxyLayer({ apiKey: 'key', url: 'https://galaxy.example.com' })
 *
 * // Use with an Effect
 * getWorkflowEffect('workflow-id').pipe(
 *   Effect.provide(layer),
 *   Effect.runPromise,
 * )
 *
 * // Use with a Promise wrapper
 * await getWorkflow('workflow-id', layer)
 * ```
 */
export function makeGalaxyLayer(config: BlendTypeConfigImpl) {
  const configLayer = makeConfigLayer(config)
  // Fresh, because `GalaxyFetch.layer` is one object shared by every call:
  // Effect reuses a layer an enclosing provide already built, so without it
  // a layer for Galaxy B provided inside one for Galaxy A would hand out
  // A's client, URL and API key (#249).
  const galaxyFetchLayer = Layer.fresh(GalaxyFetch.layer).pipe(Layer.provide(configLayer))
  // Expose both GalaxyFetch and BlendTypeConfig so downstream effects
  // that directly read config (e.g., uploadFileToHistoryFromBufferEffect for TUS endpoint)
  // are also satisfied.
  return Layer.merge(galaxyFetchLayer, configLayer)
}

export class GalaxyServiceUnavailable extends Data.TaggedError('GalaxyServiceUnavailable')<{
  readonly message: string
}> {}

export class HttpError extends Data.TaggedError('HttpError')<{
  readonly message: string
}> {}

/**
 * `GalaxyServiceUnavailable` for an error that says Galaxy answered 503, the
 * error itself otherwise: what a Promise wrapper's caller is handed.
 */
export function serviceUnavailableOr<E>(error: E): E | GalaxyServiceUnavailable {
  // Prefer status code check (more reliable) over message string matching
  if (extractStatusCode(error) === 503) {
    return new GalaxyServiceUnavailable({ message: 'Galaxy service is unavailable' })
  }
  // Fallback: check message string for client errors without statusCode (e.g., network-level)
  const errObj = error as { message?: string }
  if (errObj?.message && typeof errObj.message === 'string' && errObj.message.includes('Service Unavailable')) {
    return new GalaxyServiceUnavailable({ message: 'Galaxy service is unavailable' })
  }
  return error
}

export function toGalaxyServiceUnavailable<A, E, C>(effect: Effect.Effect<A, E, C>) {
  return Effect.mapError(effect, serviceUnavailableOr)
}

// Retry policy: exponential backoff starting at 100ms, max 3 retries.
// `Schedule.max` recurs while both schedules do, at the longer of their two
// delays, so `recurs(3)` stops it after the third retry.
export const defaultRetryPolicy = Schedule.max([
  Schedule.exponential('100 millis'),
  Schedule.recurs(3),
])

// Check if error is retryable (statusCode 429 or 503)
export function isRetryableError(error: unknown): boolean {
  const statusCode = extractStatusCode(error)
  return statusCode === 429 || statusCode === 503
}

// Reusable retry wrapper for idempotent GET operations
export function withRetry<A, E, R>(
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> {
  return effect.pipe(
    Effect.retry({
      schedule: defaultRetryPolicy,
      // The predicate runs only when the schedule still continues, so the
      // final failure grants no extra retry, and a failure the schedule never
      // offers a retry for records none. The count goes onto the wide event's
      // `galaxy.calls` (ADR 0010); with no `EvlogLogger` in context it is
      // written nowhere and the retry happens as before.
      while: (error) => {
        if (!isRetryableError(error)) {
          return false
        }
        return recordGalaxyRetry().pipe(Effect.as(true))
      },
    }),
  )
}

/**
 * Creates an HTTP error with proper status code and cause tracking.
 */
export function createHttpError(
  error: unknown,
  resourceType: string,
  resourceId?: string,
): GalaxyApiError {
  const statusCode = extractStatusCode(error)
  const message = formatErrorMessage(resourceType, resourceId, 'Error', error)

  return new GalaxyApiError({
    message,
    statusCode,
    cause: error,
  })
}

export const getVersionEffect = Effect.gen(function* () {
  const fetchApi = yield* GalaxyFetch
  return yield* galaxyCall(
    signal => fetchApi<GalaxyVersion>('/api/version', { signal }),
    caughtError => createHttpError(caughtError, 'version'),
  )
}).pipe(withRetry)

/**
 * @name getVersion
 * @description
 *
 * Get the Galaxy version.
 * @param layer - A Layer providing GalaxyFetch (use makeGalaxyLayer() to create one)
 * @returns Promise<GalaxyVersion>
 */
export function getVersion(layer: Layer.Layer<GalaxyFetch>) {
  return getVersionEffect
    .pipe(
      toGalaxyServiceUnavailable,
      Effect.provide(layer),
      Effect.runPromise,
    )
}
