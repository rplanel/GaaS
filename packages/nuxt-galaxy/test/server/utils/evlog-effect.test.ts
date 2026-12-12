import { deleteHistoryEffect, downloadDatasetStreamEffect, GalaxyFetch, makeConfigLayer } from 'blendtype'
import { Cause, Effect, Layer, Logger, References } from 'effect'
import { useLogger } from 'evlog'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { evlogEffectLogger, runGalaxyEffect, runTaskEffect } from '../../../src/runtime/server/utils/evlog-effect'
import { createMockRequestLogger } from '../setup'

const mockLog = vi.hoisted(() => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
}))

// The mock keeps evlog itself real: the event shapes these tests pin — flat
// annotations, entries that keep their own message — are evlog's doing, so a
// full mock would pin nothing. Only the seams the bridge reads are replaced:
// the global logger, and the request logger a handler would hand over.
const mockUseLogger = vi.hoisted(() => vi.fn())

vi.mock('evlog', async (importOriginal) => {
  const actual = await importOriginal<typeof import('evlog')>()
  return {
    ...actual,
    log: mockLog,
    useLogger: mockUseLogger,
  }
})

const realEvlog = await vi.importActual<typeof import('evlog')>('evlog')

// evlog's own pipeline prints every emitted event; a no-op drain keeps the
// test output clean while `emit()` still returns the event to inspect.
realEvlog.initLogger({ env: { service: 'evlog-effect-test' }, pretty: false, drain: () => {} })

/** A real evlog request logger, observable through what its `emit()` returns. */
function makeRequestLogger() {
  const logger = realEvlog.createRequestLogger()
  vi.mocked(useLogger).mockReturnValue(logger)
  return logger
}

/** The wide event `logger` holds after the run, for assertions. */
function eventOf(logger: ReturnType<typeof realEvlog.createRequestLogger>): Record<string, unknown> {
  const event = logger.emit()
  expect(event).not.toBeNull()
  return event as Record<string, unknown>
}

/**
 * Logs `effect`'s lines through the bridge alone, debug included, with no
 * request or task logger in scope: what the bridge writes to evlog's global
 * logger. v4 hands a logger the fiber, so a line is driven through Effect
 * rather than handed to the logger as a hand-built options object.
 */
function logGlobally(effect: Effect.Effect<void>): void {
  Effect.runSync(effect.pipe(Effect.provide(Layer.merge(
    Logger.layer([evlogEffectLogger]),
    Layer.succeed(References.MinimumLogLevel, 'Debug'),
  ))))
}

