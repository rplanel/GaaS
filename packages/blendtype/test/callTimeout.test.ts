import type { Context } from 'effect'
import type { GalaxyFetch } from '../src/galaxy'
import { Cause, Effect, Layer } from 'effect'
import { describe, expect, it, vi } from 'vitest'
import { makeConfigLayer } from '../src/config'
import { GalaxyApiError } from '../src/errors'
import { GalaxyFetch as GalaxyFetchTag, getVersionEffect } from '../src/galaxy'
import { createRequestHoldingLayer, mockGalaxyVersion } from './fixtures'

/**
 * The per-call time limit `callTimeoutMs` puts on a Galaxy call (#238),
 * applied in the one wrapper every call goes through. It is unset by
 * default, so every test that wants one provides it through the config
 * layer — the way the sync does, and the way a request handler does not.
 */

const callTimeoutMs = 50

type GalaxyFetchService = Context.Tag.Service<typeof GalaxyFetchTag>

/** A GalaxyFetch stand-in that answers every request after `delayMs`. */
function slowLayer(delayMs: number): Layer.Layer<GalaxyFetch> {
  return Layer.succeed(
    GalaxyFetchTag,
    (async () => {
      await new Promise(resolve => setTimeout(resolve, delayMs))
      return mockGalaxyVersion
    }) as unknown as GalaxyFetchService,
  )
}

describe('a call with callTimeoutMs', () => {
  it('fails with the operation\'s own error once the limit passes, and its request is aborted', async () => {
    const standin = createRequestHoldingLayer()
    const started = Date.now()

    const exit = await Effect.runPromiseExit(
      getVersionEffect.pipe(
        Effect.provide(standin),
        Effect.provide(makeConfigLayer({ apiKey: 'test-key', url: 'https://galaxy.test', callTimeoutMs })),
      ),
    )

    // The domain error the operation always fails with — no operation's
    // error type changes — with the timeout as its cause.
    expect(exit._tag).toBe('Failure')
    const error = Cause.squash((exit as Exclude<typeof exit, { _tag: 'Success' }>).cause)
    expect(error).toBeInstanceOf(GalaxyApiError)
    expect((error as GalaxyApiError).message).toContain('Galaxy did not answer within')
    expect(Cause.isTimeoutException((error as GalaxyApiError).cause)).toBe(true)
    // The limit was the config's.
    expect(Date.now() - started).toBeGreaterThanOrEqual(callTimeoutMs)
    // Effect's interruption aborted the held HTTP request instead of
    // letting it run on.
    const [request] = standin.requests
    expect(request?.signal?.aborted).toBe(true)
  })

  it('is not retried by withRetry, which stays at 429/503', async () => {
    const standin = createRequestHoldingLayer()

    await Effect.runPromiseExit(
      getVersionEffect.pipe(
        Effect.provide(standin),
        Effect.provide(makeConfigLayer({ apiKey: 'test-key', url: 'https://galaxy.test', callTimeoutMs })),
      ),
    )

    // A timed-out read fails as its own domain error, which carries no HTTP
    // status, so `isRetryableError` leaves it alone.
    expect(standin.requests).toHaveLength(1)
  })

  it('answers in time and succeeds', async () => {
    const fetchMock = vi.fn(async (_url: string, _options?: { signal?: AbortSignal }) => {
      await new Promise(resolve => setTimeout(resolve, 10))
      return mockGalaxyVersion
    })
    const layer = Layer.succeed(GalaxyFetchTag, fetchMock as unknown as GalaxyFetchService)

    const result = await Effect.runPromise(
      getVersionEffect.pipe(
        Effect.provide(layer),
        Effect.provide(makeConfigLayer({ apiKey: 'test-key', url: 'https://galaxy.test', callTimeoutMs })),
      ),
    )

    expect(result).toEqual(mockGalaxyVersion)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})

describe('a call without callTimeoutMs', () => {
  it('has no limit: a call slower than the tests\' 50 ms runs to its answer', async () => {
    const result = await Effect.runPromise(
      getVersionEffect.pipe(
        Effect.provide(slowLayer(80)),
        Effect.provide(makeConfigLayer({ apiKey: 'test-key', url: 'https://galaxy.test' })),
      ),
    )

    expect(result).toEqual(mockGalaxyVersion)
  })
})

describe('a callTimeoutMs that is not a positive finite number', () => {
  // ofetch, the client blendtype builds on, reads `timeout: 0` as no limit,
  // and a `Number(process.env…)` of an unset variable comes back NaN (R7 of
  // the !255 first review): each such value must read as no limit, not fail
  // every call at once.
  it.each([0, -1, Number.NaN])('reads %s as no limit, so a slow call still runs to its answer', async (callTimeoutMs) => {
    const result = await Effect.runPromise(
      getVersionEffect.pipe(
        Effect.provide(slowLayer(80)),
        Effect.provide(makeConfigLayer({ apiKey: 'test-key', url: 'https://galaxy.test', callTimeoutMs })),
      ),
    )

    expect(result).toEqual(mockGalaxyVersion)
  })
})
