import { definePayloadPlugin, definePayloadReducer, definePayloadReviver } from '#app'
import { reduceError, reviveError } from '../payload/errorPayload'

/** Lets an `Error` held by a failed query cross the Nuxt payload: see `reduceError` (#302). */
export default definePayloadPlugin(() => {
  definePayloadReducer('Error', reduceError)
  definePayloadReviver('Error', reviveError)
})
