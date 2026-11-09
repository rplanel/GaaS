import { Effect } from 'effect'
import { describe, expect, it } from 'vitest'
import { Drizzle } from '../../../src/runtime/server/utils/drizzle'
import { UrlFetch } from '../../../src/runtime/server/utils/fetch'
import { ServerSupabaseClaims, ServerSupabaseClient } from '../../../src/runtime/server/utils/grizzle/supabase'
import { mockDrizzleTag, mockServerSupabaseClaimsTag, mockServerSupabaseClientTag } from '../mockServices'

/**
 * #248. Every service id has the `<package>/<ClassName>` shape, and every
 * mock that stands in for a service uses the real id. The module mocks in the
 * endpoint tests mean no runtime comparison ever sees a mock's id — the
 * handler provides and reads the same mock class — so these pins are what
 * makes a drifted id fail loudly.
 */
describe('effect service ids', () => {
  it('the server services take the <package>/<ClassName> shape', () => {
    expect(Drizzle.key).toBe('nuxt-galaxy/Drizzle')
    expect(UrlFetch.key).toBe('nuxt-galaxy/UrlFetch')
    expect(ServerSupabaseClient.key).toBe('nuxt-galaxy/ServerSupabaseClient')
    expect(ServerSupabaseClaims.key).toBe('nuxt-galaxy/ServerSupabaseClaims')
  })

  it('a mock tag stands in on the real service\'s id, not a stale copy of it', () => {
    expect(mockDrizzleTag({}).key).toBe(Drizzle.key)
    expect(mockServerSupabaseClientTag(() => Effect.succeed({})).key).toBe(ServerSupabaseClient.key)
    expect(mockServerSupabaseClaimsTag(() => Effect.succeed(null)).key).toBe(ServerSupabaseClaims.key)
  })
})
