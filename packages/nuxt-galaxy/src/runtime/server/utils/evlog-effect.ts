import type { Effect as EffectType, LogLevel } from 'effect'
import type { InternalFields } from 'evlog'
import type { H3Event } from 'h3'
import { Cause, Context, Effect, Layer, Logger, Option, References } from 'effect'
import { log as evlogGlobal, useLogger } from 'evlog'
import { EvlogLogger } from 'evlog/effect'

function formatEffectMessage(message: unknown): string {
  if (!Array.isArray(message))
    return String(message)
  return message.map((part) => {
    if (typeof part === 'string')
      return part
    try {
      return JSON.stringify(part)
    }
    catch {
      return String(part)
    }
  }).join(' ')
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function unwrapOption(value: unknown): unknown {
  if (isPlainObject(value) && value._id === 'Option') {
    return value._tag === 'Some' ? value.value : null
  }
  return value
}

function serializeAnnotations(annotations: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const result: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(annotations)) {
    result[key] = unwrapOption(value)
  }
  return result
}

/**
 * v4 keeps a span as a `[label, startTime]` pair; the event keeps the
 * `{ label, startTime }` shape v3's spans had, so the field reads as before.
 */
function serializeSpans(spans: ReadonlyArray<readonly [label: string, timestamp: number]>): Array<{ label: string, startTime: number }> {
  return spans.map(([label, startTime]) => ({ label, startTime }))
}

/**
 * The fields one log line carries. Annotations are written flat, the way every
 * other surface's fields reach the wide event (#250), and spans under their
 * own key, there being nothing flat about a list. Both are read off the fiber,
 * during the call: v4 hands the logger the fiber rather than either, and reads
 * after the run has ended come back empty.
 */
function buildLogContext(options: {
  cause: Cause.Cause<unknown>
  fiber: Logger.Options<unknown>['fiber']
}): Record<string, unknown> {
  const context: Record<string, unknown> = {
    ...serializeAnnotations(options.fiber.getRef(References.CurrentLogAnnotations)),
    effectSpans: serializeSpans(options.fiber.getRef(References.CurrentLogSpans)),
  }
  // Effect passes an empty cause on an ordinary log, so a cause counts only
  // once it holds something.
  if (options.cause.reasons.length > 0)
    context.effectCause = Cause.pretty(options.cause)
  return context
}

function mapEffectLogLevel(level: LogLevel.LogLevel): 'error' | 'warn' | 'info' | 'debug' {
  switch (level) {
    case 'Error':
    case 'Fatal':
      return 'error'
    case 'Warn':
      return 'warn'
    case 'Debug':
      return 'debug'
    default:
      return 'info'
  }
}

// A level's name is the method's name on both evlog loggers, so the level
// chooses the method directly.
function logToEvlogGlobal(level: 'error' | 'warn' | 'info' | 'debug', message: string, context: Record<string, unknown>): void {
  // `message` last: a key called `message` in the context would otherwise
  // overwrite the message and lose the one field every query starts from.
  evlogGlobal[level]({ ...context, message })
}

function writeToRequestLog(
  requestLog: ReturnType<typeof useLogger>,
  level: 'error' | 'warn' | 'info' | 'debug',
  message: string,
  context: Record<string, unknown>,
): void {
  if (level === 'error') {
    // The entry's level is `error`, which evlog's own `RequestLogEntry` does
    // not list — evlog never writes an error entry itself; the bridge is
    // their only writer.
    const entry: { level: string, message: string, timestamp: string } = {
      ...context,
      level: 'error',
      message,
      timestamp: new Date().toISOString(),
    }
    requestLog.error(message, {
      ...context,
      // evlog's `error()` merges its context without stripping `requestLogs`,
      // and its merge concatenates arrays — the one way an entry rides into
      // the wide event's `requestLogs` carrying its own fields, where the
      // info, warn and debug entries the logger appends itself stay plain.
      // Last in the object, so a later annotation cannot overwrite it.
      requestLogs: [entry] as InternalFields['requestLogs'],
    })
    return
  }
  // evlog appends the plain `{ level, message, timestamp }` entry itself.
  requestLog[level](message, context)
}

/**
 * Writes one line to whichever evlog logger is in scope: the request's or the
 * task's, provided as `EvlogLogger` by the runners, or evlog's global logger
 * when the bridge is installed without the service — as in a test. A bare
 * `Effect.runPromise` installs no bridge at all: its lines print through
 * Effect's own console logger.
 */
function writeToEvlog(
  requestLog: ReturnType<typeof useLogger> | undefined,
  level: 'error' | 'warn' | 'info' | 'debug',
  message: string,
  context: Record<string, unknown>,
): void {
  if (!requestLog) {
    logToEvlogGlobal(level, message, context)
    return
  }
  writeToRequestLog(requestLog, level, message, context)
}

export const evlogEffectLogger = Logger.make((options) => {
  const requestLog = Context.getOption(options.fiber.context, EvlogLogger)
  writeToEvlog(
    Option.isSome(requestLog) ? requestLog.value : undefined,
    mapEffectLogLevel(options.logLevel),
    formatEffectMessage(options.message),
    buildLogContext({ cause: options.cause, fiber: options.fiber }),
  )
})

/**
 * {@link evlogEffectLogger} as the only logger, with debug lines let
 * through: v4's minimum level is `Info` unless provided.
 */
const evlogEffectLoggerLayer: Layer.Layer<never> = Layer.merge(
  Logger.layer([evlogEffectLogger]),
  Layer.succeed(References.MinimumLogLevel, 'Debug'),
)

/**
 * Runs an effect with {@link evlogEffectLogger} in place of Effect's default
 * logger, at debug level and above, and `logger` — the request's or the
 * task's — as the service `evlog/effect` reads with `yield* EvlogLogger`, so
 * blendtype's lines (#251) reach the same wide event as the caller's, their
 * annotations flat like everyone else's.
 */
function runWithEvlogLogger<T, E>(
  effect: EffectType.Effect<T, E>,
  logger: ReturnType<typeof useLogger>,
  options?: { signal?: AbortSignal },
): Promise<T> {
  return Effect.runPromise(
    effect.pipe(
      Effect.provideService(EvlogLogger, logger),
      Effect.provide(evlogEffectLoggerLayer),
    ),
    options,
  )
}

/**
 * Gives an effect with no request or task around it (#309: the server's
 * Galaxy events connection, which outlives every request) the evlog bridge
 * with no `EvlogLogger`: each line it logs goes to evlog's global logger as
 * a line of its own, rather than into a wide event that would never end.
 * blendtype's `set()` then writes nothing.
 */
export function withEvlogGlobalLogger<T, E, R>(effect: EffectType.Effect<T, E, R>): EffectType.Effect<T, E, R> {
  return effect.pipe(Effect.provide(evlogEffectLoggerLayer))
}

export function runGalaxyEffect<T, E>(event: H3Event, effect: EffectType.Effect<T, E>): Promise<T> {
  const requestLog = useLogger(event)
  requestLog.set({ handler: event.path, method: event.method })

  return runWithEvlogLogger(effect, requestLog)
}

/**
 * Runs a task's effect under its request logger.
 *
 * `options.signal`, when given, is the run's shutdown handle: aborting it
 * interrupts the effect (#238), which unwinds through every finalizer —
 * a held sync lock is released on the way — and rejects this promise.
 */
export function runTaskEffect<T, E>(
  taskLog: ReturnType<typeof useLogger>,
  effect: EffectType.Effect<T, E>,
  options?: { signal?: AbortSignal },
): Promise<T> {
  return runWithEvlogLogger(effect, taskLog, options)
}
