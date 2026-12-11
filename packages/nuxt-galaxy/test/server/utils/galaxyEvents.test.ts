import type { GalaxyEventStreamItem } from 'blendtype'
import { GalaxyEventStreamError, GalaxyFetch } from 'blendtype'
import { Effect, Fiber, Logger, References, Stream } from 'effect'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createSyncWaker, followGalaxyEvents, galaxyOffersEvents } from '../../../src/runtime/server/utils/galaxyEvents'
import { GalaxyEventsState } from '../../../src/runtime/server/utils/galaxyEventsState'

/** One line an effect logged, with its level and annotations. */
interface Line {
  level: string
  message: string
  annotations: Record<string, unknown>
}

/** Runs `effect` with every line it logs collected, debug included. */
function runLogged<A, E>(effect: Effect.Effect<A, E>) {
  const lines: Line[] = []
  const logger = Logger.make((options) => {
    const message = Array.isArray(options.message) ? options.message.join(' ') : String(options.message)
    lines.push({
      level: options.logLevel,
      message,
      annotations: { ...options.fiber.getRef(References.CurrentLogAnnotations) },
    })
  })
  const run = effect.pipe(
    Effect.provide(Logger.layer([logger])),
    Effect.provideService(References.MinimumLogLevel, 'Debug'),
  )
  return { lines, run }
}

const ready: GalaxyEventStreamItem = { _tag: 'Ready' }
const keepalive: GalaxyEventStreamItem = { _tag: 'Keepalive' }
function historyUpdate(...historyIds: string[]): GalaxyEventStreamItem {
  return { _tag: 'HistoryUpdate', historyIds }
}

/**
 * The history ids GaaS knows, with whether their analysis's last sync
 * succeeded: the request `requestSync` makes, in miniature, so a case reads
 * as the rule it pins. The real query is pinned against Postgres in
 * `test/server/db/galaxyEventSyncRequest.test.ts`.
 */
function fakeRequestSync(known: Record<string, 'succeeded' | 'failing'>) {
  const requested: string[][] = []
  const requestSync = vi.fn((historyIds: ReadonlyArray<string>) => Effect.sync(() => {
    requested.push([...historyIds])
    return historyIds.filter(id => known[id] === 'succeeded').length
  }))
  return { requestSync, requested }
}

describe('createSyncWaker', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  /** A stand-in for `scheduleTaskWake`: a plain timer, no run in flight. */
  function schedule(delayMs: number, wake: () => Promise<unknown> | void) {
    setTimeout(wake, delayMs)
    return true
  }

  it('wakes the task at once on the first event', () => {
    const wake = vi.fn()
    const wakeUp = createSyncWaker({ schedule, wake, now: Date.now })

    wakeUp()
    vi.advanceTimersByTime(0)

    expect(wake).toHaveBeenCalledTimes(1)
  })

  it('wakes the task at most once a second, however many events arrive', () => {
    const fired: number[] = []
    const wakeUp = createSyncWaker({ schedule, wake: () => {
      fired.push(Date.now())
    }, now: Date.now })
    const start = Date.now()

    // 50 events over 2.5 s, each doubled, as Galaxy 26.1 sometimes sends them
    for (let tick = 0; tick < 50; tick++) {
      wakeUp()
      wakeUp()
      vi.advanceTimersByTime(50)
    }
    vi.advanceTimersByTime(1000)

    // the first at once, then one a second for the events since the last
    expect(fired.map(at => at - start)).toEqual([0, 1000, 2000, 3000])
  })

  it('spaces the wake-ups a second apart', () => {
    const fired: number[] = []
    const wakeUp = createSyncWaker({ schedule, wake: () => {
      fired.push(Date.now())
    }, now: Date.now })
    const start = Date.now()

    wakeUp()
    vi.advanceTimersByTime(10)
    wakeUp()
    vi.advanceTimersByTime(2000)

    expect(fired.map(at => at - start)).toEqual([0, 1000])
  })

  it('schedules nothing more while the registry refuses, once the server is closing', () => {
    const refuse = vi.fn(() => false)
    const wake = vi.fn()
    const wakeUp = createSyncWaker({ schedule: refuse, wake, now: Date.now })

    wakeUp()
    wakeUp()
    vi.advanceTimersByTime(5000)

    expect(wake).not.toHaveBeenCalled()
    // refused each time, rather than waiting on a wake-up that never comes
    expect(refuse).toHaveBeenCalledTimes(2)
  })
})

