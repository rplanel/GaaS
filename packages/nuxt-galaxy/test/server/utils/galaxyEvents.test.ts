import type { GalaxyEventStreamItem } from 'blendtype'
import type { Duration } from 'effect'
import { GalaxyEventStreamError, GalaxyFetch } from 'blendtype'
import { Effect, Fiber, Logger, References, Stream } from 'effect'
import { TestClock } from 'effect/testing'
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

/** A drop, as blendtype reports a connection that broke mid-stream. */
function dropped(message = 'Error reading event stream: terminated') {
  return Stream.fail(new GalaxyEventStreamError({ message, statusCode: undefined, cause: undefined }))
}

/**
 * The connections Galaxy gives, one per attempt, in order: each subscription
 * to the stream it returns is the next attempt's. Past the list, a
 * connection that registers and then stays open.
 */
function connections(...attempts: Array<Stream.Stream<GalaxyEventStreamItem, GalaxyEventStreamError>>) {
  let opened = 0
  const events = Stream.suspend(() => {
    const attempt = attempts[opened] ?? Stream.make(ready).pipe(Stream.concat(Stream.never))
    opened++
    return attempt
  })
  return { events, opened: () => opened }
}

/**
 * A connection Galaxy registers, keeps for `duration` (one keepalive at its
 * end), then drops.
 */
function heldFor(duration: Duration.Input) {
  return Stream.make(ready).pipe(
    Stream.concat(Stream.fromEffect(Effect.sleep(duration).pipe(Effect.as(keepalive)))),
    Stream.concat(dropped()),
  )
}

/** Lets the forked follower run up to its next wait on the test clock. */
const settle = Effect.gen(function* () {
  for (let i = 0; i < 50; i++) {
    yield* Effect.yieldNow
  }
})

/**
 * Runs `test` on Effect's test clock, with every line logged collected: the
 * follower is forked in it, the clock moved by hand, and the follower
 * interrupted at the end.
 */
async function onTestClock(test: Effect.Effect<void, never, TestClock.TestClock>) {
  const { lines, run } = runLogged(test.pipe(Effect.provide(TestClock.layer())))
  await Effect.runPromise(run)
  return lines
}

/**
 * Follows the events of one connection that stays open after `items`, on
 * the test clock, until nothing is left to do, then closes it: the cases of
 * #309, which read what one connection's events do.
 */
async function followOne(
  items: ReadonlyArray<GalaxyEventStreamItem>,
  options: {
    requestSync: (historyIds: ReadonlyArray<string>) => Effect.Effect<number, unknown>
    wake?: () => void
    state?: GalaxyEventsState
    offered?: Effect.Effect<boolean, unknown>
  },
) {
  const state = options.state ?? new GalaxyEventsState()
  const galaxy = connections(Stream.fromIterable(items).pipe(Stream.concat(Stream.never)))
  const lines = await onTestClock(Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(followGalaxyEvents({
      offered: options.offered ?? Effect.succeed(true),
      events: galaxy.events,
      requestSync: options.requestSync,
      catchUp: Effect.succeed(0),
      wake: options.wake ?? vi.fn(),
      state,
    }))
    yield* settle
    yield* Fiber.interrupt(fiber)
  }))
  return { lines, state, opened: galaxy.opened }
}

