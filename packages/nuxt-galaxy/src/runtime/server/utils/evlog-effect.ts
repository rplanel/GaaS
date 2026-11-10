import type { Effect as EffectType, LogLevel } from 'effect'
import type { H3Event } from 'h3'
import { AsyncLocalStorage } from 'node:async_hooks'
import { Cause, Effect, Layer, Logger, References } from 'effect'
import { log as evlogGlobal, useLogger } from 'evlog'

const evlogAsyncStorage = new AsyncLocalStorage<ReturnType<typeof useLogger>>()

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
 * The fields one log line carries. Annotations and spans are read off the
 * fiber, during the call: v4 hands the logger the fiber rather than either,
 * and reads after the run has ended come back empty.
 */
function buildLogContext(options: {
  cause: Cause.Cause<unknown>
  fiber: Logger.Options<unknown>['fiber']
}): Record<string, unknown> {
  const context: Record<string, unknown> = {
    effectSpans: serializeSpans(options.fiber.getRef(References.CurrentLogSpans)),
    effectAnnotations: serializeAnnotations(options.fiber.getRef(References.CurrentLogAnnotations)),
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

function logToEvlogGlobal(level: 'error' | 'warn' | 'info' | 'debug', message: string, context: Record<string, unknown>): void {
  // `message` last: a key called `message` in the context would otherwise
  // overwrite the message and lose the one field every query starts from.
  const event = { ...context, message }
  switch (level) {
    case 'error':
      evlogGlobal.error(event)
      break
    case 'warn':
      evlogGlobal.warn(event)
      break
    case 'debug':
      evlogGlobal.debug(event)
      break
    case 'info':
      evlogGlobal.info(event)
      break
  }
}

function logToRequestLog(
  requestLog: ReturnType<typeof useLogger>,
  level: 'error' | 'warn' | 'info' | 'debug',
  message: string,
  context: Record<string, unknown>,
): void {
  switch (level) {
    case 'error':
      requestLog.error(message, context)
      break
    case 'warn':
      requestLog.warn(message, context)
      break
    case 'debug':
      // The request logger returned by useLogger(event) does not expose a debug
      // method, so debug-level Effect logs are routed through evlog's global
      // logger to preserve the correct severity.
      logToEvlogGlobal('debug', message, context)
      break
    case 'info':
    default:
      requestLog.info(message, context)
  }
}

/**
 * Writes one line to whichever evlog logger is in scope: the request-scoped one
 * when an `evlogAsyncStorage` run wraps the call, the global one otherwise.
 */
function writeToEvlog(
  level: 'error' | 'warn' | 'info' | 'debug',
  message: string,
  context: Record<string, unknown>,
): void {
  const requestLog = evlogAsyncStorage.getStore()
  if (!requestLog) {
    logToEvlogGlobal(level, message, context)
    return
  }
  logToRequestLog(requestLog, level, message, context)
}

export const evlogEffectLogger = Logger.make((options) => {
  writeToEvlog(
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
 * logger, at debug level and above. `blendtype` logs through Effect's logger
 * too (#245), so its lines reach the same wide event as the caller's, their
 * annotations under `effectAnnotations`.
 */
function runWithEvlogLogger<T, E>(effect: EffectType.Effect<T, E>, options?: { signal?: AbortSignal }): Promise<T> {
  return Effect.runPromise(
    effect.pipe(Effect.provide(evlogEffectLoggerLayer)),
    options,
  )
}

export function runGalaxyEffect<T, E>(event: H3Event, effect: EffectType.Effect<T, E>): Promise<T> {
  const requestLog = useLogger(event)
  requestLog.set({ handler: event.path, method: event.method })

  return evlogAsyncStorage.run(requestLog, () => runWithEvlogLogger(effect))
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
  return evlogAsyncStorage.run(taskLog, () => runWithEvlogLogger(effect, options))
}