describe('evlogEffectLogger', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('falls back to global evlog.info when no request logger is set', () => {
    const requestLog = createMockRequestLogger()

    logGlobally(Effect.logInfo('hello', { x: 1 }))

    expect(mockLog.info).toHaveBeenCalledWith(expect.objectContaining({ message: 'hello {"x":1}' }))
    expect(requestLog.info).not.toHaveBeenCalled()
  })

  it('maps error level to global evlog.error', () => {
    logGlobally(Effect.logError('error message'))

    expect(mockLog.error).toHaveBeenCalledWith(expect.objectContaining({ message: 'error message' }))
    expect(mockLog.info).not.toHaveBeenCalled()
  })

  it('maps warn level to global evlog.warn', () => {
    logGlobally(Effect.logWarning('warn message'))

    expect(mockLog.warn).toHaveBeenCalledWith(expect.objectContaining({ message: 'warn message' }))
    expect(mockLog.info).not.toHaveBeenCalled()
  })

  it('maps debug level to global evlog.debug', () => {
    logGlobally(Effect.logDebug('debug message'))

    expect(mockLog.debug).toHaveBeenCalledWith(expect.objectContaining({ message: 'debug message' }))
    expect(mockLog.info).not.toHaveBeenCalled()
  })

  it('does not let a `message` annotation overwrite the line\'s message', () => {
    logGlobally(Effect.logInfo('the real message').pipe(Effect.annotateLogs({ message: 'hijacked' })))

    // `message` is written last into the object handed to evlog, so an
    // annotation under the same key cannot win.
    expect(mockLog.info).toHaveBeenCalledWith(expect.objectContaining({ message: 'the real message' }))
  })

  it('writes the fiber\'s annotations flat and spans to plain JSON objects', () => {
    logGlobally(Effect.logInfo('annotated message').pipe(
      Effect.annotateLogs({
        analysisId: '1',
        ownerId: '2',
        galaxyInvocationId: null,
        historyId: null,
        jobId: null,
        datasetId: null,
      }),
      Effect.withLogSpan('sync-analysis'),
    ))

    const context = mockLog.info.mock.calls[0]![0] as Record<string, unknown>
    expect(() => JSON.stringify(context)).not.toThrow()
    // Annotations are flat on the event (#250): a query reaches any of them
    // without unwrapping a wrapper object.
    expect(context.analysisId).toBe('1')
    expect(context.ownerId).toBe('2')
    expect(context).not.toHaveProperty('effectAnnotations')
    // The `{ label, startTime }` shape v3's spans had, from v4's
    // `[label, startTime]` pairs.
    expect(context.effectSpans).toEqual([{ label: 'sync-analysis', startTime: expect.any(Number) }])
  })

  it('writes a span\'s start, not the time of the line logged inside it', async () => {
    // Review R3: a bridge that wrote the line's own time would make every
    // span look zero-length. The span opens, 100 ms pass, then the line.
    const opened = Date.now()
    await Effect.runPromise(Effect.gen(function* () {
      yield* Effect.sleep('100 millis')
      yield* Effect.logInfo('line inside the span')
    }).pipe(
      Effect.withLogSpan('sync-analysis'),
      Effect.provide(Logger.layer([evlogEffectLogger])),
    ))

    const context = mockLog.info.mock.calls[0]![0] as Record<string, unknown>
    const [span] = context.effectSpans as Array<{ label: string, startTime: number }>
    expect(span!.label).toBe('sync-analysis')
    // Epoch milliseconds, taken when the span opened, well before the line.
    expect(span!.startTime).toBeGreaterThanOrEqual(opened)
    expect(span!.startTime).toBeLessThan(opened + 50)
  })
})

describe('runGalaxyEffect', () => {
  it('runs an effect and attaches the request logger', async () => {
    const requestLog = createMockRequestLogger()
    vi.mocked(useLogger).mockReturnValue(requestLog)

    const event = { path: '/api/test', method: 'GET' } as any
    const effect = Effect.succeed(42)

    const result = await runGalaxyEffect(event, effect)
    expect(result).toBe(42)
    expect(requestLog.set).toHaveBeenCalledWith({ handler: '/api/test', method: 'GET' })
  })

  it('forwards Effect.log calls to the request logger with correct levels', async () => {
    const requestLog = createMockRequestLogger()
    vi.mocked(useLogger).mockReturnValue(requestLog)

    const event = { path: '/api/test', method: 'GET' } as any
    const effect = Effect.gen(function* () {
      yield* Effect.log('info message')
      yield* Effect.logInfo('logInfo message')
      yield* Effect.logWarning('warning message')
      yield* Effect.logError('error message')
      return 42
    })

    const result = await runGalaxyEffect(event, effect)
    expect(result).toBe(42)
    expect(requestLog.info).toHaveBeenCalledWith('info message', expect.any(Object))
    expect(requestLog.info).toHaveBeenCalledWith('logInfo message', expect.any(Object))
    expect(requestLog.warn).toHaveBeenCalledWith('warning message', expect.any(Object))
    expect(requestLog.error).toHaveBeenCalledWith('error message', expect.any(Object))
  })

  it('routes Effect.logDebug to the request logger\'s own debug method', async () => {
    const requestLog = createMockRequestLogger()
    vi.mocked(useLogger).mockReturnValue(requestLog)

    const event = { path: '/api/test', method: 'GET' } as any
    const effect = Effect.logDebug('debug message')

    await runGalaxyEffect(event, effect)
    expect(requestLog.debug).toHaveBeenCalledWith('debug message', expect.any(Object))
    // evlog's request logger has debug (since 2.31.0), so nothing detours through the
    // global logger any more.
    expect(mockLog.debug).not.toHaveBeenCalled()
  })
})

