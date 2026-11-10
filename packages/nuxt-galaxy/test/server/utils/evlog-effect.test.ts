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

vi.mock('evlog', () => ({
  log: mockLog,
  createRequestLogger: vi.fn(() => createMockRequestLogger()),
  useLogger: vi.fn(() => createMockRequestLogger()),
}))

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

  it('serializes the fiber\'s annotations and spans to plain JSON objects', () => {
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
    expect(context.effectAnnotations).toEqual({
      analysisId: '1',
      ownerId: '2',
      galaxyInvocationId: null,
      historyId: null,
      jobId: null,
      datasetId: null,
    })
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

  it('routes Effect.logDebug to the global evlog logger because the request logger has no debug method', async () => {
    const requestLog = createMockRequestLogger()
    vi.mocked(useLogger).mockReturnValue(requestLog)

    const event = { path: '/api/test', method: 'GET' } as any
    const effect = Effect.gen(function* () {
      yield* Effect.logDebug('debug message')
      return 42
    })

    const result = await runGalaxyEffect(event, effect)
    expect(result).toBe(42)
    expect(mockLog.debug).toHaveBeenCalledWith(expect.objectContaining({ message: 'debug message' }))
    expect(requestLog.debug).not.toHaveBeenCalled()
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

// blendtype logs through Effect's own logger with `Effect.annotateLogs`, and
// never imports evlog (#245). The bridge that replaces Effect's default logger
// is what puts those lines on the same wide event as everything else the
// request or the task wrote. Until #41's step 2 their annotations land under
// `effectAnnotations` rather than flat on the event.
describe('a blendtype log line', () => {
  const galaxy = Layer.succeed(GalaxyFetch, (async () => ({})) as unknown as GalaxyFetch['Service'])
  const failingGalaxy = Layer.succeed(GalaxyFetch, (async () => {
    throw Object.assign(new Error('404 Not Found'), { statusCode: 404 })
  }) as unknown as GalaxyFetch['Service'])
  const deleted = {
    effectAnnotations: { historyId: 'hid', function: 'deleteHistoryEffect' },
  }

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

    expect(requestLog.info).toHaveBeenCalledWith(
      '[deleteHistoryEffect] deleted history',
      expect.objectContaining(deleted),
    )
  })

  it('reaches the task\'s wide event through runTaskEffect, outside any request', async () => {
    const taskLog = createMockRequestLogger()

    await runTaskEffect(taskLog, deleteHistoryEffect('hid').pipe(Effect.provide(galaxy)))

    expect(taskLog.info).toHaveBeenCalledWith(
      '[deleteHistoryEffect] deleted history',
      expect.objectContaining(deleted),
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
        effectAnnotations: expect.objectContaining({
          historyId: 'hid',
          datasetId: 'did',
          function: 'downloadDatasetStreamEffect',
          error: expect.stringContaining('404'),
        }),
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

    // The annotations sit under their own key, so none of them can overwrite
    // the event's message the way a flat record could.
    expect(mockLog.info).toHaveBeenCalledWith(expect.objectContaining({
      message: '[deleteHistoryEffect] deleted history',
      ...deleted,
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
