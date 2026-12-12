import type { SupabaseClient } from '@supabase/supabase-js'
import type { Layer } from 'effect'
import type { Database } from '../../../../types/database'
import * as bt from 'blendtype'
import { Cause, Clock, Data, Duration, Effect } from 'effect'
import { galaxyEventsState } from '../../galaxyEventsState'
import { buildMonitoringUpdatePayload, deriveInvocationOutcomeFromJobsSummary, hasEveryJobFinished, isInvocationTerminalState } from '../analysisMonitoring'
import { syncInputDatasetsEffect } from './input'
import { selectRecordedJobsEffect, syncJobEffect, unchangedRecordedJob } from './job'
import { acquireSyncLock, releaseSyncLock, SyncLockHeld } from './lock'
import { syncOutputDatasetEffect } from './output'

// Sync trace fields: see docs/LOGGING-SPEC.md ## Sync trace field allowlist

export class SyncAnalysisError extends Data.TaggedError('SyncAnalysisError')<{
  readonly message: string
  readonly cause?: unknown
}> {}

/**
 * The saved backoff's base (#240): one tick of the `galaxy:sync-analyses`
 * schedule, registered in `src/module.ts`. The two must move together — a
 * backoff shorter than the tick delays nothing.
 */
export const SYNC_BACKOFF_BASE_MS = 30_000

/**
 * The longest safety net the task accepts (#311): one day. Setup in
 * `src/module.ts` refuses the same bound, written there as `86_400`: change
 * them together. A longer net is no net, and one long enough would put
 * `next_sync_at` out of `Date`'s range.
 */
export const SYNC_SAFETY_NET_MAX_SECONDS = 86_400

/**
 * How long after a sync its completion follow-up is due (#308, ADR 0012).
 * Galaxy 26.1 announces no event when an invocation ends, and measured on
 * galaxy-dev it ends about 3 s after its last job, so a sync that finds every
 * job finished and the invocation not asks for its own next sync this much
 * later instead of waiting for the next tick. Fixed, not a module option:
 * revisit at Galaxy 27.0, whose `invocation_update` announces the end.
 */
export const SYNC_FOLLOW_UP_DELAY_MS = 5_000

/** What a successful attempt answers the task. */
export interface SyncAttemptResult {
  /**
   * When the completion follow-up this attempt scheduled is due, in epoch
   * milliseconds — the instant written to `next_sync_at` — or `null` when it
   * scheduled none (#308). The task wakes itself then.
   */
  followUpAt: number | null
}