// #250's acceptance criteria, on the event evlog itself builds: annotations
// flat, replace and skip semantics from evlog's own merge, and error entries
// that keep what they were written with. A mock could not pin any of this.
describe('the wide event through a real evlog logger', () => {
  it('carries an info entry, its annotations flat on the event', async () => {
    const requestLog = makeRequestLogger()

    await runGalaxyEffect(
      { path: '/api/test', method: 'GET' } as any,
      Effect.logInfo('syncing').pipe(Effect.annotateLogs({ galaxyHistoryId: 'h-1' })),
    )

    const wide = eventOf(requestLog)
    expect(wide.galaxyHistoryId).toBe('h-1')
    expect(wide).not.toHaveProperty('effectAnnotations')
    expect(wide.requestLogs).toEqual([
      { level: 'info', message: 'syncing', timestamp: expect.any(String) },
    ])
  })

  it('carries a debug entry the same way, through the request logger', async () => {
    const requestLog = makeRequestLogger()

    await runGalaxyEffect(
      { path: '/api/test', method: 'GET' } as any,
      Effect.logDebug('looking up').pipe(Effect.annotateLogs({ jobId: 'j-1' })),
    )

    const wide = eventOf(requestLog)
    expect(wide.jobId).toBe('j-1')
    expect(wide.requestLogs).toEqual([
      { level: 'debug', message: 'looking up', timestamp: expect.any(String) },
    ])
  })

  it('lets a later annotation under the same key replace the earlier one', async () => {
    const requestLog = makeRequestLogger()

    await runGalaxyEffect({ path: '/api/test', method: 'GET' } as any, Effect.gen(function* () {
      yield* Effect.logInfo('one').pipe(Effect.annotateLogs({ step: 'lock' }))
      yield* Effect.logInfo('two').pipe(Effect.annotateLogs({ step: 'upload' }))
    }))

    const wide = eventOf(requestLog)
    // evlog's merge replaces a scalar: the event reads the latest value, and
    // both lines stay in `requestLogs`.
    expect(wide.step).toBe('upload')
    expect(wide.requestLogs).toHaveLength(2)
  })

  it('skips an annotation whose value is null', async () => {
    const requestLog = makeRequestLogger()

    await runGalaxyEffect(
      { path: '/api/test', method: 'GET' } as any,
      Effect.logInfo('with a null annotation').pipe(Effect.annotateLogs({ jobId: null, kept: 'yes' })),
    )

    const wide = eventOf(requestLog)
    expect(wide).not.toHaveProperty('jobId')
    expect(wide.kept).toBe('yes')
  })

  it('keeps each of two error entries its message and its own effectCause', async () => {
    const requestLog = makeRequestLogger()

    await runGalaxyEffect({ path: '/api/test', method: 'GET' } as any, Effect.gen(function* () {
      yield* Effect.logError('first failed', Cause.fail(new Error('boom-one'))).pipe(Effect.annotateLogs({ step: 'lock' }))
      yield* Effect.logError('second failed', Cause.fail(new Error('boom-two'))).pipe(Effect.annotateLogs({ step: 'upload' }))
    }))

    const wide = eventOf(requestLog)
    const entries = wide.requestLogs as Array<Record<string, unknown>>
    expect(entries).toHaveLength(2)
    expect(entries[0]).toMatchObject({
      level: 'error',
      message: 'first failed',
      step: 'lock',
      // The bridge stamps the entry itself; an empty or malformed timestamp
      // would leave it unordered among the event's other entries.
      timestamp: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
    })
    expect(entries[0]!.effectCause).toContain('boom-one')
    expect(entries[1]).toMatchObject({
      level: 'error',
      message: 'second failed',
      step: 'upload',
      timestamp: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
    })
    expect(entries[1]!.effectCause).toContain('boom-two')
  })

  it('does not merge two errors into one error object', async () => {
    const requestLog = makeRequestLogger()

    await runGalaxyEffect({ path: '/api/test', method: 'GET' } as any, Effect.gen(function* () {
      yield* Effect.logError('first failed', Cause.fail(new Error('boom-one')))
      yield* Effect.logError('second failed', Cause.fail(new Error('boom-two')))
    }))

    const wide = eventOf(requestLog)
    // evlog's `error` field comes from the last `error()` call, rebuilt from
    // its message string: no name from one error and stack from another.
    expect(wide.error).toMatchObject({ message: 'second failed' })
    // The pretty cause on the event is the last line's, too.
    expect(wide.effectCause).toContain('boom-two')
  })

  it('carries an info and a debug entry on the task\'s event, annotations flat', async () => {
    const taskLog = realEvlog.createRequestLogger()

    await runTaskEffect(taskLog, Effect.gen(function* () {
      yield* Effect.logInfo('syncing').pipe(Effect.annotateLogs({ analysisId: 'a-1' }))
      yield* Effect.logDebug('next page')
    }))

    const wide = eventOf(taskLog)
    expect(wide.analysisId).toBe('a-1')
    expect(wide).not.toHaveProperty('effectAnnotations')
    expect(wide.requestLogs).toEqual([
      { level: 'info', message: 'syncing', timestamp: expect.any(String) },
      { level: 'debug', message: 'next page', timestamp: expect.any(String) },
    ])
  })

  it('keeps evlog\'s own error field when an annotation is named `error` (#251)', async () => {
    const requestLog = makeRequestLogger()

    await runGalaxyEffect(
      { path: '/api/test', method: 'GET' } as any,
      Effect.logError('download failed').pipe(Effect.annotateLogs({ error: '404 Not Found' })),
    )

    const wide = eventOf(requestLog)
    // evlog sets the field from the line's message after merging the context,
    // so a same-named annotation cannot masquerade as the wide event's error.
    expect(wide.error).toMatchObject({ message: 'download failed' })
    // The annotation still travels inside the entry, where it can be found.
    const entries = wide.requestLogs as Array<Record<string, unknown>>
    expect(entries[0]!.error).toBe('404 Not Found')
    expect(entries[0]!.timestamp).toMatch(/^\d{4}-\d{2}-\d{2}T/)
  })

  it('keeps its error entry when an annotation is named `requestLogs`', async () => {
    const requestLog = makeRequestLogger()

    await runGalaxyEffect(
      { path: '/api/test', method: 'GET' } as any,
      Effect.logError('failed with a reserved-key annotation').pipe(Effect.annotateLogs({ requestLogs: 'hijack' })),
    )

    const wide = eventOf(requestLog)
    // The entry rides last in the object handed to `error()`, so an
    // annotation under the same key cannot replace it and the message
    // survives on the event.
    expect(Array.isArray(wide.requestLogs)).toBe(true)
    const entries = wide.requestLogs as Array<Record<string, unknown>>
    expect(entries[entries.length - 1]).toMatchObject({ level: 'error', message: 'failed with a reserved-key annotation' })
  })

  it('keeps the entry\'s own level and message over same-named annotations', async () => {
    const requestLog = makeRequestLogger()

    await runGalaxyEffect(
      { path: '/api/test', method: 'GET' } as any,
      Effect.logError('real message', Cause.fail(new Error('boom'))).pipe(
        Effect.annotateLogs({ message: 'hijacked', level: 'info' }),
      ),
    )

    const wide = eventOf(requestLog)
    // The bridge's own fields come last in the entry it builds, so an
    // annotation under the same name cannot rewrite what the entry says it
    // is: #250 keeps each error entry's message, and an error entry reads
    // as an error.
    const entries = wide.requestLogs as Array<Record<string, unknown>>
    expect(entries[0]).toMatchObject({
      level: 'error',
      message: 'real message',
    })
  })
})

