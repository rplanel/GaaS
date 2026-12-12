import { isNuxtError } from '#app'

/**
 * What of an `Error` crosses from the server render to the browser in the
 * Nuxt payload: what `getErrorMessage` and `useErrorStatus` read, and nothing
 * else. Not the stack, nor what ofetch hangs on a `FetchError` (the request,
 * its options and headers, the response body).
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
 */
export function reduceError(value: unknown): SerializedError | false {
  if (!(value instanceof Error) || isNuxtError(value))
    return false
  const { statusCode, statusMessage } = value as Partial<Record<'statusCode' | 'statusMessage', unknown>>
  return {
    name: value.name,
    message: value.message,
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
