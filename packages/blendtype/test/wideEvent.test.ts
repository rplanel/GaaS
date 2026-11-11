import type { GalaxyFetch } from '../src/galaxy'
import { Effect } from 'effect'
import { createRequestLogger, initLogger } from 'evlog'
import { EvlogLogger } from 'evlog/effect'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { getVersionEffect, makeGalaxyLayer } from '../src/galaxy'
import { mockGalaxyVersion } from './fixtures'

/**
 * The Galaxy totals blendtype writes onto the wide event (ADR 0010): every
 * call through `galaxyCall` adds one entry to `galaxy.calls`, a retry `withRetry`
 * grants adds to it, a TUS upload writes `galaxy.upload`, and a run with no
 * `EvlogLogger` in context — standalone blendtype — writes nothing.
 *
 * The tests run the real `GalaxyFetch` layer over a stubbed `globalThis.fetch`,
 * so the statuses are the ones ofetch's own `onResponse` hook reports, and the
 * totals are read off a real evlog request logger's emitted event, the way
 * nuxt-galaxy's bridge tests observe one.
 */

initLogger({ env: { service: 'wide-event-test' }, pretty: false, drain: () => {} })

/** The wide event `logger` holds after the run, or `null` when sampling dropped it. */
function emittedEvent(logger: ReturnType<typeof createRequestLogger>): Record<string, unknown> | null {
  return logger.emit() as Record<string, unknown> | null
}

/** The shape `galaxy.calls` carries, as far as the assertions read it. */
interface CallsShape {
  count?: number
  retries?: number
  timeouts?: number
  totalMs?: number
  slowestMs?: number
  statuses?: Record<string, number>
}

/** The `galaxy.calls` an emitted event carries. */
function callsOf(event: Record<string, unknown> | null): CallsShape {
  const galaxy = event?.galaxy as { calls?: CallsShape } | undefined
  return galaxy?.calls ?? {}
}

/** A `Response` answering `status`, whose body is the Galaxy version. */
function answer(status: number): Response {
  return new Response(JSON.stringify(mockGalaxyVersion), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

/**
 * Stubs `globalThis.fetch` to answer the given statuses in order, holding the
 * last one once the queue runs out. One ofetch attempt that Galaxy refuses
 * makes two requests: ofetch retries a refused GET once, on its own, before
 * the call's `withRetry` sees the failure.
 */
function stubFetch(statuses: number[]): void {
  const queue = [...statuses]
  vi.stubGlobal('fetch', vi.fn(async () => answer(queue.length > 1 ? (queue.shift() as number) : (queue[0] ?? 200))))
}

/** Runs `effect` with the real Galaxy layer, writing onto `logger`'s wide event. */
function runTracked<A, E>(effect: Effect.Effect<A, E, GalaxyFetch>, logger: ReturnType<typeof createRequestLogger>, callTimeoutMs?: number) {
  return Effect.runPromise(effect.pipe(
    Effect.provideService(EvlogLogger, logger),
    Effect.provide(makeGalaxyLayer({ apiKey: 'test-key', url: 'https://galaxy.example.com', callTimeoutMs })),
  ))
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('galaxy.calls', () => {
  it('totals a call that answered 503 then 200: one retry, both statuses, timings', async () => {
    stubFetch([503, 503, 200])
    const logger = createRequestLogger()

    const version = await runTracked(getVersionEffect, logger)

    expect(version).toEqual(mockGalaxyVersion)
    const calls = callsOf(emittedEvent(logger))
    expect(calls).toEqual({
      count: 2,
      retries: 1,
      timeouts: 0,
      totalMs: expect.any(Number),
      slowestMs: expect.any(Number),
      statuses: { 503: 1, 200: 1 },
    })
    expect(calls.totalMs).toBeGreaterThanOrEqual(calls.slowestMs ?? 0)
    expect(calls.slowestMs).toBeGreaterThanOrEqual(0)
  })

  it('totals three parallel calls exactly', async () => {
    stubFetch([200])
    const logger = createRequestLogger()

    const versions = await runTracked(
      Effect.all([getVersionEffect, getVersionEffect, getVersionEffect], { concurrency: 3 }),
      logger,
    )

    expect(versions).toHaveLength(3)
    expect(callsOf(emittedEvent(logger))).toEqual({
      count: 3,
      retries: 0,
      timeouts: 0,
      totalMs: expect.any(Number),
      slowestMs: expect.any(Number),
      statuses: { 200: 3 },
    })
  })

  it('counts a timed-out call once, with no status', async () => {
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(() => {})))
    const logger = createRequestLogger()

    await expect(runTracked(getVersionEffect, logger, 50))
      .rejects
      .toThrow(/did not answer within 50 ms/)

    expect(callsOf(emittedEvent(logger))).toEqual({
      count: 1,
      retries: 0,
      timeouts: 1,
      totalMs: expect.any(Number),
      slowestMs: expect.any(Number),
      statuses: {},
    })
  })

  it('counts the retries the schedule grants, and no more', async () => {
    stubFetch([503])
    const logger = createRequestLogger()

    await expect(runTracked(getVersionEffect, logger)).rejects.toThrow()

    // Three retries, the default policy's cap: the predicate that counts them
    // runs only when the schedule still continues, so the final failure adds
    // no fourth.
    expect(callsOf(emittedEvent(logger))).toEqual({
      count: 4,
      retries: 3,
      timeouts: 0,
      totalMs: expect.any(Number),
      slowestMs: expect.any(Number),
      statuses: { 503: 4 },
    })
  })

  it('keeps the galaxy keys another code set on the event', async () => {
    stubFetch([200])
    const logger = createRequestLogger()
    // What a server route's guard writes on the request's event before the
    // effect runs (`galaxyGuard`'s `galaxy.access`): evlog's `set()` merges
    // `galaxy` key by key, so the totals must not replace it.
    logger.set({ galaxy: { access: 'public' } })

    await runTracked(getVersionEffect, logger)

    const event = emittedEvent(logger)
    expect(event?.galaxy).toMatchObject({ access: 'public' })
    expect(callsOf(event)).toEqual({
      count: 1,
      retries: 0,
      timeouts: 0,
      totalMs: expect.any(Number),
      slowestMs: expect.any(Number),
      statuses: { 200: 1 },
    })
  })

  it('writes nothing and runs as before with no EvlogLogger in context', async () => {
    // Standalone blendtype: no unit of work provides `EvlogLogger`, and the
    // recording must not fail the run for it — `Effect.service` would die
    // with a missing-service defect, which this run would catch.
    stubFetch([200])
    const logger = createRequestLogger()

    const version = await Effect.runPromise(getVersionEffect.pipe(
      Effect.provide(makeGalaxyLayer({ apiKey: 'test-key', url: 'https://galaxy.example.com' })),
    ))

    expect(version).toEqual(mockGalaxyVersion)
    const event = emittedEvent(logger)
    expect(event).not.toBeNull()
    expect(event).not.toHaveProperty('galaxy')
  })
})