describe('followGalaxyEvents', () => {
  it('opens no connection when Galaxy does not offer its events', async () => {
    const state = new GalaxyEventsState()
    const opened = vi.fn()
    const events = Stream.fromEffect(Effect.sync(opened)).pipe(Stream.flatMap(() => Stream.make(ready)))
    const { requestSync } = fakeRequestSync({})
    const wake = vi.fn()
    const { lines, run } = runLogged(followGalaxyEvents({
      offered: Effect.succeed(false),
      events,
      requestSync,
      wake,
      state,
    }))

    await Effect.runPromise(run)

    expect(opened).not.toHaveBeenCalled()
    expect(state.take()).toEqual({ galaxyEvents: 'off', galaxyEventRequests: 0 })
    expect(lines).toContainEqual(expect.objectContaining({
      level: 'Info',
      message: 'galaxy events off',
      annotations: expect.objectContaining({ reason: 'Galaxy does not offer them (enable_sse_updates is not set)' }),
    }))
  })

  it('opens no connection, and stays off, when Galaxy\'s configuration cannot be read', async () => {
    const state = new GalaxyEventsState()
    const opened = vi.fn()
    const events = Stream.fromEffect(Effect.sync(opened)).pipe(Stream.flatMap(() => Stream.make(ready)))
    const { requestSync } = fakeRequestSync({})
    const { lines, run } = runLogged(followGalaxyEvents({
      offered: Effect.fail(new Error('connect ECONNREFUSED')),
      events,
      requestSync,
      wake: vi.fn(),
      state,
    }))

    await Effect.runPromise(run)

    expect(opened).not.toHaveBeenCalled()
    expect(state.take().galaxyEvents).toBe('off')
    expect(lines).toContainEqual(expect.objectContaining({
      level: 'Warn',
      message: 'galaxy events off',
      annotations: expect.objectContaining({ reason: 'Galaxy\'s configuration could not be read: connect ECONNREFUSED' }),
    }))
  })

  it('logs the connection once Galaxy registered it, and says connected', async () => {
    const state = new GalaxyEventsState()
    const { requestSync } = fakeRequestSync({})
    const { lines, run } = runLogged(followGalaxyEvents({
      offered: Effect.succeed(true),
      events: Stream.make(ready, keepalive).pipe(Stream.concat(Stream.never)),
      requestSync,
      wake: vi.fn(),
      state,
    }))

    const fiber = Effect.runFork(run)
    await vi.waitFor(() => expect(state.status).toBe('connected'))
    await Effect.runPromise(Fiber.interrupt(fiber))

    expect(lines).toContainEqual(expect.objectContaining({ level: 'Info', message: 'galaxy events connected' }))
  })

  it('sets a request for a known analysis whose last sync succeeded, and wakes the task', async () => {
    const state = new GalaxyEventsState()
    const { requestSync, requested } = fakeRequestSync({ h1: 'succeeded' })
    const wake = vi.fn()
    const { run } = runLogged(followGalaxyEvents({
      offered: Effect.succeed(true),
      events: Stream.make(ready, historyUpdate('h1')),
      requestSync,
      wake,
      state,
    }))

    await Effect.runPromise(run)

    expect(requested).toEqual([['h1']])
    expect(wake).toHaveBeenCalledTimes(1)
    expect(state.take().galaxyEventRequests).toBe(1)
  })

  it('wakes nothing for a failing analysis or a history GaaS does not know', async () => {
    const state = new GalaxyEventsState()
    const { requestSync, requested } = fakeRequestSync({ failing: 'failing' })
    const wake = vi.fn()
    const { run } = runLogged(followGalaxyEvents({
      offered: Effect.succeed(true),
      events: Stream.make(ready, historyUpdate('failing'), historyUpdate('unknown')),
      requestSync,
      wake,
      state,
    }))

    await Effect.runPromise(run)

    expect(requested).toEqual([['failing'], ['unknown']])
    expect(wake).not.toHaveBeenCalled()
    expect(state.take().galaxyEventRequests).toBe(0)
  })

  it('ignores every other event Galaxy sends, and the keepalives', async () => {
    const state = new GalaxyEventsState()
    const { requestSync } = fakeRequestSync({})
    const wake = vi.fn()
    const { run } = runLogged(followGalaxyEvents({
      offered: Effect.succeed(true),
      events: Stream.make(ready, keepalive, { _tag: 'OtherEvent', event: 'notification_update', data: '{}' }),
      requestSync,
      wake,
      state,
    }))

    await Effect.runPromise(run)

    expect(requestSync).not.toHaveBeenCalled()
    expect(wake).not.toHaveBeenCalled()
  })

  it('keeps the connection when one request cannot be written, and logs it', async () => {
    const state = new GalaxyEventsState()
    let calls = 0
    const requestSync = vi.fn(() => Effect.suspend(() => {
      calls++
      return calls === 1 ? Effect.fail(new Error('database down')) : Effect.succeed(1)
    }))
    const wake = vi.fn()
    const { lines, run } = runLogged(followGalaxyEvents({
      offered: Effect.succeed(true),
      events: Stream.make(ready, historyUpdate('h1'), historyUpdate('h1')),
      requestSync,
      wake,
      state,
    }))

    await Effect.runPromise(run)

    expect(wake).toHaveBeenCalledTimes(1)
    expect(state.take().galaxyEventRequests).toBe(1)
    expect(lines).toContainEqual(expect.objectContaining({
      level: 'Error',
      message: 'galaxy event sync request failed',
      annotations: expect.objectContaining({ historyIds: ['h1'], errorMessage: 'database down' }),
    }))
  })

  it('logs the disconnection with the reason, and says down, when the connection drops', async () => {
    const state = new GalaxyEventsState()
    const { requestSync } = fakeRequestSync({})
    const { lines, run } = runLogged(followGalaxyEvents({
      offered: Effect.succeed(true),
      events: Stream.make(ready).pipe(Stream.concat(Stream.fail(new GalaxyEventStreamError({
        message: 'Error reading event stream: terminated',
        statusCode: undefined,
        cause: undefined,
      })))),
      requestSync,
      wake: vi.fn(),
      state,
    }))

    await Effect.runPromise(run)

    expect(state.take().galaxyEvents).toBe('down')
    expect(lines).toContainEqual(expect.objectContaining({
      level: 'Warn',
      message: 'galaxy events disconnected',
      annotations: expect.objectContaining({ reason: 'Error reading event stream: terminated' }),
    }))
  })

  it('logs the disconnection, and says down, when Galaxy closes the stream', async () => {
    const state = new GalaxyEventsState()
    const { requestSync } = fakeRequestSync({})
    const { lines, run } = runLogged(followGalaxyEvents({
      offered: Effect.succeed(true),
      events: Stream.make(ready),
      requestSync,
      wake: vi.fn(),
      state,
    }))

    await Effect.runPromise(run)

    expect(state.take().galaxyEvents).toBe('down')
    expect(lines).toContainEqual(expect.objectContaining({
      level: 'Warn',
      message: 'galaxy events disconnected',
      annotations: expect.objectContaining({ reason: 'Galaxy closed the stream' }),
    }))
  })

  it('logs the disconnection when the server closes it, and says off', async () => {
    const state = new GalaxyEventsState()
    const { requestSync } = fakeRequestSync({})
    const { lines, run } = runLogged(followGalaxyEvents({
      offered: Effect.succeed(true),
      events: Stream.make(ready).pipe(Stream.concat(Stream.never)),
      requestSync,
      wake: vi.fn(),
      state,
    }))

    const fiber = Effect.runFork(run)
    await vi.waitFor(() => expect(state.status).toBe('connected'))
    await Effect.runPromise(Fiber.interrupt(fiber))

    expect(state.take().galaxyEvents).toBe('off')
    expect(lines).toContainEqual(expect.objectContaining({
      level: 'Info',
      message: 'galaxy events disconnected',
      annotations: expect.objectContaining({ reason: 'the server is closing' }),
    }))
  })
})

