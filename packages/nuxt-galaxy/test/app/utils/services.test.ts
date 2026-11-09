import { describe, expect, it } from 'vitest'
import { BrowserSupabaseClaims, BrowserSupabaseClient } from '../../../src/runtime/app/utils/supabase'

/**
 * #248. Every service id has the `<package>/<ClassName>` shape, including the
 * browser services no endpoint test exercises: a rename that leaves their ids
 * behind fails here, not silently.
 */
describe('effect service ids', () => {
  it('the browser services take the <package>/<ClassName> shape', () => {
    expect(BrowserSupabaseClient.key).toBe('nuxt-galaxy/BrowserSupabaseClient')
    expect(BrowserSupabaseClaims.key).toBe('nuxt-galaxy/BrowserSupabaseClaims')
  })
})