export interface SyncConfig {
  lockTtlSeconds: number
  batchSize: number
  /**
   * How many analyses one batch page syncs at once (#239). The task's
   * page loop reads it; the effect itself does not.
   */
  concurrency: number
  /** One analysis's time limit, in seconds (#238): refused by setup unless below `lockTtlSeconds`. */
  analysisTimeoutSeconds: number
  /**
   * The saved backoff's cap, in seconds (#240): refused by setup — and by
   * the task at runtime, where `NUXT_GALAXY_SYNC_*` can override it —
   * unless finite and at least one tick of the schedule.
   */
  backoffMaxSeconds: number
  /**
   * How long after a successful sync an unfinished analysis is next read by
   * the schedule while Galaxy events flow, in seconds (#311, ADR 0012):
   * refused by setup, and by the task at runtime, unless finite and at
   * least one tick of the schedule.
   */
  safetyNetSeconds: number
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** A Galaxy job of an invocation step, with the step's own report of it. */
interface StepGalaxyJob {
  galaxyJobId: string
  /**
   * What the step says about the job, which is what a re-sync compares
   * against the recorded row (#106). Absent for the `job_id` fallback: a
   * payload fetched without step details reports no job fields at all, so
   * such a job is always fetched.
   */
  reported?: bt.GalaxyInvocationStepJob
}

/**
 * Every Galaxy job an invocation step ran.
 *
 * A step that maps over a collection runs one job per element and carries
 * none of them in `job_id`; `jobs` — populated only under
 * `step_details=true` — is the one place they appear against their step. It
 * also holds the single job of an ordinary step, so it is read first and
 * `job_id` is the fallback for a payload fetched without step details.
 *
 * Empty counts as absent rather than as an answer. On both 22.05 and 26.1 a
 * step with a `job_id` always reports that job in `jobs`, so the two cannot
 * disagree — but if one ever did, dropping a job Galaxy named in `job_id`
 * is the failure this exists to prevent.
 */
function stepGalaxyJobs(step: bt.GalaxyInvocationStep): StepGalaxyJob[] {
  if (step.jobs?.length) {
    return step.jobs.map(job => ({ galaxyJobId: job.id, reported: job }))
  }
  return step.job_id ? [{ galaxyJobId: step.job_id }] : []
}

/**
 * Whether what Galaxy answered reads as an invocation the sync can use.
 *
 * Galaxy behind maintenance, a proxy or an error page can answer the request
 * with something else — an HTML page above all — which ofetch hands over
 * parsed, and which a cast to `GalaxyInvocation` once accepted wholesale:
 * the sync then read `undefined` off `state` and `steps`, and wrote the page
 * into `analyses.invocation`, where every later sync of that analysis
 * stumbled on it (#260). The sync reads `state`, `steps` and `outputs` off
 * the answer next; an answer that does not carry a `state` Galaxy sends and
 * a `steps` array is refused before anything is read or written.
 */
function isGalaxyInvocation(value: unknown): value is bt.GalaxyInvocation {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false
  }
  const { state, steps } = value as { state?: unknown, steps?: unknown }
  return typeof state === 'string'
    && (bt.InvocationStates as readonly string[]).includes(state)
    && Array.isArray(steps)
}

/**
 * A bounded, one-line piece of a value for a failure's message: whitespace
 * collapsed, cut at `max` characters, ended on the ellipsis when cut —
 * enough to recognise what came back, short enough for a log line, and
 * never the whole body (LOGGING-SPEC: short sanitized strings).
 */
function boundedSnippet(value: string, max: number): string {
  const collapsed = value.replace(/\s+/g, ' ').trim()
  return collapsed.length > max ? `${collapsed.slice(0, max)}…` : collapsed
}

/**
 * What an answer that is not an invocation was, for the failure's message:
 * the kind, and for a text body a bounded one-line snippet — enough to
 * recognise a maintenance page, short enough for a log line, and never the
 * whole body (LOGGING-SPEC: short sanitized strings).
 */
function describeNotAnInvocation(value: unknown): string {
  if (typeof value === 'string') {
    return `a text body of ${value.length} characters: "${boundedSnippet(value, 100)}"`
  }
  if (value === null) {
    return 'null'
  }
  if (Array.isArray(value)) {
    return `an array of ${value.length} elements`
  }
  if (typeof value === 'object') {
    const { state, steps } = value as { state?: unknown, steps?: unknown }
    const stateDesc = state === undefined
      ? 'none'
      : typeof state === 'string' ? `"${boundedSnippet(state, 40)}"` : `a ${typeof state}`
    const stepsDesc = steps === undefined ? 'none' : Array.isArray(steps) ? 'an array' : `a ${typeof steps}`
    return `an object whose state is ${stateDesc} and whose steps are ${stepsDesc}`
  }
  return `a ${typeof value}`
}

/**
 * One invocation, with every step's jobs on it.
 *
 * `step_details` is what makes a mapped step's jobs reachable: without it
 * Galaxy reports `job_id: null` for the step and says nothing about the jobs
 * the implicit collection holds (#84). An analysis's own invocation and a
 * subworkflow's are read exactly alike, and differ only in what a failure is
 * called — `what` names the one that failed, since a sync that reads several
 * would otherwise report the same sentence for any of them.
 */
