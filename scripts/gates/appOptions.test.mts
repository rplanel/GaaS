/**
 * Options the root app sets that no other check reads: the root playground
 * has no tests, and its typecheck leaves its root-level option files out.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

describe('the root app\'s Pinia Colada options', () => {
  it('render a page whose query fails on the server rather than answer it with a 500 (#302, !308 R4)', async () => {
    // `@pinia/colada-nuxt` reads this file only from the app's root, so the
    // root app is the only place GaaS can set it for every query at once. A
    // misspelled key is not caught by any typecheck either.
    const { default: options } = await import('../../playground/colada.options.ts')
    assert.equal(options.queryOptions?.ssrCatchError, true)
  })
})