describe('followGalaxyEvents', () => {
  it('opens no connection when Galaxy does not offer its events', async () => {
    const state = new GalaxyEventsState()
    const galaxy = connections()
    const { requestSync } = fakeRequestSync({})
    const { lines, run } = runLogged(followGalaxyEvents({
      offered: Effect.succeed(false),
      events: galaxy.events,
      requestSync,
      catchUp: Effect.succeed(0),
      wake: vi.fn(),
      state,
    }))

    await Effect.runPromise(run)

    expect(galaxy.opened()).toBe(0)
    expect(state.take()).toEqual({ galaxyEvents: 'off', galaxyEventRequests: 0 })
    expect(lines).toContainEqual(expect.objectContaining({
      level: 'Info',
      message: 'galaxy events off',
      annotations: expect.objectContaining({ reason: 'Galaxy does not offer them (enable_sse_updates is not set)' }),
    }))
  })

  it('logs the connection once Galaxy registered it, and says connected', async () => {
    const state = new GalaxyEventsState()
    const { requestSync } = fakeRequestSync({})
    const galaxy = connections(Stream.make(ready, keepalive).pipe(Stream.concat(Stream.never)))

    const lines = await onTestClock(Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(followGalaxyEvents({
        offered: Effect.succeed(true),
        events: galaxy.events,
        requestSync,
        catchUp: Effect.succeed(0),
        wake: vi.fn(),
        state,
      }))
      yield* settle
      expect(state.status).toBe('connected')
      yield* Fiber.interrupt(fiber)
    }))

    expect(lines).toContainEqual(expect.objectContaining({ level: 'Info', message: 'galaxy events connected' }))
  })

  it('sets a request for a known analysis whose last sync succeeded, and wakes the task', async () => {
    const { requestSync, requested } = fakeRequestSync({ h1: 'succeeded' })
    const wake = vi.fn()

    const { state } = await followOne([ready, historyUpdate('h1')], { requestSync, wake })

    expect(requested).toEqual([['h1']])
    expect(wake).toHaveBeenCalledTimes(1)
    expect(state.take().galaxyEventRequests).toBe(1)
  })

  it('wakes nothing for a failing analysis or a history GaaS does not know', async () => {
    const { requestSync, requested } = fakeRequestSync({ failing: 'failing' })
    const wake = vi.fn()

    const { state } = await followOne([ready, historyUpdate('failing'), historyUpdate('unknown')], { requestSync, wake })

    expect(requested).toEqual([['failing'], ['unknown']])
    expect(wake).not.toHaveBeenCalled()
    expect(state.take().galaxyEventRequests).toBe(0)
  })

  it('ignores every other event Galaxy sends, and the keepalives', async () => {
    const { requestSync } = fakeRequestSync({})
    const wake = vi.fn()

    await followOne([ready, keepalive, { _tag: 'OtherEvent', event: 'notification_update', data: '{}' }], { requestSync, wake })

    expect(requestSync).not.toHaveBeenCalled()
    expect(wake).not.toHaveBeenCalled()
  })

  it('keeps the connection when one request cannot be written, and logs it', async () => {
    let calls = 0
    const requestSync = vi.fn(() => Effect.suspend(() => {
      calls++
      return calls === 1 ? Effect.fail(new Error('database down')) : Effect.succeed(1)
    }))
    const wake = vi.fn()

    const { lines, state, opened } = await followOne([ready, historyUpdate('h1'), historyUpdate('h1')], { requestSync, wake })

    expect(opened()).toBe(1)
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
    const galaxy = connections(Stream.make(ready).pipe(Stream.concat(dropped())))
    const { requestSync } = fakeRequestSync({})

    const lines = await onTestClock(Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(followGalaxyEvents({
        offered: Effect.succeed(true),
        events: galaxy.events,
        requestSync,
        catchUp: Effect.succeed(0),
        wake: vi.fn(),
        state,
      }))
      yield* settle
      expect(state.take().galaxyEvents).toBe('down')
      yield* Fiber.interrupt(fiber)
    }))

    expect(lines).toContainEqual(expect.objectContaining({
      level: 'Warn',
      message: 'galaxy events disconnected',
      annotations: expect.objectContaining({ reason: 'Error reading event stream: terminated' }),
    }))
  })

  it('logs the disconnection, and says down, when Galaxy closes the stream', async () => {
    const state = new GalaxyEventsState()
    const galaxy = connections(Stream.make(ready))
    const { requestSync } = fakeRequestSync({})

    const lines = await onTestClock(Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(followGalaxyEvents({
        offered: Effect.succeed(true),
        events: galaxy.events,
        requestSync,
        catchUp: Effect.succeed(0),
        wake: vi.fn(),
        state,
      }))
      yield* settle
      expect(state.take().galaxyEvents).toBe('down')
      yield* Fiber.interrupt(fiber)
    }))

    expect(lines).toContainEqual(expect.objectContaining({
      level: 'Warn',
      message: 'galaxy events disconnected',
      annotations: expect.objectContaining({ reason: 'Galaxy closed the stream' }),
    }))
  })

  it('logs the disconnection when the server closes it, and says off', async () => {
    const { requestSync } = fakeRequestSync({})

    const { lines, state } = await followOne([ready], { requestSync })

    expect(state.take().galaxyEvents).toBe('off')
    expect(lines).toContainEqual(expect.objectContaining({
      level: 'Info',
      message: 'galaxy events disconnected',
      annotations: expect.objectContaining({ reason: 'the server is closing' }),
    }))
  })
})

