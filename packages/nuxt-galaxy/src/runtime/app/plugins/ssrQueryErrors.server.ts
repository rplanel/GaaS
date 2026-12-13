import type { RequestLogger } from 'evlog'
import type { SerializedError } from '../payload/errorPayload'
import { defineNuxtPlugin, useRequestEvent } from '#app'
import { useQueryCache } from '@pinia/colada'
import { useLogger } from 'evlog'
import { serializeError } from '../payload/errorPayload'

/** One query that failed while the page rendered on the server, as its request's wide event lists it. */
interface SsrQueryError extends SerializedError {
  key: unknown[]
}

/**
 * Writes each query that fails while a page renders on the server onto the
 * page request's wide event, as `ssrQueryErrors` (#316). An app that sets
 * Pinia Colada's `ssrCatchError` renders such a page with the error in the
 * payload and answers 200, and would otherwise leave no server trace of it.
 * An app without it also logs the failure beside its 500; that duplicate is
 * accepted, so this needs to know nothing of each query's options.
 *
 * It writes only the fields `serializeError` keeps, the ones the payload
 * already sends the browser: no cause, no stack, nothing ofetch hangs on a
 * `FetchError`.
 */
export default defineNuxtPlugin({
  name: 'nuxt-galaxy:ssr-query-errors',
  // The query cache reads the options Pinia Colada's own plugin provides.
  dependsOn: ['Pinia Colada'],
  setup() {
    const log = requestLogger()
    if (!log)
      return

    useQueryCache().$onAction(({ name, args, onError }) => {
      if (name !== 'fetch')
        return
      const [entry] = args
      onError((error) => {
        // A fetch superseded by a newer one, or cancelled, rejects without
        // reaching the entry: nothing failed for the page (as Colada's own
        // `PiniaColadaQueryHooksPlugin` judges it).
        if (entry.state.value.error !== error)
          return
        const failure: SsrQueryError = { key: [...entry.key], ...serializeFailure(error) }
        // The level is set rather than `log.error()` called, which would
        // write the error's stack into the event's own `error` field.
        log.setLevel('error')
        // evlog's merge appends to an array, one entry per failed fetch: a
        // query a layout and its page both fetch, failing twice, is listed twice.
        log.set({ ssrQueryErrors: [failure] })
      })
    })
  },
})

/**
 * The page request's evlog logger. `evlog/nuxt` hands every request one, even
 * on a route the app excludes or with its logs off: those events are simply
 * not emitted. Only a request with no evlog Nitro plugin has none, and then
 * the plugin skips without a word: no throw, no console fallback.
 */
function requestLogger(): RequestLogger | undefined {
  const event = useRequestEvent()
  if (!event)
    return undefined
  try {
    return useLogger(event)
  }
  catch {
    return undefined
  }
}

/** A query may reject with something other than an `Error`; it is named for what it is and printed. */
function serializeFailure(error: unknown): SerializedError {
  return error instanceof Error
    ? serializeError(error)
    : { name: typeof error, message: String(error) }
}