// The bridge replaces Effect's loggers rather than joining them (#249,
// review R1): a line written to evlog must not also print to the console
// through Effect's default logger.
describe('the logger the runners install', () => {
  it('is the bridge alone: no line reaches the console', async () => {
    const consoleMethods = ['log', 'info', 'warn', 'error', 'debug', 'trace'] as const
    const spies = consoleMethods.map(method => vi.spyOn(console, method).mockImplementation(() => {}))
    try {
      vi.mocked(useLogger).mockReturnValue(createMockRequestLogger())
      const lines = Effect.gen(function* () {
        yield* Effect.logDebug('debug line')
        yield* Effect.logInfo('info line')
        yield* Effect.logWarning('warn line')
        yield* Effect.logError('error line')
      })

      await runGalaxyEffect({ path: '/api/test', method: 'GET' } as any, lines)
      await runTaskEffect(createMockRequestLogger(), lines)

      for (const spy of spies)
        expect(spy).not.toHaveBeenCalled()
    }
    finally {
      for (const spy of spies)
        spy.mockRestore()
    }
  })
})

describe('runTaskEffect', () => {
  it('forwards Effect.log calls to the task logger with correct levels', async () => {
    const taskLog = createMockRequestLogger()

    const effect = Effect.gen(function* () {
      yield* Effect.logError('task error')
      yield* Effect.logWarning('task warning')
      yield* Effect.log('task info')
      return 'done'
    })

    const result = await runTaskEffect(taskLog, effect)
    expect(result).toBe('done')
    expect(taskLog.error).toHaveBeenCalledWith('task error', expect.any(Object))
    expect(taskLog.warn).toHaveBeenCalledWith('task warning', expect.any(Object))
    expect(taskLog.info).toHaveBeenCalledWith('task info', expect.any(Object))
  })

  it('interrupts the effect when its signal aborts, rejecting the run', async () => {
    const taskLog = createMockRequestLogger()
    const controller = new AbortController()

    const run = runTaskEffect(taskLog, Effect.never, { signal: controller.signal })
    controller.abort()

    await expect(run).rejects.toThrow()
  })
})

