import { Effect, Layer } from 'effect'
import { createRequestLogger, initLogger } from 'evlog'
import { EvlogLogger } from 'evlog/effect'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { GalaxyApiError } from '../src/errors'
import { GalaxyFetch, getVersionEffect, makeGalaxyLayer } from '../src/galaxy'
import { galaxyCall } from '../src/galaxyCall'
import { deleteHistoryEffect } from '../src/histories'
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
 * nuxt-galaxy's bridge tests observe one. `statuses` counts the responses the
 * attempts received, ofetch's own internal retry's included, so their sum can
 * exceed `count`, which counts attempts.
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
      statuses: { 503: 2, 200: 1 },
    })
    expect(calls.totalMs).toBeGreaterThanOrEqual(calls.slowestMs ?? 0)
    expect(calls.slowestMs).toBeGreaterThanOrEqual(0)
  })

  it('counts the status ofetch retried away on its own, though the attempt succeeded', async () => {
    // One attempt: the GET's 503 is retried inside ofetch, which answers 200,
    // so `withRetry` grants no retry — and both responses reach the event, the
    // 503 the request was really sent for included.
    stubFetch([503, 200])
    const logger = createRequestLogger()

    const version = await runTracked(getVersionEffect, logger)

    expect(version).toEqual(mockGalaxyVersion)
    expect(callsOf(emittedEvent(logger))).toEqual({
      count: 1,
      retries: 0,
      timeouts: 0,
      totalMs: expect.any(Number),
      slowestMs: expect.any(Number),
      statuses: { 503: 1, 200: 1 },
    })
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

  it('keeps a timed-out attempt\'s received statuses', async () => {
    // The GET's 503 was counted by the hook before ofetch's own retry hung;
    // the attempt `callTimeoutMs` cut keeps what it received (M1) — the 503
    // did happen, whatever became of the retry.
    let calls = 0
    vi.stubGlobal('fetch', vi.fn(async () => {
      calls++
      return calls === 1 ? answer(503) : new Promise<Response>(() => {})
    }))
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
      statuses: { 503: 1 },
    })
  })

  it('adds a timed-out call to the totals the next call keeps', async () => {
    // The next call reads the totals back and writes them whole, so the
    // timeout's one must survive it (M2): a recording that started the totals
    // from zero would report no timeout at all.
    let calls = 0
    vi.stubGlobal('fetch', vi.fn(async () => {
      calls++
      return calls === 1 ? new Promise<Response>(() => {}) : answer(200)
    }))
    const logger = createRequestLogger()

    const version = await runTracked(
      Effect.andThen(Effect.ignore(getVersionEffect), getVersionEffect),
      logger,
      50,
    )

    expect(version).toEqual(mockGalaxyVersion)
    expect(callsOf(emittedEvent(logger))).toEqual({
      count: 2,
      retries: 0,
      timeouts: 1,
      totalMs: expect.any(Number),
      slowestMs: expect.any(Number),
      statuses: { 200: 1 },
    })
  })

  it('counts the retries the schedule grants, and no more', async () => {
    stubFetch([503])
    const logger = createRequestLogger()

    await expect(runTracked(getVersionEffect, logger)).rejects.toThrow()

    // Three retries, the default policy's cap: the predicate that counts them
    // runs only when the schedule still continues, so the final failure adds
    // no fourth. Each refused attempt received two responses, ofetch's own
    // internal retry making the second.
    expect(callsOf(emittedEvent(logger))).toEqual({
      count: 4,
      retries: 3,
      timeouts: 0,
      totalMs: expect.any(Number),
      slowestMs: expect.any(Number),
      statuses: { 503: 8 },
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

  it('records a failure\'s status when no response was counted for the attempt', async () => {
    // A fetch the status hook never wrapped — a host's hand-built layer, as a
    // test's mock is — answers with no response at all, so the failure's own
    // status is what reaches the event, recorded once.
    const refused = Layer.succeed(
      GalaxyFetch,
      (async () => {
        throw Object.assign(new Error('Galaxy refused'), { statusCode: 503 })
      }) as unknown as GalaxyFetch['Service'],
    )
    const logger = createRequestLogger()

    // A write: a read's `withRetry` would ask a refused 503 three times more,
    // and this pins the fallback at the one attempt.
    await expect(Effect.runPromise(deleteHistoryEffect('history-id').pipe(
      Effect.provideService(EvlogLogger, logger),
      Effect.provide(refused),
    ))).rejects.toThrow()

    expect(callsOf(emittedEvent(logger))).toEqual({
      count: 1,
      retries: 0,
      timeouts: 0,
      totalMs: expect.any(Number),
      slowestMs: expect.any(Number),
      statuses: { 503: 1 },
    })
  })

  it('runs a call site\'s own onResponse hook, then counts the status', async () => {
    // The hook the wrapper composes must keep the call site's own: it runs
    // first, and the status is counted after it (M5). galaxyCall is the one
    // wrapper every Galaxy call goes through (#246), so a call site that
    // adds an onResponse hook later keeps it.
    stubFetch([200])
    const seenStatuses: number[] = []
    const logger = createRequestLogger()

    await Effect.runPromise(Effect.gen(function* () {
      const fetchApi = yield* GalaxyFetch
      yield* galaxyCall(
        signal => fetchApi('/api/version', {
          signal,
          onResponse: (context) => { seenStatuses.push(context.response.status) },
        }),
        caughtError => new GalaxyApiError({ message: String(caughtError), cause: caughtError }),
      )
    }).pipe(
      Effect.provideService(EvlogLogger, logger),
      Effect.provide(makeGalaxyLayer({ apiKey: 'test-key', url: 'https://galaxy.example.com' })),
    ))

    expect(seenStatuses).toEqual([200])
    expect(callsOf(emittedEvent(logger)).statuses).toEqual({ 200: 1 })
  })

  it('runs a call site\'s onResponse hooks when they come as an array', async () => {
    // ofetch takes `onResponse` as one hook or as an array of them; the
    // wrapper composes over either, hooks first and the status counted after
    // (M11 caught the array branch skipped while statuses were counted).
    stubFetch([200])
    const seenStatuses: number[] = []
    const logger = createRequestLogger()

    await Effect.runPromise(Effect.gen(function* () {
      const fetchApi = yield* GalaxyFetch
      yield* galaxyCall(
        signal => fetchApi('/api/version', {
          signal,
          onResponse: [
            (context) => { seenStatuses.push(context.response.status) },
            (context) => { seenStatuses.push(context.response.status) },
          ],
        }),
        caughtError => new GalaxyApiError({ message: String(caughtError), cause: caughtError }),
      )
    }).pipe(
      Effect.provideService(EvlogLogger, logger),
      Effect.provide(makeGalaxyLayer({ apiKey: 'test-key', url: 'https://galaxy.example.com' })),
    ))

    expect(seenStatuses).toEqual([200, 200])
    expect(callsOf(emittedEvent(logger)).statuses).toEqual({ 200: 1 })
  })

  it('sums the attempts\' times and keeps the slowest one', async () => {
    // Two attempts of known length: 30 ms, then 60 ms of real sleep. Lower
    // bounds only — a slow machine can only make the numbers larger, and the
    // mutations this catches, the sum keeping the maximum and the maximum the
    // minimum, both shrink a number.
    const delays = [30, 60]
    vi.stubGlobal('fetch', vi.fn(async () => {
      await new Promise(resolve => setTimeout(resolve, delays.shift() ?? 10))
      return answer(200)
    }))
    const logger = createRequestLogger()

    await runTracked(Effect.andThen(getVersionEffect, getVersionEffect), logger)

    const calls = callsOf(emittedEvent(logger))
    expect(calls.totalMs).toBeGreaterThanOrEqual(85)
    expect(calls.slowestMs).toBeGreaterThanOrEqual(55)
    expect(calls.totalMs).toBeGreaterThanOrEqual(calls.slowestMs ?? 0)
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