describe('followGalaxyEvents reconnecting (#310)', () => {
  it('reconnects 1 s after a drop, and says down during the gap', async () => {
    const state = new GalaxyEventsState()
    const galaxy = connections(Stream.make(ready).pipe(Stream.concat(dropped())))
    const { requestSync } = fakeRequestSync({})

    await onTestClock(Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(followGalaxyEvents({
        offered: Effect.succeed(true),
        events: galaxy.events,
        requestSync,
        catchUp: Effect.succeed(0),
        wake: vi.fn(),
        state,
      }))
      yield* settle
      expect(galaxy.opened()).toBe(1)
      expect(state.status).toBe('down')

      yield* TestClock.adjust('999 millis')
      yield* settle
      expect(galaxy.opened()).toBe(1)

      yield* TestClock.adjust('1 millis')
      yield* settle
      expect(galaxy.opened()).toBe(2)
      expect(state.status).toBe('connected')
      yield* Fiber.interrupt(fiber)
    }))
  })

  it('backs off from 1 s to 60 s while Galaxy refuses, and starts again at 1 s once a connection held', async () => {
    const state = new GalaxyEventsState()
    const refused = dropped('Galaxy refused the event stream (HTTP 502)')
    // eight refusals, a connection that holds 30 s and drops, then two refusals
    const galaxy = connections(
      ...Array.from({ length: 8 }, () => refused),
      heldFor('30 seconds'),
      refused,
      refused,
    )
    const { requestSync } = fakeRequestSync({})

    const lines = await onTestClock(Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(followGalaxyEvents({
        offered: Effect.succeed(true),
        events: galaxy.events,
        requestSync,
        catchUp: Effect.succeed(0),
        wake: vi.fn(),
        state,
      }))
      yield* settle
      for (let attempt = 0; attempt < 10; attempt++) {
        yield* TestClock.adjust('60 seconds')
        yield* settle
      }
      yield* Fiber.interrupt(fiber)
    }))

    const waits = lines
      .filter(line => line.message === 'galaxy events disconnected' && line.level === 'Warn')
      .map(line => line.annotations.retryInMs)
    expect(waits.slice(0, 11)).toEqual([1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000, 1000, 2000, 4000])
  })

  it('keeps backing off while Galaxy registers each connection and drops it at once, catching up at that pace (R1)', async () => {
    const state = new GalaxyEventsState()
    const galaxy = connections(...Array.from({ length: 400 }, () => Stream.make(ready).pipe(Stream.concat(dropped()))))
    const { requestSync } = fakeRequestSync({})
    const catchUp = vi.fn(() => 1)
    const wake = vi.fn()

    const lines = await onTestClock(Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(followGalaxyEvents({
        offered: Effect.succeed(true),
        events: galaxy.events,
        requestSync,
        catchUp: Effect.sync(catchUp),
        wake,
        state,
      }))
      yield* settle
      for (let second = 0; second < 300; second++) {
        yield* TestClock.adjust('1 seconds')
        yield* settle
      }
      yield* Fiber.interrupt(fiber)
    }))

    const waits = lines
      .filter(line => line.message === 'galaxy events disconnected' && line.level === 'Warn')
      .map(line => line.annotations.retryInMs)
    expect(waits.slice(0, 9)).toEqual([1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000, 60000])
    // connects at 0, 1, 3, 7, 15, 31, 63, 123, 183 and 243 s in 5 minutes
    expect(galaxy.opened()).toBe(10)
    expect(catchUp).toHaveBeenCalledTimes(10)
    expect(wake).toHaveBeenCalledTimes(10)
  })

  it('starts the wait again at 1 s only after a connection held 30 s', async () => {
    const state = new GalaxyEventsState()
    const refused = dropped('Galaxy refused the event stream (HTTP 502)')
    // three refusals, a connection that holds 29 s, one that holds 30 s, a refusal
    const galaxy = connections(refused, refused, refused, heldFor('29 seconds'), heldFor('30 seconds'), refused)
    const { requestSync } = fakeRequestSync({})

    const lines = await onTestClock(Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(followGalaxyEvents({
        offered: Effect.succeed(true),
        events: galaxy.events,
        requestSync,
        catchUp: Effect.succeed(0),
        wake: vi.fn(),
        state,
      }))
      yield* settle
      // the last connects at 77 s, and stays open
      yield* TestClock.adjust('2 minutes')
      yield* settle
      yield* Fiber.interrupt(fiber)
    }))

    const waits = lines
      .filter(line => line.message === 'galaxy events disconnected' && line.level === 'Warn')
      .map(line => line.annotations.retryInMs)
    expect(waits).toEqual([1000, 2000, 4000, 8000, 1000, 2000])
  })

  it('replaces a connection that carries nothing for 90 s, keepalives keeping it alive', async () => {
    const state = new GalaxyEventsState()
    const galaxy = connections(
      Stream.make(ready).pipe(
        Stream.concat(Stream.fromEffect(Effect.sleep('80 seconds').pipe(Effect.as(keepalive)))),
        Stream.concat(Stream.never),
      ),
    )
    const { requestSync } = fakeRequestSync({})

    const lines = await onTestClock(Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(followGalaxyEvents({
        offered: Effect.succeed(true),
        events: galaxy.events,
        requestSync,
        catchUp: Effect.succeed(0),
        wake: vi.fn(),
        state,
      }))
      yield* settle
      // the keepalive at 80 s holds it past 90 s from the start
      yield* TestClock.adjust('80 seconds')
      yield* settle
      yield* TestClock.adjust('89 seconds')
      yield* settle
      expect(state.status).toBe('connected')
      expect(galaxy.opened()).toBe(1)

      // 90 s after the keepalive: dead, and replaced 1 s later
      yield* TestClock.adjust('1 seconds')
      yield* settle
      expect(state.status).toBe('down')
      yield* TestClock.adjust('1 seconds')
      yield* settle
      expect(galaxy.opened()).toBe(2)
      yield* Fiber.interrupt(fiber)
    }))

    expect(lines).toContainEqual(expect.objectContaining({
      level: 'Warn',
      message: 'galaxy events disconnected',
      annotations: expect.objectContaining({
        reason: 'the connection carried nothing, not even a keepalive, for 90 s',
      }),
    }))
  })

  it('stops trying, and says off, once Galaxy no longer offers its events at a reconnect', async () => {
    const state = new GalaxyEventsState()
    const galaxy = connections(Stream.make(ready).pipe(Stream.concat(dropped())))
    let reads = 0
    const offered = Effect.sync(() => ++reads === 1)
    const { requestSync } = fakeRequestSync({})

    const lines = await onTestClock(Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(followGalaxyEvents({
        offered,
        events: galaxy.events,
        requestSync,
        catchUp: Effect.succeed(0),
        wake: vi.fn(),
        state,
      }))
      yield* settle
      yield* TestClock.adjust('1 seconds')
      yield* settle
      yield* TestClock.adjust('10 minutes')
      yield* settle
      expect(yield* Fiber.join(fiber)).toBeUndefined()
    }))

    expect(reads).toBe(2)
    expect(galaxy.opened()).toBe(1)
    expect(state.take().galaxyEvents).toBe('off')
    expect(lines).toContainEqual(expect.objectContaining({
      level: 'Info',
      message: 'galaxy events off',
      annotations: expect.objectContaining({ reason: 'Galaxy does not offer them (enable_sse_updates is not set)' }),
    }))
  })

  it('tries again, and says down, while Galaxy\'s configuration cannot be read', async () => {
    const state = new GalaxyEventsState()
    const galaxy = connections()
    let reads = 0
    const offered = Effect.suspend(() => ++reads === 1
      ? Effect.fail(new Error('connect ECONNREFUSED'))
      : Effect.succeed(true))
    const { requestSync } = fakeRequestSync({})

    const lines = await onTestClock(Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(followGalaxyEvents({
        offered,
        events: galaxy.events,
        requestSync,
        catchUp: Effect.succeed(0),
        wake: vi.fn(),
        state,
      }))
      yield* settle
      expect(state.status).toBe('down')
      expect(galaxy.opened()).toBe(0)
      yield* TestClock.adjust('1 seconds')
      yield* settle
      expect(state.status).toBe('connected')
      yield* Fiber.interrupt(fiber)
    }))

    expect(lines).toContainEqual(expect.objectContaining({
      level: 'Warn',
      message: 'galaxy events disconnected',
      annotations: expect.objectContaining({
        reason: 'Galaxy\'s configuration could not be read: connect ECONNREFUSED',
        retryInMs: 1000,
      }),
    }))
  })

  it('counts the 30 s a connection must hold from Galaxy\'s Ready, not from the start of the attempt (R5 of !302)', async () => {
    const state = new GalaxyEventsState()
    const galaxy = connections()
    let reads = 0
    // two reads Galaxy never answers, each ending the attempt after 90 s
    const offered = Effect.suspend(() => ++reads <= 2 ? Effect.never : Effect.succeed(true))
    const { requestSync } = fakeRequestSync({})

    const lines = await onTestClock(Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(followGalaxyEvents({
        offered,
        events: galaxy.events,
        requestSync,
        catchUp: Effect.succeed(0),
        wake: vi.fn(),
        state,
      }))
      yield* settle
      yield* TestClock.adjust('90 seconds')
      yield* settle
      yield* TestClock.adjust('1 seconds')
      yield* settle
      yield* TestClock.adjust('90 seconds')
      yield* settle
      yield* Fiber.interrupt(fiber)
    }))

    const waits = lines
      .filter(line => line.message === 'galaxy events disconnected' && line.level === 'Warn')
      .map(line => line.annotations.retryInMs)
    expect(waits).toEqual([1000, 2000])
  })

  it('gives up on a configuration read Galaxy never answers after 90 s, and tries again', async () => {
    const state = new GalaxyEventsState()
    const galaxy = connections()
    let reads = 0
    const offered = Effect.suspend(() => ++reads === 1 ? Effect.never : Effect.succeed(true))
    const { requestSync } = fakeRequestSync({})

    const lines = await onTestClock(Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(followGalaxyEvents({
        offered,
        events: galaxy.events,
        requestSync,
        catchUp: Effect.succeed(0),
        wake: vi.fn(),
        state,
      }))
      yield* settle
      yield* TestClock.adjust('90 seconds')
      yield* settle
      expect(state.status).toBe('down')
      yield* TestClock.adjust('1 seconds')
      yield* settle
      expect(state.status).toBe('connected')
      yield* Fiber.interrupt(fiber)
    }))

    expect(lines).toContainEqual(expect.objectContaining({
      level: 'Warn',
      message: 'galaxy events disconnected',
      annotations: expect.objectContaining({
        reason: 'Galaxy\'s configuration could not be read: no answer in 90 s',
      }),
    }))
  })

  it('requests a sync of every unfinished analysis at each connect, counts the requests and wakes the task, and never between', async () => {
    const state = new GalaxyEventsState()
    const galaxy = connections(Stream.make(ready, keepalive, historyUpdate('unknown')).pipe(Stream.concat(dropped())))
    const { requestSync } = fakeRequestSync({})
    const catchUp = vi.fn(() => 3)
    const wake = vi.fn()

    await onTestClock(Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(followGalaxyEvents({
        offered: Effect.succeed(true),
        events: galaxy.events,
        requestSync,
        catchUp: Effect.sync(catchUp),
        wake,
        state,
      }))
      yield* settle
      expect(catchUp).toHaveBeenCalledTimes(1)
      expect(wake).toHaveBeenCalledTimes(1)
      expect(state.take()).toEqual({ galaxyEvents: 'down', galaxyEventRequests: 3 })

      yield* TestClock.adjust('1 seconds')
      yield* settle
      expect(catchUp).toHaveBeenCalledTimes(2)
      expect(wake).toHaveBeenCalledTimes(2)
      expect(state.take()).toEqual({ galaxyEvents: 'connected', galaxyEventRequests: 3 })
      yield* Fiber.interrupt(fiber)
    }))
  })

  it('wakes nothing when a connect found nothing to request, and keeps the connection when its requests fail', async () => {
    const state = new GalaxyEventsState()
    const galaxy = connections(
      Stream.make(ready).pipe(Stream.concat(dropped())),
      Stream.make(ready, historyUpdate('h1')).pipe(Stream.concat(Stream.never)),
    )
    const { requestSync } = fakeRequestSync({ h1: 'succeeded' })
    let catchUps = 0
    const catchUp = Effect.suspend(() => ++catchUps === 1 ? Effect.succeed(0) : Effect.fail(new Error('database down')))
    const wake = vi.fn()

    const lines = await onTestClock(Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(followGalaxyEvents({
        offered: Effect.succeed(true),
        events: galaxy.events,
        requestSync,
        catchUp,
        wake,
        state,
      }))
      yield* settle
      expect(wake).not.toHaveBeenCalled()

      yield* TestClock.adjust('1 seconds')
      yield* settle
      // the failed requests are logged, and the event after them still heard
      expect(state.status).toBe('connected')
      expect(wake).toHaveBeenCalledTimes(1)
      yield* Fiber.interrupt(fiber)
    }))

    expect(lines).toContainEqual(expect.objectContaining({
      level: 'Error',
      message: 'galaxy event sync request failed',
      annotations: { errorMessage: 'database down' },
    }))
  })

  it('says off, and stops, when the server closes during the wait to reconnect', async () => {
    const state = new GalaxyEventsState()
    const galaxy = connections(Stream.make(ready).pipe(Stream.concat(dropped())))
    const { requestSync } = fakeRequestSync({})

    const lines = await onTestClock(Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(followGalaxyEvents({
        offered: Effect.succeed(true),
        events: galaxy.events,
        requestSync,
        catchUp: Effect.succeed(0),
        wake: vi.fn(),
        state,
      }))
      yield* settle
      expect(state.status).toBe('down')
      yield* Fiber.interrupt(fiber)
      yield* TestClock.adjust('10 seconds')
      yield* settle
    }))

    expect(galaxy.opened()).toBe(1)
    expect(state.status).toBe('off')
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

  it('fails, rather than reading events as not offered, on an answer that is no configuration (R4 of !302)', async () => {
    // A front end's maintenance page served with status 200 while Galaxy
    // restarts: ofetch hands back the HTML as a string.
    const exit = await Effect.runPromise(Effect.exit(offeredBy(async () => '<html><body>Galaxy is down for maintenance</body></html>')))

    expect(exit._tag).toBe('Failure')
  })

  it('logs the reason Galaxy\'s configuration could not be read, not Effect\'s (R1)', async () => {
    const { requestSync } = fakeRequestSync({})

    const { lines, opened } = await followOne([ready], {
      requestSync,
      offered: offeredBy(async () => {
        throw new Error('connect ECONNREFUSED 127.0.0.1:9000')
      }),
    })

    expect(opened()).toBe(0)
    expect(lines).toContainEqual(expect.objectContaining({
      level: 'Warn',
      message: 'galaxy events disconnected',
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
