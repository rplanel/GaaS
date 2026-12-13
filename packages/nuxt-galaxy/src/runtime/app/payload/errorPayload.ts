import { isNuxtError } from '#app'

/**
 * What of an `Error` crosses from the server render to the browser in the
 * Nuxt payload: what `getErrorMessage` and `useErrorStatus` read, and nothing
 * else. Not the stack, nor what ofetch hangs on a `FetchError` (the request,
 * its options and headers, the response body). The message goes as it is, and
 * a `FetchError`'s message names the method and URL it failed on.
 */
export interface SerializedError {
  name: string
  message: string
  statusCode?: number
  statusMessage?: string
}

/**
 * Pinia Colada keeps a failed query's `Error` in its cache, and
 * `@pinia/colada-nuxt` puts the cache into the payload as it is. devalue has
 * no case for `Error` and Nuxt reduces only its own `NuxtError`, so without
 * this one failed query during server rendering answers the whole page with a
 * 500 (#302). A `NuxtError` is left to Nuxt's reducer, which keeps its class.
 * This reducer runs before any registered later, so an `Error` subclass that
 * another payload reducer should keep would need excluding here too.
 */
export function reduceError(value: unknown): SerializedError | false {
  if (!(value instanceof Error) || isNuxtError(value))
    return false
  return serializeError(value)
}

/**
 * The fields of an `Error` that may leave the server: the payload sends them
 * to the browser (`reduceError`) and the server's log writes them for a query
 * that failed while the page rendered (#316), so the two cannot drift apart.
 */
export function serializeError(error: Error): SerializedError {
  const { statusCode, statusMessage } = error as Partial<Record<'statusCode' | 'statusMessage', unknown>>
  return {
    name: error.name,
    message: error.message,
    ...(typeof statusCode === 'number' ? { statusCode } : {}),
    ...(typeof statusMessage === 'string' ? { statusMessage } : {}),
  }
}

/** Rebuilds what `reduceError` sent as an `Error`, so the browser's cache holds the same kind of value the server's did. */
export function reviveError(data: SerializedError): Error {
  const { name, message, ...status } = data
  const error = Object.assign(new Error(message), status)
  error.name = name
  return error
}
