import { Context, Layer } from 'effect'

/**
 * Builds the mock tag a test replaces a server service's module export with.
 *
 * The ids are the real services' ids, written once here; `test/server/utils/
 * services.test.ts` pins each against the real tag's `key`, so a rename that
 * leaves a mock behind fails loudly. A test file that redeclares the class
 * with its own literal id instead keeps passing on a stale id: the module
 * mock means the handler provides and reads the same class and never compares
 * ids (#248).
 *
 * The returned class carries the layer the handler's `Effect.provide
 * (Service.layer)` provides: the service value is the test's, the tag id is
 * the real service's.
 *
 * This module imports no source module, on purpose: the test files that use
 * it mock those modules, and a helper that imported one would evaluate the
 * mock's factory before the test file's `const` runs (`Cannot access
 * 'MockDrizzle' before initialization`).
 */
export function mockDrizzleTag<T>(service: T) {
  class MockDrizzle extends Context.Service<MockDrizzle, any>()('nuxt-galaxy/Drizzle') {
    static readonly layer = Layer.succeed(MockDrizzle, service)
  }
  return MockDrizzle
}

/** See {@link mockDrizzleTag}. */
export function mockServerSupabaseClientTag<T>(service: T) {
  class MockServerSupabaseClient extends Context.Service<MockServerSupabaseClient, any>()('nuxt-galaxy/ServerSupabaseClient') {
    static readonly layer = Layer.succeed(MockServerSupabaseClient, service)
  }
  return MockServerSupabaseClient
}

/** See {@link mockDrizzleTag}. */
export function mockServerSupabaseClaimsTag<T>(service: T) {
  class MockServerSupabaseClaims extends Context.Service<MockServerSupabaseClaims, any>()('nuxt-galaxy/ServerSupabaseClaims') {
    static readonly layer = Layer.succeed(MockServerSupabaseClaims, service)
  }
  return MockServerSupabaseClaims
}