describe('galaxyOffersEvents', () => {
  /** `galaxyOffersEvents` against a Galaxy whose configuration read answers `answer`. */
  function offeredBy(answer: () => Promise<unknown>) {
    return galaxyOffersEvents.pipe(Effect.provideService(GalaxyFetch, (async () => answer()) as never))
  }

  it('reads the events as offered only when the configuration says enable_sse_updates: true', async () => {
    expect(await Effect.runPromise(offeredBy(async () => ({ enable_sse_updates: true })))).toBe(true)
    expect(await Effect.runPromise(offeredBy(async () => ({ enable_sse_updates: false })))).toBe(false)
  })

  it('reads a configuration with no enable_sse_updates key, as a Galaxy before 26.1 answers, as not offered (R2)', async () => {
    expect(await Effect.runPromise(offeredBy(async () => ({ version_major: '24.1' })))).toBe(false)
  })

  it('logs the reason Galaxy\'s configuration could not be read, not Effect\'s (R1)', async () => {
    const state = new GalaxyEventsState()
    const { requestSync } = fakeRequestSync({})
    const { lines, run } = runLogged(followGalaxyEvents({
      offered: offeredBy(async () => {
        throw new Error('connect ECONNREFUSED 127.0.0.1:9000')
      }),
      events: Stream.make(ready),
      requestSync,
      wake: vi.fn(),
      state,
    }))

    await Effect.runPromise(run)

    expect(state.take().galaxyEvents).toBe('off')
    expect(lines).toContainEqual(expect.objectContaining({
      level: 'Warn',
      message: 'galaxy events off',
      annotations: expect.objectContaining({
        reason: 'Galaxy\'s configuration could not be read: connect ECONNREFUSED 127.0.0.1:9000',
      }),
    }))
  })
})

describe('galaxyEventsState', () => {
  it('says off, with no requests, before anything connects', () => {
    expect(new GalaxyEventsState().take()).toEqual({ galaxyEvents: 'off', galaxyEventRequests: 0 })
  })

  it('counts the requests events made since it was last taken', () => {
    const state = new GalaxyEventsState()
    state.status = 'connected'
    state.countRequests(2)
    state.countRequests(1)

    expect(state.take()).toEqual({ galaxyEvents: 'connected', galaxyEventRequests: 3 })
    expect(state.take()).toEqual({ galaxyEvents: 'connected', galaxyEventRequests: 0 })
  })
})