function fetchInvocationEffect(
  invocationId: string,
  galaxyLayer: Layer.Layer<bt.GalaxyFetch>,
  what: 'invocation' | 'subworkflow invocation',
) {
  return bt.getInvocationEffect(invocationId, { stepDetails: true }).pipe(
    bt.toGalaxyServiceUnavailable,
    Effect.provide(galaxyLayer),
    Effect.mapError(
      error =>
        new SyncAnalysisError({
          message: `Failed to fetch ${what}: ${getErrorMessage(error)}`,
          cause: error,
        }),
    ),
    // An answer that does not read as an invocation fails the attempt before
    // anything of it is read or written (#260), the way an unreachable Galaxy
    // does: the analysis stays unsynced and retryable instead of holding
    // garbage every later sync must fail on.
    Effect.flatMap(invocation =>
      isGalaxyInvocation(invocation)
        ? Effect.succeed(invocation)
        : Effect.fail(new SyncAnalysisError({
            message: `Galaxy answered the ${what} request with something that is not an invocation: ${describeNotAnInvocation(invocation)}`,
          })),
    ),
  )
}

/**
 * Every Galaxy job a subworkflow ran, at any depth, from the invocation it
 * ran under.
 *
 * A subworkflow step runs no job of its own — `WorkflowInvocationStep.jobs`
 * is `self.job or implicit_collection_jobs.job_list` and it has neither — so
 * `stepGalaxyJobs` answers nothing for one and the sync used to move on,
 * exactly as it did for a mapped step before #84. The jobs are there; they
 * belong to a **separate invocation**, named by `subworkflow_invocation_id`,
 * and it is read with step details as the outer one is — without them a
 * mapped step *inside* the subworkflow reports no jobs either.
 *
 * **How deep: as deep as Galaxy nests them.** A subworkflow may embed a
 * subworkflow — the `subworkflow-nested` fixture is two levels — and any
 * depth cap would silently restore this very gap one level below it. What
 * bounds the walk instead is `walkedInvocations`: one already walked is not
 * walked again, so a cycle cannot spin and no job is collected twice. The
 * caller seeds it with the analysis's own invocation.
 */
function subworkflowGalaxyJobsEffect(
  subworkflowInvocationId: string,
  galaxyLayer: Layer.Layer<bt.GalaxyFetch>,
  walkedInvocations: Set<string>,
): Effect.Effect<StepGalaxyJob[], SyncAnalysisError, never> {
  return Effect.gen(function* () {
    if (walkedInvocations.has(subworkflowInvocationId)) {
      yield* Effect.logDebug('invocation already walked', {
        galaxyInvocationId: subworkflowInvocationId,
      })
      return []
    }
    walkedInvocations.add(subworkflowInvocationId)

    const subworkflowInvocation = yield* fetchInvocationEffect(
      subworkflowInvocationId,
      galaxyLayer,
      'subworkflow invocation',
    )

    const jobs: StepGalaxyJob[] = []
    for (const step of subworkflowInvocation.steps || []) {
      jobs.push(...stepGalaxyJobs(step))
      if (step.subworkflow_invocation_id) {
        jobs.push(...yield* subworkflowGalaxyJobsEffect(
          step.subworkflow_invocation_id,
          galaxyLayer,
          walkedInvocations,
        ))
      }
    }

    yield* Effect.logDebug('subworkflow invocation walked', {
      galaxyInvocationId: subworkflowInvocationId,
      steps: subworkflowInvocation.steps?.length ?? 0,
    })
    return jobs
  })
}

export function getAnalysisStderrEffect(
  supabase: SupabaseClient<Database>,
  analysisId: number,
  ownerId: string,
) {
  return Effect.gen(function* () {
    const { data, error } = yield* Effect.tryPromise({
      try: () =>
        supabase
          .schema('galaxy')
          .from('jobs')
          .select('stderr')
          .eq('analysis_id', analysisId)
          .eq('owner_id', ownerId)
          .not('stderr', 'is', null)
          .neq('stderr', '')
          .order('id', { ascending: true })
          .limit(1)
          .maybeSingle(),
      catch: error =>
        new SyncAnalysisError({ message: `Failed to get analysis stderr: ${error}` }),
    })

    if (error) {
      return yield* Effect.fail(
        new SyncAnalysisError({ message: `Failed to get analysis stderr: ${error.message}` }),
      )
    }

    const stderr = data?.stderr
    if (typeof stderr !== 'string')
      return null
    const trimmed = stderr.trim()
    return trimmed.length > 0 ? trimmed : null
  })
}

