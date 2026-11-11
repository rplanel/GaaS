import type { Context } from 'effect'
import { Effect, Option } from 'effect'
import { EvlogLogger, set } from 'evlog/effect'

/** The logger `EvlogLogger` provides: the instance shape behind the service key. */
export type EvlogLoggerService = Context.Service.Shape<typeof EvlogLogger>

/**
 * The totals a request's or a task's Galaxy calls add up to, written under
 * `galaxy.calls` on the wide event (docs/LOGGING-SPEC.md, ADR 0010). blendtype
 * sees every call a consumer makes, so it writes the totals once, for every
 * consumer, instead of leaving each host to rebuild them from the outside.
 *
 * `statuses` counts per status code, not per call, so a long sync cannot grow
 * the field without limit; `timeouts` counts the calls the config's
 * `callTimeoutMs` cut short.
 */
export interface GalaxyCallsFields {
  /** The calls, one per attempt: a call that retried is two. */
  count: number
  /** The retries `withRetry` granted between attempts. */
  retries: number
  /** The calls the per-call timeout cut short. */
  timeouts: number
  /** The sum of every attempt's time to settle, timed-out ones included. */
  totalMs: number
  /** The longest one attempt took. */
  slowestMs: number
  /** How many responses came back with each status. */
  statuses: Record<string, number>
}

/** What one completed TUS upload did, written under `galaxy.upload`. */
export interface GalaxyUploadFields {
  /** The session Galaxy's `files_0|file_data` refers to. */
  sessionId: string
  /** The bytes the upload's source held. */
  bytes: number
  /** The retries tus-js-client made on the way, by its own decision. */
  retries: number
  /** How long the upload took, from its start to its success. */
  durationMs: number
}

function emptyCalls(): GalaxyCallsFields {
  return {
    count: 0,
    retries: 0,
    timeouts: 0,
    totalMs: 0,
    slowestMs: 0,
    statuses: {},
  }
}

/**
 * The `galaxy.calls` the event carries so far, or an empty one when nothing
 * is written there yet. `getContext()` hands back a shallow copy, so the
 * `galaxy` object it carries is still the event's: a total is never mutated
 * in place — the callers build a fresh one and write it whole.
 */
function callsIn(logger: EvlogLoggerService): GalaxyCallsFields {
  const calls = (logger.getContext().galaxy as { calls?: unknown } | undefined)?.calls
  if (typeof calls !== 'object' || calls === null) {
    return emptyCalls()
  }
  const fields = calls as Partial<GalaxyCallsFields>
  return {
    count: fields.count ?? 0,
    retries: fields.retries ?? 0,
    timeouts: fields.timeouts ?? 0,
    totalMs: fields.totalMs ?? 0,
    slowestMs: fields.slowestMs ?? 0,
    statuses: typeof fields.statuses === 'object' && fields.statuses !== null ? { ...fields.statuses } : {},
  }
}

/**
 * Reads the running totals back, lets `update` add what settled, and writes
 * the whole object in one synchronous step: `set()` replaces a scalar, so
 * writing only what changed would keep the totals at their first value, and
 * the one step is what keeps two recordings that settle at once from reading
 * the same running total and dropping one of the two.
 */
function writeCalls(logger: EvlogLoggerService, update: (calls: GalaxyCallsFields) => GalaxyCallsFields): void {
  logger.set({ galaxy: { calls: update(callsIn(logger)) } })
}

/**
 * The Effect a recording runs: it finds the unit of work's logger — with none
 * in context it does nothing, so standalone blendtype behaves as before (ADR
 * 0010) — and writes through `writeCalls`.
 */
function updateCalls(update: (calls: GalaxyCallsFields) => GalaxyCallsFields): Effect.Effect<void> {
  return Effect.flatMap(Effect.serviceOption(EvlogLogger), logger =>
    Option.isNone(logger)
      ? Effect.void
      : Effect.sync(() => writeCalls(logger.value, update)))
}

/**
 * Records one settled Galaxy call, under `galaxy.calls`. Its `statuses` counts
 * the responses the attempt received — ofetch's own internal retry's among
 * them — so a call whose fetch answered twice adds two, and one that failed
 * with no response at all adds none. A no-op outside a unit of work: with no
 * `EvlogLogger` in context, standalone blendtype behaves as before (ADR 0010).
 */
export function recordGalaxyCall(call: { readonly durationMs: number, readonly statuses?: Record<string, number>, readonly timedOut?: boolean }): Effect.Effect<void> {
  return updateCalls((previous) => {
    const statuses = { ...previous.statuses }
    for (const [code, responses] of Object.entries(call.statuses ?? {})) {
      statuses[code] = (statuses[code] ?? 0) + responses
    }
    return {
      count: previous.count + 1,
      retries: previous.retries,
      timeouts: previous.timeouts + (call.timedOut === true ? 1 : 0),
      totalMs: previous.totalMs + call.durationMs,
      slowestMs: Math.max(previous.slowestMs, call.durationMs),
      statuses,
    }
  })
}

/**
 * Records one retry `withRetry` granted, under `galaxy.calls`. A no-op
 * outside a unit of work, as `recordGalaxyCall` is.
 */
export function recordGalaxyRetry(): Effect.Effect<void> {
  return updateCalls(previous => ({
    ...previous,
    retries: previous.retries + 1,
    statuses: { ...previous.statuses },
  }))
}

/**
 * Records one more call the config's `callTimeoutMs` cut short, under
 * `galaxy.calls`, for a streamed body whose stall timer fired inside the
 * stream's `pull` — outside Effect, so the caller hands the logger
 * `galaxyStreamCall` captured. It records only that: the attempt already
 * settled at its headers, which `galaxyCall` counted, so a stall adds to
 * `timeouts` and to nothing else.
 */
export function recordBodyTimeout(logger: EvlogLoggerService): void {
  writeCalls(logger, previous => ({ ...previous, timeouts: previous.timeouts + 1, statuses: { ...previous.statuses } }))
}

/**
 * Records one completed TUS upload, under `galaxy.upload`, through evlog's own
 * `set()`, which does nothing outside a unit of work. A second upload replaces
 * the first's fields whole: `set()` merges objects key by key, and every
 * upload writes all four, so nothing of the first survives. A failed upload
 * records nothing.
 */
export function recordGalaxyUpload(fields: GalaxyUploadFields): Effect.Effect<void> {
  return set({ galaxy: { upload: fields } })
}

/**
 * The milliseconds since `startedAt`, never negative: a clock that ran
 * backwards must not make a duration one, and a call whose request never
 * started records zero.
 */
export function elapsedMsSince(startedAt: number | undefined): number {
  return startedAt === undefined ? 0 : Math.max(0, Date.now() - startedAt)
}
