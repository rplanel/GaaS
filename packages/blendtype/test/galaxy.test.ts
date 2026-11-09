import type { AddressInfo } from 'node:net'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { Effect, Exit, Layer, pipe } from 'effect'
import { describe, expect, it } from 'vitest'
import { BlendTypeConfig } from '../src/config'
import { GalaxyApiError } from '../src/errors'
import { GalaxyFetch, GalaxyServiceUnavailable, getVersion, getVersionEffect, isRetryableError, makeGalaxyLayer } from '../src/galaxy'
import {
  createFailureLayer,
  createServiceUnavailableLayer,
  createSuccessLayer,
  ERROR_MESSAGES,
  expectFailure,
  mockGalaxyVersion,
} from './fixtures'

/**
 * A local Galaxy that answers `/api/version` with its own name, and records
 * the API key each request carried.
 */
async function namedGalaxy(name: string) {
  const keys: Array<string | undefined> = []
  const server = createServer((request, response) => {
    keys.push(request.headers['x-api-key'] as string | undefined)
    response.setHeader('content-type', 'application/json')
    response.end(JSON.stringify({ version_major: name, version_minor: '0' }))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address() as AddressInfo
  return { url: `http://127.0.0.1:${port}`, keys, close: () => server.close() }
}

describe('makeGalaxyLayer', () => {
  it('reaches its own Galaxy when provided inside another Galaxy\'s layer', async () => {
    // Effect v4 reuses a layer an enclosing provide already built (#249,
    // review R5): a GalaxyFetch built for the outer Galaxy must not answer
    // for the inner one, whose calls would go to the outer URL with the
    // outer API key.
    const a = await namedGalaxy('A')
    const b = await namedGalaxy('B')
    try {
      const [outer, inner] = await Effect.runPromise(Effect.gen(function* () {
        const outer = yield* getVersionEffect
        const inner = yield* getVersionEffect.pipe(Effect.provide(makeGalaxyLayer({ url: b.url, apiKey: 'key-B' })))
        return [outer.version_major, inner.version_major]
      }).pipe(Effect.provide(makeGalaxyLayer({ url: a.url, apiKey: 'key-A' }))))

      expect([outer, inner]).toEqual(['A', 'B'])
      expect(a.keys).toEqual(['key-A'])
      expect(b.keys).toEqual(['key-B'])
    }
    finally {
      a.close()
      b.close()
    }
  })

  it('should create a layer that provides GalaxyFetch', () =>
    pipe(
      Effect.gen(function* () {
        // Verify we can access GalaxyFetch from the layer
        const fetchApi = yield* GalaxyFetch
        expect(fetchApi).toBeDefined()
        expect(typeof fetchApi).toBe('function')
      }),
      Effect.provide(makeGalaxyLayer({ apiKey: 'test-key', url: 'https://galaxy.test' })),
      Effect.runPromise,
    ))

  it('should create a layer that also provides BlendTypeConfig', () =>
    pipe(
      Effect.gen(function* () {
        // Verify we can access BlendTypeConfig from the layer
        // This is needed by uploadFileToHistoryFromBufferEffect which reads config directly
        const config = yield* BlendTypeConfig
        expect(config.apiKey).toBe('test-key')
        expect(config.url).toBe('https://galaxy.test')
      }),
      Effect.provide(makeGalaxyLayer({ apiKey: 'test-key', url: 'https://galaxy.test' })),
      Effect.runPromise,
    ))

  it('should create independent layers from different configs', () =>
    pipe(
      Effect.gen(function* () {
        const config = yield* BlendTypeConfig
        expect(config.url).toBe('https://other-galaxy.test')
        expect(config.apiKey).toBe('other-key')
      }),
      Effect.provide(makeGalaxyLayer({ apiKey: 'other-key', url: 'https://other-galaxy.test' })),
      Effect.runPromise,
    ))
})

describe('getVersionEffect', () => {
  it('should successfully retrieve the Galaxy version', () =>
    pipe(
      Effect.gen(function* () {
        const version = yield* getVersionEffect

        expect(version).toEqual(mockGalaxyVersion)
        expect(version.version_major).toBe('23')
        expect(version.version_minor).toBe('1')
      }),
      Effect.provide(createSuccessLayer(mockGalaxyVersion)),
      Effect.runPromise,
    ))

  it('should fail with GalaxyApiError on network failure', () =>
    pipe(
      Effect.gen(function* () {
        const exit = yield* Effect.exit(getVersionEffect)

        expectFailure(exit, (error) => {
          expect(error).toBeDefined()
          expect((error as { message: string }).message).toContain('version')
        })
      }),
      Effect.provide(
        createFailureLayer(new Error(ERROR_MESSAGES.NETWORK_REFUSED)),
      ),
      Effect.runPromise,
    ))
})

describe('getVersion (Promise wrapper)', () => {
  it('should resolve with version data when given a success layer', async () => {
    const result = await getVersion(createSuccessLayer(mockGalaxyVersion))
    expect(result).toEqual(mockGalaxyVersion)
    expect(result.version_major).toBe('23')
  })

  it('should reject with the tagged error itself when given a failure layer', async () => {
    // The Promise wrappers' contract since the v4 bump (#249): a caller
    // receives the operation's own tagged error, not a wrapper around it.
    await expect(
      getVersion(createFailureLayer(new Error(ERROR_MESSAGES.NETWORK_REFUSED))),
    ).rejects.toBeInstanceOf(GalaxyApiError)
  })

  it('should map Service Unavailable to GalaxyServiceUnavailable', async () => {
    try {
      await getVersion(createServiceUnavailableLayer())
      expect.unreachable('Should have thrown')
    }
    catch (error) {
      expect(error).toBeInstanceOf(GalaxyServiceUnavailable)
    }
  })
})

describe('isRetryableError', () => {
  it('should return true for 503 errors', () => {
    expect(isRetryableError({ statusCode: 503 })).toBe(true)
  })

  it('should return true for 429 errors', () => {
    expect(isRetryableError({ statusCode: 429 })).toBe(true)
  })

  it('should return false for 404 errors', () => {
    expect(isRetryableError({ statusCode: 404 })).toBe(false)
  })

  it('should return false for 500 errors', () => {
    expect(isRetryableError({ statusCode: 500 })).toBe(false)
  })

  it('should return false for non-object errors', () => {
    expect(isRetryableError('string error')).toBe(false)
  })
})

describe('withRetry', () => {
  it('should succeed after transient 503 failures', () =>
    pipe(
      Effect.gen(function* () {
        let attempts = 0
        const layer = Layer.succeed(
          GalaxyFetch,
          (async () => {
            attempts++
            if (attempts < 3) {
              throw Object.assign(new Error('Service Unavailable'), { statusCode: 503 })
            }
            return mockGalaxyVersion
          }) as unknown as typeof GalaxyFetch.Service,
        )

        const result = yield* getVersionEffect.pipe(Effect.provide(layer))

        expect(result.version_major).toBe('23')
        expect(attempts).toBe(3)
      }),
      Effect.runPromise,
    ))

  it('should not retry on 404 errors', () =>
    pipe(
      Effect.gen(function* () {
        let attempts = 0
        const layer = Layer.succeed(
          GalaxyFetch,
          (async () => {
            attempts++
            throw Object.assign(new Error('Not Found'), { statusCode: 404 })
          }) as unknown as typeof GalaxyFetch.Service,
        )

        const exit = yield* Effect.exit(getVersionEffect.pipe(Effect.provide(layer)))

        expect(Exit.isFailure(exit)).toBe(true)
        expect(attempts).toBe(1)
      }),
      Effect.runPromise,
    ))

  it('should fail after max retries exceeded', () =>
    pipe(
      Effect.gen(function* () {
        let attempts = 0
        const layer = Layer.succeed(
          GalaxyFetch,
          (async () => {
            attempts++
            throw Object.assign(new Error('Service Unavailable'), { statusCode: 503 })
          }) as unknown as typeof GalaxyFetch.Service,
        )

        const exit = yield* Effect.exit(getVersionEffect.pipe(Effect.provide(layer)))

        expect(Exit.isFailure(exit)).toBe(true)
        expect(attempts).toBe(4) // initial + 3 retries
      }),
      Effect.runPromise,
    ))
})