export function updateAnalysisMonitoringOutcome(
  supabase: SupabaseClient<Database>,
  galaxyInvocationId: string,
  ownerId: string,
  state: bt.InvocationState,
  stderr: string | null,
) {
  return Effect.gen(function* () {
    const payload = buildMonitoringUpdatePayload(state, stderr)
    if (!payload) {
      return
    }

    const { outcome, completedAt, errorMessage } = payload

    const { error } = yield* Effect.tryPromise({
      try: () =>
        supabase
          .schema('galaxy')
          .from('analysis_monitoring')
          .update({
            outcome,
            completed_at: completedAt.toISOString(),
            error_message: errorMessage,
          })
          .eq('galaxy_invocation_id', galaxyInvocationId)
          .eq('owner_id', ownerId)
          .eq('outcome', 'pending'),
      catch: error =>
        new SyncAnalysisError({ message: `Failed to update monitoring outcome: ${error}` }),
    })

    if (error) {
      return yield* Effect.fail(
        new SyncAnalysisError({ message: `Failed to update monitoring outcome: ${error.message}` }),
      )
    }

    yield* Effect.logInfo('monitoring outcome updated', { galaxyInvocationId, outcome })
  })
}

/**
 * Spends the on-demand sync request this attempt was holding (#237).
 *
 * `heldSince` is when this run's first attempt took the lock, from the
 * database's clock (`acquire_sync_lock`'s `locked_at`, the raw PostgREST
 * string): a request made during the sync carries a later
 * `sync_requested_at` and survives it, for the next run's page query to
 * take up. A run that never acquired the lock holds nothing
 * (`heldSince` null) and clears nothing, and an interrupted attempt is
 * never handed here: its request stays for the next run.
 *
 * The clear is the request's own write, not sync state: it must never change
 * the sync's outcome, so a failed clear is only warned about — the request
 * stays and the next run takes it up again.
 */
function clearSyncRequestEffect(
  supabase: SupabaseClient<Database>,
  analysisId: number,
  heldSince: string | null,
) {
  if (!heldSince) {
    return Effect.void
  }
  return Effect.gen(function* () {
    const { error } = yield* Effect.tryPromise({
      try: () =>
        supabase
          .schema('galaxy')
          .from('analyses')
          .update({ sync_requested_at: null })
          .eq('id', analysisId)
          .lte('sync_requested_at', heldSince),
      catch: error =>
        new SyncAnalysisError({ message: `Failed to clear sync request: ${error}` }),
    })
    // A PostgREST update answers in-band, so the error field is the
    // failure, not a throw.
    if (error) {
      return yield* Effect.fail(
        new SyncAnalysisError({ message: `Failed to clear sync request: ${error.message}` }),
      )
    }
  }).pipe(
    Effect.catch(error =>
      Effect.logWarning('failed to clear sync request', { analysisId, message: error.message }),
    ),
  )
}

/**
 * Records the failed attempt (#240): `sync_attempts` + 1 with the
 * backoff — `next_sync_at` one tick of the schedule after now, doubled
 * for each failure before this one and capped by `backoffMaxSeconds`.
 * There is no synced mark to take back: the mark is a successful
 * attempt's last sync-state write (#262), so a failed attempt left the row unsynced.
 *
 * Every failed attempt backs off: a transient failure may recover on its
 * own, and a permanent one — an invocation Galaxy no longer holds, an
 * ownership mismatch — would otherwise be due again on every tick without
 * end. The count is the one the attempt read off the row, before its own
 * state write reset it. An attempt that failed before reading the row
 * (`analysis` null: a row that is not there, a lock never taken) has no
 * count to go on and records nothing. A failed write is only logged: the
 * attempt's own failure is what the caller reports.
 */
