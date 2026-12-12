import { definePayloadPlugin, definePayloadReducer, definePayloadReviver } from '#app'
import { reduceError, reviveError } from '../payload/errorPayload'

/**
 * Lets an `Error` held by a failed query cross the Nuxt payload, so that page
 * renders with the query's error rather than as a whole-page 500 (#302).
 */
export default definePayloadPlugin(() => {
  definePayloadReducer('Error', reduceError)
  definePayloadReviver('Error', reviveError)
})