// Effect hands the logger a `Cause` on every log, `Cause.empty` when nothing
// failed, and an empty cause is a truthy object. Guarding on truthiness put
// "All fibers interrupted without errors." on every event the bridge wrote,
// which made `effectCause` mean nothing (#45).
describe('the cause of an Effect log', () => {
  /** What the request logger was handed for the one line `effect` logs, at `level`. */
  async function written(level: 'info' | 'error', effect: Effect.Effect<void>) {
    const requestLog = createMockRequestLogger()
    vi.mocked(useLogger).mockReturnValue(requestLog)

    await runGalaxyEffect({ path: '/api/test', method: 'GET' } as any, effect)

    const [message, context] = vi.mocked(requestLog[level]).mock.calls[0] as [string, Record<string, unknown>]
    return { message, context }
  }

  it('is absent when nothing failed', async () => {
    const { message, context } = await written('info', Effect.logInfo('nothing went wrong'))

    expect(message).toBe('nothing went wrong')
    expect(context).not.toHaveProperty('effectCause')
  })

  it('is the pretty cause of a failure, beside a message that does not repeat it', async () => {
    const { message, context } = await written('error', Effect.logError('galaxy request failed', Cause.fail(new Error('kaboom'))))

    expect(message).toBe('galaxy request failed')
    expect(context.effectCause).toContain('kaboom')
  })

  it('renders the error a failure carries as its cause, in a [cause] block', async () => {
    // Effect v4's `Cause.pretty` adds the block (#249); v3 rendered the
    // failure's own stack alone.
    const failure = Object.assign(new Error('Error getting version'), { cause: new Error('fetch failed') })
    const { context } = await written('error', Effect.logError('galaxy request failed', Cause.fail(failure)))

    expect(context.effectCause).toContain('Error: Error getting version')
    expect(context.effectCause).toMatch(/\[cause\]: Error: fetch failed/)
  })

  it('is the pretty cause of a defect, stack included', async () => {
    const { context } = await written('error', Effect.logError('galaxy request failed', Cause.die(new TypeError('a real bug'))))

    expect(context.effectCause).toMatch(/TypeError: a real bug/)
    expect(context.effectCause).toMatch(/\n\s+at /)
  })
})