function recordFailedAttemptEffect(
  supabase: SupabaseClient<Database>,
  analysisId: number,
  analysis: { sync_attempts: number } | null,
  backoffMaxSeconds: number,
) {
  if (!analysis) {
    return Effect.void
  }
  return Effect.gen(function* () {
    const delayMs = Math.min(
      SYNC_BACKOFF_BASE_MS * 2 ** analysis.sync_attempts,
      backoffMaxSeconds * 1000,
    )
    const nextSyncAt = new Date(Date.now() + delayMs).toISOString()
    const failedAttempt: Database['galaxy']['Tables']['analyses']['Update'] = {
      sync_attempts: analysis.sync_attempts + 1,
      last_sync_error_at: new Date().toISOString(),
      next_sync_at: nextSyncAt,
    }
    const { error } = yield* Effect.tryPromise({
      try: () =>
        supabase
          .schema('galaxy')
          .from('analyses')
          .update(failedAttempt)
          .eq('id', analysisId),
      catch: dbError =>
        new SyncAnalysisError({ message: `Failed to record sync attempt: ${dbError}` }),
    })
    // A PostgREST update answers in-band, so the error field is the
    // failure, not a throw — the clear reads it for the same reason.
    if (error) {
      return yield* Effect.fail(
        new SyncAnalysisError({ message: `Failed to record sync attempt: ${error.message}` }),
      )
    }
  }).pipe(
    Effect.catch(dbError =>
      Effect.logError('failed to record sync attempt', { message: dbError.message }),
    ),
  )
}

export function syncAnalysisEffect(
  analysisId: number,
  ownerId: string,
  supabase: SupabaseClient<Database>,
  galaxyLayer: Layer.Layer<bt.GalaxyFetch>,
  syncConfig: SyncConfig,
) {
  let currentAnalysis: { sync_attempts: number } | null = null
  /**
   * When this attempt took the lock — `acquire_sync_lock`'s `locked_at`,
   * the raw PostgREST string from the database's clock (#238): the bound
   * the request clear compares against, so a request made during the sync —
   * after this moment — survives it and the next run reads it. `null` until
   * the lock is held, which is also what keeps a lock-not-acquired run from
   * clearing anything. It never passes through `Date`: microseconds are
   * what make the token match the row.
   */
  let attemptStartedAt: string | null = null
  /**
   * The lock is a scoped resource (#238): `Effect.acquireRelease` runs the
   * acquisition uninterruptibly and registers the release with it, so an
   * interruption — the per-analysis timeout, a shutdown — cannot land between
   * taking the lock and registering its release, which leaked the lock for
   * its whole lease. A lock held elsewhere fails as `SyncLockHeld`, so the
   * task counts the analysis as skipped rather than synced.
   */
  const lock = Effect.acquireRelease(
    acquireSyncLock(supabase, analysisId, syncConfig.lockTtlSeconds).pipe(
      Effect.flatMap((lockedAt) => {
        if (lockedAt !== null) {
          return Effect.succeed(lockedAt)
        }
        // The skip the sync contract's audit trail asks for (R8 of the
        // !255 first review): a held lock is the one reason an analysis
        // goes untouched without a failure, so evlog must name it.
        return Effect.logDebug('sync lock held, skipping analysis', { analysisId: String(analysisId) }).pipe(
          Effect.andThen(Effect.fail(new SyncLockHeld({ analysisId: String(analysisId) }))),
        )
      }),
    ),
    (lockedAt, _exit) =>
      releaseSyncLock(supabase, analysisId, lockedAt).pipe(
        Effect.catch(error =>
          Effect.logError('failed to release sync lock', { message: error.message }),
        ),
      ),
  )

  return Effect.gen(function* () {
    yield* Effect.logDebug('starting analysis')
    const lockedAt = yield* lock
    // One run is one attempt (#238), so the attempt's own `locked_at` is
    // the run's bound: a request made during the sync — after this moment —
    // survives it, and the next run reads it. Both `locked_at` and
    // `sync_requested_at` are stamped by the database's clock, so no
    // app-server skew can blur the "made during the sync" boundary (R7).
    attemptStartedAt = lockedAt
    yield* Effect.logDebug('lock acquired', { lockedAt })

    const { data: analysis, error: analysisError } = yield* Effect.tryPromise({
      try: () =>
        supabase
          .schema('galaxy')
          .from('analyses')
          .select('id, state, galaxy_id, history_id, owner_id, sync_attempts')
          .eq('id', analysisId)
          .single(),
      catch: error =>
        new SyncAnalysisError({ message: `Failed to fetch analysis: ${error}` }),
    })

    if (analysisError || !analysis) {
      return yield* Effect.fail(
        new SyncAnalysisError({ message: `Analysis ${analysisId} not found` }),
      )
    }
    currentAnalysis = analysis

    if (analysis.owner_id !== ownerId) {
      yield* Effect.logError('ownership mismatch', { analysisId, ownerId })
      return yield* Effect.fail(new SyncAnalysisError({ message: 'Ownership mismatch' }))
    }

    yield* Effect.logDebug('fetching invocation', { galaxyInvocationId: analysis.galaxy_id })
    const invocation = yield* fetchInvocationEffect(analysis.galaxy_id, galaxyLayer, 'invocation')

    yield* Effect.logDebug('invocation state', { state: invocation.state, steps: invocation.steps?.length ?? 0 })
    let effectiveState = invocation.state
    let isTerminal = isInvocationTerminalState(invocation.state)
    let followUpAt: number | null = null

    if (!isTerminal) {
      const jobsSummary = yield* bt
        .getInvocationJobsSummaryEffect(analysis.galaxy_id)
        .pipe(
          bt.toGalaxyServiceUnavailable,
          Effect.provide(galaxyLayer),
          Effect.mapError(
            error =>
              new SyncAnalysisError({
                message: `Failed to fetch invocation jobs summary: ${error instanceof Error ? error.message : String(error)}`,
                cause: error,
              }),
          ),
        )
      const derivedOutcome = deriveInvocationOutcomeFromJobsSummary(jobsSummary)
      yield* Effect.logDebug('derived outcome from jobs summary', { derivedOutcome })
      if (derivedOutcome) {
        effectiveState = derivedOutcome === 'success' ? 'completed' : derivedOutcome === 'error' ? 'failed' : 'cancelled'
        isTerminal = true
      }
      // Galaxy is still scheduling the invocation, so the summary cannot
      // settle its outcome, yet every job it has made has finished: what
      // Galaxy does next — schedule a step, end the invocation — touches no
      // job the next event would name, and 26.1 announces no end (#308).
      else if (hasEveryJobFinished(jobsSummary)) {
        followUpAt = (yield* Clock.currentTimeMillis) + SYNC_FOLLOW_UP_DELAY_MS
        yield* Effect.logDebug('every job finished, invocation not: follow-up scheduled', {
          state: invocation.state,
        })
      }
    }

    // While Galaxy events flow, an event or the follow-up brings an
    // unfinished analysis's next sync forward, so the schedule reads it
    // again only after the safety net (#311, ADR 0012). Read as the attempt
    // writes: a connection that drops later is the task's to catch, which
    // takes such an analysis up at the next tick while events are not
    // connected.
    const nextSyncAt = followUpAt !== null
      ? followUpAt
      : !isTerminal && galaxyEventsState.status === 'connected'
          ? (yield* Clock.currentTimeMillis) + syncConfig.safetyNetSeconds * 1000
          : null

    const stderr
      = isTerminal && effectiveState === 'failed'
        ? yield* getAnalysisStderrEffect(supabase, analysisId, ownerId)
        : null

    const { error: updateAnalysisError } = yield* Effect.tryPromise({
      try: () =>
        supabase
          .schema('galaxy')
          .from('analyses')
          .update({
            state: effectiveState,
            invocation: invocation as any,
            is_sync: false,
            stderr,
            sync_attempts: 0,
            last_sync_error_at: null,
            // A failure later in this attempt overwrites it with the
            // backoff, which neither a follow-up nor the safety net
            // shortens.
            next_sync_at: nextSyncAt === null ? null : new Date(nextSyncAt).toISOString(),
          })
          .eq('id', analysisId),
      catch: error =>
        new SyncAnalysisError({ message: `Failed to update analysis state: ${error}` }),
    })

    if (updateAnalysisError) {
      return yield* Effect.fail(
        new SyncAnalysisError({ message: `Failed to update analysis state: ${updateAnalysisError.message}` }),
      )
    }
    yield* Effect.logInfo('updated state', { state: effectiveState })

    if (isTerminal) {
      yield* updateAnalysisMonitoringOutcome(
        supabase,
        analysis.galaxy_id,
        ownerId,
        effectiveState,
        stderr,
      )
    }

    // The inputs' datasets, before any job (#291): their metadata and state
    // as Galaxy reports them. An input already terminal is not read again.
    yield* syncInputDatasetsEffect(analysisId, analysis.history_id, supabase, galaxyLayer)

    // Read once, before the loop: a mapped step asks after one job per
    // element, and a row-by-row lookup would only move #106's N+1 from
    // Galaxy to Postgres.
    const recordedJobs = yield* selectRecordedJobsEffect(supabase, analysisId)
    let skipped = 0

    // Seeded with the analysis's own invocation, so a subworkflow's naming
    // it back could not send the walk round in a circle (#119).
    const walkedInvocations = new Set<string>([analysis.galaxy_id])

    /**
     * Record one job of a step under `stepId` and answer its row id.
     *
     * The invocation has already told us this job's state and update time,
     * so a job that matches what we recorded has nothing to write and costs
     * no `GET /api/jobs/{id}` (#106). Its row id still stands in for what
     * the fetch would have returned.
     */
    const recordStepJob = (stepId: number, { galaxyJobId, reported }: StepGalaxyJob) =>
      Effect.gen(function* () {
        const unchanged = unchangedRecordedJob(recordedJobs.get(galaxyJobId), reported)
        if (unchanged) {
          skipped++
          return unchanged.id
        }
        return yield* syncJobEffect(
          galaxyJobId,
          stepId,
          analysisId,
          ownerId,
          supabase,
          galaxyLayer,
        )
      })

    for (const step of invocation.steps || []) {
      const jobDbIds: number[] = []
      for (const stepJob of stepGalaxyJobs(step)) {
        // every job of a mapped step belongs to the one step, so they all
        // carry its `order_index`; `jobs.step_id` bears no constraint
        jobDbIds.push(yield* recordStepJob(step.order_index, stepJob))
      }

      // A subworkflow's jobs are recorded against the **outer** step's
      // `order_index`, never their own. A nested step's index is 0, 1, 2…
      // like any other, so a nested job written under it would be
      // indistinguishable from the outer step at that index. Under the
      // outer index they cannot be confused with an outer step's own job
      // either: a subworkflow step runs none, so every row at a subworkflow
      // step's index came from inside it (#119).
      //
      // Deliberately kept out of `jobDbIds`: the output sync below takes the
      // step's own single job, and a subworkflow step has none. Attaching an
      // outer labelled output to whichever nested job happened to be alone
      // would be an arbitrary choice that a second nested job silently
      // reverses.
      if (step.subworkflow_invocation_id) {
        const nestedJobs = yield* subworkflowGalaxyJobsEffect(
          step.subworkflow_invocation_id,
          galaxyLayer,
          walkedInvocations,
        )
        for (const nestedJob of nestedJobs) {
          yield* recordStepJob(step.order_index, nestedJob)
        }
      }

      // `analysis_outputs.job_id` names a single job, and the invocation's
      // `outputs` map holds only the workflow's labelled dataset outputs — a
      // mapped step's output is a collection and appears under
      // `output_collections`, which this sync does not read. So a step with
      // more than one job has nothing here to attach, and attaching the same
      // dataset to each of its jobs would write one row and re-upload the
      // file once per element.
      if (jobDbIds.length !== 1) {
        continue
      }
      const outputs = Object.values(invocation.outputs || {}).filter(
        output => output.workflow_step_id === step.workflow_step_id,
      )
      for (const output of outputs) {
        yield* syncOutputDatasetEffect(
          output.id,
          analysisId,
          analysis.history_id,
          jobDbIds[0]!,
          ownerId,
          supabase,
          galaxyLayer,
        )
      }
    }

    if (skipped > 0) {
      yield* Effect.logDebug('unchanged jobs left unfetched', { skipped })
    }

    const { error: historyError } = yield* Effect.tryPromise({
      try: () =>
        supabase
          .schema('galaxy')
          .from('histories')
          .update({
            state: isTerminal ? 'ok' : 'running',
            is_sync: isTerminal,
          })
          .eq('id', analysis.history_id),
      catch: error =>
        new SyncAnalysisError({ message: `Failed to update history state: ${error}` }),
    })

    if (historyError) {
      return yield* Effect.fail(
        new SyncAnalysisError({ message: `Failed to update history state: ${historyError.message}` }),
      )
    }

    yield* Effect.logInfo('history state updated', {
      historyId: analysis.history_id,
      state: isTerminal ? 'ok' : 'running',
      isSync: isTerminal,
    })

    // The mark is the attempt's last sync-state write (#262). An attempt
    // stopped anywhere before it — a failure, a crash, the shutdown's
    // interruption, which writes nothing — leaves the row unsynced, so the
    // next run takes it up again rather than leaving an ended analysis
    // with its jobs, outputs or history unwritten.
    if (isTerminal) {
      const { error: markError } = yield* Effect.tryPromise({
        try: () =>
          supabase
            .schema('galaxy')
            .from('analyses')
            .update({ is_sync: true })
            .eq('id', analysisId),
        catch: error =>
          new SyncAnalysisError({ message: `Failed to mark analysis synced: ${error}` }),
      })

      if (markError) {
        return yield* Effect.fail(
          new SyncAnalysisError({ message: `Failed to mark analysis synced: ${markError.message}` }),
        )
      }
      yield* Effect.logInfo('marked synced')
    }

    const result: SyncAttemptResult = { followUpAt }
    return result
  }).pipe(
    Effect.annotateLogs({
      analysisId: String(analysisId),
      ownerId,
      galaxyInvocationId: null,
      historyId: null,
      jobId: null,
      datasetId: null,
    }),
    // One analysis gets `analysisTimeoutSeconds`, and no more: a Galaxy
    // that never answers cannot hold up the whole run (#238). The scope
    // wraps the timeout, so a timeout failure unwinds through the scope —
    // the lock's finalizer runs — before it surfaces below, and the
    // analysis counts as a failed attempt: a backoff is saved, and the
    // sync request is spent.
    Effect.timeout(Duration.seconds(syncConfig.analysisTimeoutSeconds)),
    Effect.scoped,
    // A failed attempt — a typed failure or a crash — records the failed
    // attempt, then spends the request it was asked for (#237, #240), and
    // fails on with its cause unchanged. A crash is a failed attempt like
    // any other (R4 of the !263 review): the state write before the job
    // loop has already reset the counter, so a crash that saved nothing
    // would leave the analysis due on every tick without end. An
    // interruption — the server's shutdown — is not an attempt that
    // failed: it writes nothing, and the request stays for the next run.
    // None of them leaves the row marked synced, since the mark is a
    // successful attempt's last sync-state write (#262).
    Effect.tapCauseIf(
      cause => !Cause.hasInterruptsOnly(cause),
      () => recordFailedAttemptEffect(supabase, analysisId, currentAnalysis, syncConfig.backoffMaxSeconds).pipe(
        Effect.andThen(clearSyncRequestEffect(supabase, analysisId, attemptStartedAt)),
      ),
    ),
    // An attempt has finished in success, so the request it was asked for
    // is spent (#237).
    Effect.tap(() => clearSyncRequestEffect(supabase, analysisId, attemptStartedAt)),
  )
}