// blendtype logs through Effect's own logger with `Effect.annotateLogs`; since
// ADR 0010 it also depends on evlog, writing the wide event's Galaxy totals
// (`galaxy.calls`, `galaxy.upload`) itself. The bridge that replaces Effect's
// default logger is what puts its lines on the same wide event as everything
// else the request or the task wrote. From #250 the annotations land flat on
// the event, as everything else's do.
describe('a blendtype log line', () => {
  const galaxy = Layer.succeed(GalaxyFetch, (async () => ({})) as unknown as GalaxyFetch['Service'])
  const failingGalaxy = Layer.succeed(GalaxyFetch, (async () => {
    throw Object.assign(new Error('404 Not Found'), { statusCode: 404 })
  }) as unknown as GalaxyFetch['Service'])

  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('reaches the request\'s wide event, annotations and all, through runGalaxyEffect', async () => {
    const requestLog = createMockRequestLogger()
    vi.mocked(useLogger).mockReturnValue(requestLog)

    await runGalaxyEffect(
      { path: '/api/test', method: 'DELETE' } as any,
      deleteHistoryEffect('hid').pipe(Effect.provide(galaxy)),
    )

    const [message, context] = vi.mocked(requestLog.info).mock.calls[0] as [string, Record<string, unknown>]
    expect(message).toBe('[deleteHistoryEffect] deleted history')
    expect(context).toMatchObject({ historyId: 'hid', function: 'deleteHistoryEffect' })
    expect(context).not.toHaveProperty('effectAnnotations')
  })

  it('reaches the task\'s wide event through runTaskEffect, outside any request', async () => {
    const taskLog = createMockRequestLogger()

    await runTaskEffect(taskLog, deleteHistoryEffect('hid').pipe(Effect.provide(galaxy)))

    expect(taskLog.info).toHaveBeenCalledWith(
      '[deleteHistoryEffect] deleted history',
      expect.objectContaining({ historyId: 'hid', function: 'deleteHistoryEffect' }),
    )
  })

  it('keeps its level: a failure lands on the request logger\'s error, without a stack trace', async () => {
    const requestLog = createMockRequestLogger()
    vi.mocked(useLogger).mockReturnValue(requestLog)

    await runGalaxyEffect(
      { path: '/api/test', method: 'GET' } as any,
      downloadDatasetStreamEffect('hid', 'did').pipe(Effect.provide(failingGalaxy), Effect.scoped, Effect.exit),
    )

    expect(requestLog.error).toHaveBeenCalledWith(
      '[downloadDatasetStreamEffect] error getting dataset',
      expect.objectContaining({
        historyId: 'hid',
        datasetId: 'did',
        function: 'downloadDatasetStreamEffect',
        error: expect.stringContaining('404'),
      }),
    )
    // blendtype runs on the sync path too, whose allowlist forbids stack
    // traces (docs/LOGGING-SPEC.md), so its failure lines carry no Cause.
    const [, context] = vi.mocked(requestLog.error).mock.calls.find(([message]) => message === '[downloadDatasetStreamEffect] error getting dataset')!
    expect(context).not.toHaveProperty('effectCause')
  })

  it('falls back to the global evlog logger with neither in scope, its message intact', async () => {
    await deleteHistoryEffect('hid').pipe(
      Effect.provide(galaxy),
      Effect.provide(Logger.layer([evlogEffectLogger])),
      Effect.runPromise,
    )

    // The annotations are flat now, so the message is written last in the
    // object handed to evlog: no annotation can overwrite it.
    expect(mockLog.info).toHaveBeenCalledWith(expect.objectContaining({
      message: '[deleteHistoryEffect] deleted history',
      historyId: 'hid',
      function: 'deleteHistoryEffect',
    }))
  })

  it('carries the line a layer blendtype builds emits onto the request event', async () => {
    const requestLog = createMockRequestLogger()
    vi.mocked(useLogger).mockReturnValue(requestLog)

    await runGalaxyEffect(
      { path: '/api/test', method: 'GET' } as any,
      Effect.gen(function* () {
        yield* Effect.void
      }).pipe(Effect.provide(makeConfigLayer({ apiKey: 'k', url: 'https://galaxy.test' }))),
    )

    expect(requestLog.info).toHaveBeenCalledWith('initialized', expect.any(Object))
  })
})
