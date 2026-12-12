import type * as bt from 'blendtype'
import type { Layer } from 'effect'
import { useRuntimeConfig } from '#imports'
import { Effect } from 'effect'
import { createRequestLogger } from 'evlog'
import { defineTask, runTask } from 'nitropack/runtime/task'
import { runTaskEffect } from '../../utils/evlog-effect'
import { useSyncGalaxyLayer } from '../../utils/galaxy'
import { galaxyEventsState } from '../../utils/galaxyEventsState'
import { createServiceRoleSupabaseClient } from '../../utils/grizzle/supabase'
import { SYNC_BACKOFF_BASE_MS, SYNC_SAFETY_NET_MAX_SECONDS, syncAnalysisEffect } from '../../utils/grizzle/sync/analysis'
import { SyncLockHeld } from '../../utils/grizzle/sync/lock'
import { UNFINISHED_INVOCATION_STATES } from '../../utils/grizzle/sync/unfinished'
import { registerTaskRun, scheduleTaskWake } from '../../utils/taskRunRegistry'

// Sync trace fields: see docs/LOGGING-SPEC.md ## Sync trace field allowlist

// This scheduled task is the sole mutator of Galaxy sync state.
// On-demand sync requests must enqueue `galaxy:sync-analyses` via runTask
// rather than invoking syncAnalysisEffect directly, so lock semantics and
// logging remain centralized here.

/** The result every path of one run answers, in the shape the task event writes. */
interface SyncTaskResult {
  synced: number
  failed: number
  skipped: number
  errors: { analysisId: number | null, message: string }[]
}

/**
 * The instant up to which the batch has run for every tick of the schedule,
 * in epoch milliseconds, or null before the first batch run (#308). Nitro
 * folds a tick that fires while a run is in flight into that run and drops
 * it. A batch run is the batch such a tick would have run, so it covers
 * every tick up to its end (R18 of the !298 fifth review): a run that takes
 * the batch up sets this to its start, and to its end once it answers its
 * result. One that crashes or is interrupted keeps its start: it may not
 * have reached the analyses a tick folded into it would have synced. A tick
 * folded into a woken run narrowed to its follow-ups ran no batch, so a
 * woken run takes the batch up, and a chain's last one wakes a catch-up,
 * when the schedule has fallen due since this instant.
 */
let batchCoveredUntil: number | null = null

/**
 * When the schedule last fell due at or before `now`, in epoch
 * milliseconds. The schedule in `src/module.ts`, every 30 s, fires on
 * the :00 and :30 of every minute, the grid of `SYNC_BACKOFF_BASE_MS`, so a
 * batch that covers the ticks only up to before this instant is one tick
 * behind it, whenever its run started: a batch this task starts to make up
 * a tick starts off that grid, and the next tick then comes less than a
 * tick after it (R14 of the !298 fourth review).
 */
function lastTickAt(now: number): number {
  return Math.floor(now / SYNC_BACKOFF_BASE_MS) * SYNC_BACKOFF_BASE_MS
}

/** Whether the schedule has fallen due since the batch last covered it. */
function batchOverdueAt(now: number): boolean {
  return batchCoveredUntil === null || batchCoveredUntil < lastTickAt(now)
}

/**
 * The analyses a completion follow-up's wake-up names (#308), or null when
 * the payload names none. A payload is untyped, so anything but a positive
 * integer is dropped, and a list that names nothing names no follow-up: it
 * never widens to the whole batch on its own.
 */
function followUpIdsOf(payload: unknown): number[] | null {
  const ids = (payload as { analysisIds?: unknown } | undefined)?.analysisIds
  if (ids === undefined) {
    return null
  }
  return Array.isArray(ids)
    ? ids.filter((id): id is number => Number.isInteger(id) && id > 0)
    : []
}

export default defineTask({
  meta: {
    name: 'galaxy:sync-analyses',
    description: 'Sync pending Galaxy analyses to Supabase',
  },
  run: async ({ payload }) => {
    const taskLog = createRequestLogger({
      operation: 'galaxy:sync-analyses',
      requestId: crypto.randomUUID(),
    } as Parameters<typeof createRequestLogger>[0])

    const start = Date.now()
    const syncConfig = useRuntimeConfig().galaxy.sync

    // Setup already refused a `syncAnalysisTimeoutSeconds` not below the
    // lease, but `NUXT_GALAXY_SYNC_*` can override both at runtime, and a
    // sync that outlived its lease would release a lock another sync now
    // holds — so the run refuses to start rather than sync past its lease
    // (#238).
    if (!(syncConfig.analysisTimeoutSeconds < syncConfig.lockTtlSeconds)) {
      const message = `Refusing to run: syncAnalysisTimeoutSeconds (${syncConfig.analysisTimeoutSeconds}s) is not below syncLockTtlSeconds (${syncConfig.lockTtlSeconds}s)`
      taskLog.error(message, {
        lockTtlSeconds: syncConfig.lockTtlSeconds,
        analysisTimeoutSeconds: syncConfig.analysisTimeoutSeconds,
      })
      const result: SyncTaskResult = { synced: 0, failed: 0, skipped: 0, errors: [{ analysisId: null, message }] }
      taskLog.emit({ status: 500, ...result, durationMs: Date.now() - start, ...galaxyEventsState.take() })
      return { result }
    }

    // Setup also refused a non-positive time limit, but the same runtime
    // override can bring one back. Effect reads a duration of zero or less
    // as zero, so a `NUXT_GALAXY_SYNC_*` override of `0` — and a `NaN`
    // with it, which fails the check below on its own — would fail every
    // call and every analysis at once and save a backoff on each tick
    // (#238).
    if (!(syncConfig.callTimeoutSeconds > 0 && syncConfig.analysisTimeoutSeconds > 0)) {
      const message = `Refusing to run: syncCallTimeoutSeconds (${syncConfig.callTimeoutSeconds}s) and syncAnalysisTimeoutSeconds (${syncConfig.analysisTimeoutSeconds}s) must both be positive`
      taskLog.error(message, {
        callTimeoutSeconds: syncConfig.callTimeoutSeconds,
        analysisTimeoutSeconds: syncConfig.analysisTimeoutSeconds,
      })
      const result: SyncTaskResult = { synced: 0, failed: 0, skipped: 0, errors: [{ analysisId: null, message }] }
      taskLog.emit({ status: 500, ...result, durationMs: Date.now() - start, ...galaxyEventsState.take() })
      return { result }
    }

    // Setup also refused a backoff cap below one tick, but the same
    // override can bring one back — or hand the task a value Nitro's
    // `destr` did not coerce, like `'10m'`, which makes the delay `NaN`:
    // the failure handler's own `toISOString` would throw, so a failing
    // analysis would save no backoff and never spend its request. A small
    // cap caps nothing, which is the bug #240 fixes. The run refuses to
    // start instead (#240).
    if (!(Number.isFinite(syncConfig.backoffMaxSeconds) && syncConfig.backoffMaxSeconds * 1000 >= SYNC_BACKOFF_BASE_MS)) {
      const message = `Refusing to run: syncBackoffMaxSeconds (${syncConfig.backoffMaxSeconds}s) must be finite and at least one tick of the sync schedule (${SYNC_BACKOFF_BASE_MS / 1000}s)`
      taskLog.error(message, {
        backoffMaxSeconds: syncConfig.backoffMaxSeconds,
      })
      const result: SyncTaskResult = { synced: 0, failed: 0, skipped: 0, errors: [{ analysisId: null, message }] }
      taskLog.emit({ status: 500, ...result, durationMs: Date.now() - start, ...galaxyEventsState.take() })
      return { result }
    }

    // Setup also refused a safety net outside one tick to one day, but the
    // same override can bring one back (#311): a value that is not a
    // number, or one so long that now plus it leaves `Date`'s range, would
    // make every successful sync's own `toISOString` throw while events
    // flow, so each would fail and back off, and one below the tick slows
    // nothing. The run refuses to start instead, as for the backoff cap.
    // A comparison with `NaN` is false, so a value like `'5m'` is refused.
    if (!(syncConfig.safetyNetSeconds * 1000 >= SYNC_BACKOFF_BASE_MS && syncConfig.safetyNetSeconds <= SYNC_SAFETY_NET_MAX_SECONDS)) {
      const message = `Refusing to run: syncSafetyNetSeconds (${syncConfig.safetyNetSeconds}s) must be between one tick of the sync schedule (${SYNC_BACKOFF_BASE_MS / 1000}s) and one day (${SYNC_SAFETY_NET_MAX_SECONDS}s)`
      taskLog.error(message, {
        safetyNetSeconds: syncConfig.safetyNetSeconds,
      })
      const result: SyncTaskResult = { synced: 0, failed: 0, skipped: 0, errors: [{ analysisId: null, message }] }
      taskLog.emit({ status: 500, ...result, durationMs: Date.now() - start, ...galaxyEventsState.take() })
      return { result }
    }

    // The run's counters, hoisted out of the effect so an interrupted run
    // can still emit the counts so far (#238).
    const counts: SyncTaskResult = { synced: 0, failed: 0, skipped: 0, errors: [] }
    // The latest completion follow-up this run's syncs scheduled (#308),
    // in epoch milliseconds: the run wakes the task once, when it is due,
    // so every follow-up of the run is due by then. The wake-up syncs the
    // analyses that scheduled one and the stored requests, so a follow-up
    // chain brings the other running analyses forward only to make up a
    // tick Nitro folded into it.
    let lastFollowUpAt: number | null = null
    const followUpAnalysisIds = new Set<number>()
    // Whether this is a woken run narrowed to its follow-ups and the stored
    // requests, which a tick Nitro folds into it would not run as a batch.
    let narrowed = false
    // Whether this run takes the batch up, and so covers the ticks folded
    // into it once it answers its result.
    let tookBatchUp = false

    // The run registers with the shutdown holder, so the Nitro close can
    // interrupt it (#238). One that registers once the server is closing
    // is refused: the close that already ran would never have interrupted
    // it, so starting it would defeat the shutdown it races with.
    const controller = new AbortController()
    let resolveCompletion!: () => void
    const completion = new Promise<void>((resolve) => {
      resolveCompletion = resolve
    })
    const unregister = registerTaskRun(controller, completion)
    if (unregister === null) {
      const message = 'Refusing to run: the server is closing, so this run could not be interrupted by the shutdown'
      taskLog.error(message)
      const result: SyncTaskResult = { synced: 0, failed: 0, skipped: 0, errors: [{ analysisId: null, message }] }
      taskLog.emit({ status: 500, ...result, durationMs: Date.now() - start, ...galaxyEventsState.take() })
      return { result }
    }

    // The run's effect. It folds its own failures into a result, so only
    // an interruption or a defect escapes it to the catch below.
    const runEffect = Effect.gen(function* () {
      const analysisId = (payload as { analysisId?: number } | undefined)?.analysisId
      yield* Effect.logInfo('task started', { analysisId: analysisId ?? null })
      const supabase = yield* createServiceRoleSupabaseClient()
      // The sync's layer alone turns blendtype's per-call timeout on
      // (#238): a Galaxy that never answers cannot hold up the run.
      const galaxyLayer = useSyncGalaxyLayer(syncConfig.callTimeoutSeconds * 1000)

      const pageSize = syncConfig.batchSize

      // How many analyses of one page the run syncs at once (#239).
      // Unlike the limits above, a `NUXT_GALAXY_SYNC_CONCURRENCY` override
      // that breaks it cannot fail an analysis or sync past a lease —
      // Effect clamps anything below 1 back to one at a time — so the run
      // does not refuse over it.
      const concurrency = syncConfig.concurrency

      /**
       * One analysis's attempt, as one outcome the run counts. One run is
       * one attempt per analysis (#238): the in-run retry is gone, leaving
       * blendtype's per-call retry and the saved backoff. A lock held
       * elsewhere is a skip, not a failure — nothing was tried, so nothing
       * needs a backoff. The attempts of one page run concurrently, each
       * in its own fiber with its own lock and timeout (#239), and each
       * settles its own outcome here, so a `forEach` over them sees no
       * failure and one analysis's failure stops none of the others.
       */
      const attemptOf = (analysisId: number, ownerId: string) =>
        syncAnalysisEffect(analysisId, ownerId, supabase, galaxyLayer as Layer.Layer<bt.GalaxyFetch>, syncConfig).pipe(
          Effect.match({
            onFailure: (error): { status: 'synced' | 'failed' | 'skipped', message: string | null } =>
              error instanceof SyncLockHeld
                ? { status: 'skipped', message: null }
                : { status: 'failed', message: error?.message ?? String(error) },
            onSuccess: ({ followUpAt }) => {
              if (followUpAt !== null) {
                followUpAnalysisIds.add(analysisId)
                if (lastFollowUpAt === null || followUpAt > lastFollowUpAt) {
                  lastFollowUpAt = followUpAt
                }
              }
              return { status: 'synced' as const, message: null }
            },
          }),
          // A crash in one analysis — a defect, not a typed failure — is
          // that analysis's failure, not the run's (R2 of the !255 first
          // review): it folds like any other failed attempt, and the batch
          // goes on to the analyses still due.
          Effect.catchDefect((defect) => {
            const message = defect instanceof Error ? defect.message : String(defect)
            return Effect.succeed({ status: 'failed' as const, message: `Analysis crashed: ${message}` })
          }),
          Effect.tap((outcome) => {
            if (outcome.status !== 'failed') {
              return Effect.void
            }
            return Effect.logError('analysis failed', { analysisId, message: outcome.message })
          }),
          Effect.tap(outcome => Effect.sync(() => {
            counts[outcome.status]++
            if (outcome.status === 'failed' && outcome.message !== null) {
              counts.errors.push({ analysisId, message: outcome.message.slice(0, 500) })
            }
          })),
        )

      if (analysisId) {
        yield* Effect.logInfo('syncing single analysis', { analysisId })
        const { data, error } = yield* Effect.tryPromise(() =>
          supabase.schema('galaxy').from('analyses').select('id, owner_id').eq('id', analysisId).single(),
        )
        if (error || !data) {
          const message = error?.message ?? 'Analysis not found'
          yield* Effect.logError('analysis not found or error', { analysisId, message })
          counts.failed++
          counts.errors.push({ analysisId, message: 'Analysis not found' })
          return { ...counts, errors: [...counts.errors] }
        }
        yield* attemptOf(data.id, data.owner_id)
        return { ...counts, errors: [...counts.errors] }
      }

      // A wake-up names the analyses whose follow-ups it is for (#308): the
      // run takes up those still due by their `next_sync_at`, and every
      // analysis with a stored sync request, whose wake-up Nitro may have
      // folded into this run. An analysis an intervening run has synced
      // since holds a `null` there, or a later follow-up or backoff, so a
      // stale wake-up syncs it no more. A woken run takes the batch up
      // instead when the schedule has fallen due since the batch last
      // covered it: a tick folded into a narrowed woken run is made up by
      // the next one rather than lost (R9 of the !298 second review), and a
      // tick folded into a batch run is not made up again (R18 of the fifth
      // review). The batch takes the follow-ups up too, as due by their
      // `next_sync_at`.
      const batchStart = Date.now()
      const followUpIds = followUpIdsOf(payload)
      const batchOverdue = batchOverdueAt(batchStart)
      const narrowTo = followUpIds !== null && !batchOverdue ? followUpIds : null
      narrowed = narrowTo !== null
      if (narrowTo === null) {
        tookBatchUp = true
        batchCoveredUntil = batchStart
      }
      if (followUpIds !== null) {
        yield* Effect.logInfo(narrowTo === null
          ? 'syncing completion follow-ups with the batch, the schedule fell due since the last batch'
          : 'syncing completion follow-ups')
      }

      // Keyset paging (#239): the filter's rows leave it as they are
      // synced, so an offset would start the next page past due analyses
      // it has not read yet, and they would wait for a later run. The
      // cursor is the last `id` a page returned, and an `id` never moves:
      // the next page starts right after it.
      let afterId = 0
      let rows: Array<{ id: number, owner_id: string }> = []
      do {
        const page = yield* Effect.tryPromise(() => {
          const now = new Date().toISOString()
          const due = supabase
            .schema('galaxy')
            .from('analyses')
            .select('id, owner_id')
            // A row with a stored sync request is due whatever its
            // `is_sync`, `state` or `next_sync_at` say (#237), so
            // `sync_requested_at.not.is.null` heads both groups.
            .or(`sync_requested_at.not.is.null,is_sync.eq.false,state.in.(${UNFINISHED_INVOCATION_STATES.join(',')})`)
          // While Galaxy events are not connected, an analysis whose last
          // sync succeeded is due at every tick, as before events (#311,
          // ADR 0012): one synced while they flowed waits out the safety
          // net, and a drop or a restart brings it back at once. A backoff
          // always counts a failed attempt, so `sync_attempts.eq.0` takes
          // up no failing analysis; it also takes a pending completion
          // follow-up up at the tick, which only brings it forward.
          const eventsConnected = galaxyEventsState.status === 'connected'
          const batchDue = `sync_requested_at.not.is.null,next_sync_at.is.null,next_sync_at.lte.${now}${eventsConnected ? '' : ',sync_attempts.eq.0'}`
          return (narrowTo === null
            ? due.or(batchDue)
            // A follow-up is due by its `next_sync_at`: a `null` there is
            // the schedule's, not the wake-up's. A stored request is due
            // whatever the analysis.
            : due.or(narrowTo.length === 0
                ? 'sync_requested_at.not.is.null'
                : `sync_requested_at.not.is.null,and(id.in.(${narrowTo.join(',')}),next_sync_at.lte.${now})`))
            .gt('id', afterId)
            .order('id', { ascending: true })
            .limit(pageSize)
        })
        yield* Effect.logDebug('page query', {
          afterId,
          pageSize,
          rowCount: page.data?.length ?? 0,
          errorMessage: page.error?.message?.slice(0, 500) ?? null,
        })
        if (page.error) {
          // The counts so far are the truth of this run, whatever the page
          // query did (#238): the analyses a finished page synced stay
          // synced in the event the run emits.
          counts.errors.push({ analysisId: null, message: page.error.message.slice(0, 500) })
          return { ...counts, failed: counts.failed + 1, errors: [...counts.errors] }
        }
        rows = page.data ?? []
        yield* Effect.forEach(
          rows,
          row => attemptOf(row.id, row.owner_id),
          { concurrency, discard: true },
        )
        if (rows.length > 0) {
          afterId = rows[rows.length - 1]!.id
        }
      } while (rows.length === pageSize)

      yield* Effect.logInfo('batch finished', { synced: counts.synced, failed: counts.failed, skipped: counts.skipped })
      return { ...counts, errors: [...counts.errors] }
    }).pipe(
      Effect.tap(taskResult => Effect.logInfo('task result', taskResult)),
      Effect.catch(error =>
        Effect.logError('task error', { message: String(error).slice(0, 500) }).pipe(
          Effect.as({ synced: 0, failed: 1, skipped: 0, errors: [{ analysisId: null, message: String(error).slice(0, 500) }] }),
        ),
      ),
    )

    try {
      const result = await runTaskEffect(taskLog, runEffect, { signal: controller.signal })

      // A batch run that answered its result covers every tick folded into
      // it (R18 of the !298 fifth review). Its effect folds its own
      // failures, a page query's included, into that result; only a crash
      // or the shutdown's interruption skips this, leaving its start.
      if (tookBatchUp) {
        batchCoveredUntil = Date.now()
      }

      const durationMs = Date.now() - start
      taskLog.emit({
        status: result.failed > 0 ? 500 : 200,
        synced: result.synced,
        failed: result.failed,
        skipped: result.skipped,
        durationMs,
        errors: result.errors,
        // Where Galaxy events stand, and the Sync requests they made since
        // the last run (#309)
        ...galaxyEventsState.take(),
      })
      return { result }
    }
    catch (error) {
      // The run did not answer a result: either the shutdown interrupted it
      // (#238) — the effect unwound through its finalizers, a held sync lock
      // released on the way — or a run-level defect escaped it. The event
      // the sync contract promises is always written (R2 of the !255 first
      // review): the counts the run reached, named interrupted when it was
      // the shutdown that cut it short. The error is rethrown: the task
      // runner renders the failure, and every analysis the run did not
      // reach stays for the next run.
      //
      // The crash's message is the error's own, never its `String()`,
      // which names the error's class and, for the `FiberFailure` Effect v3
      // rejected with, rendered `Cause.pretty`: a stack trace with server
      // file paths (R11 of the !255 second review), which the logging spec
      // forbids in an event.
      const interrupted = controller.signal.aborted
      const crashMessage = error instanceof Error ? error.message : String(error)
      taskLog.emit({
        status: 500,
        ...(interrupted ? { interrupted: true } : {}),
        synced: counts.synced,
        failed: counts.failed,
        skipped: counts.skipped,
        durationMs: Date.now() - start,
        errors: [
          ...counts.errors,
          {
            analysisId: null,
            message: interrupted ? 'Interrupted by shutdown' : `Task crashed: ${crashMessage.slice(0, 400)}`,
          },
        ],
        ...galaxyEventsState.take(),
      })
      throw error
    }
    finally {
      // The follow-ups this run scheduled are written to their rows'
      // `next_sync_at`, so the next tick takes them up whatever happens to
      // the wake-up: it only brings them forward (#308). It wakes a run for
      // those analyses, which takes them up if still due; the wake-up waits
      // for the runs in flight first, since Nitro would fold it into one
      // and drop its payload, and the registry holds the next wake-up back
      // until the run this one starts has settled. A tick that starts in
      // between can still take the wake-up's place: its batch takes the
      // follow-ups up as due anyway.
      if (lastFollowUpAt !== null) {
        const analysisIds = [...followUpAnalysisIds]
        // A woken run that crashes or is interrupted rejects here, and has
        // already emitted its own event saying so.
        scheduleTaskWake(Math.max(0, lastFollowUpAt - Date.now()), () =>
          runTask('galaxy:sync-analyses', { payload: { analysisIds } }).catch(() => {}))
      }
      // A narrowed run that schedules no follow-up ends its chain, so no
      // later woken run would make up a tick Nitro folded into it (R14 of
      // the !298 third review). When the schedule has fallen due since the
      // batch last covered it, by its end, that tick ran no batch, so it
      // wakes the task at once, naming no analysis: that run takes the
      // batch up while it is still overdue, and only the stored requests
      // when a tick has started a batch in between. Only a narrowed run: a
      // batch run that answered its result covers every tick up to its end
      // (R15 of the fourth review, R18 of the fifth), and one that crashed
      // or was interrupted leaves a folded tick to the next woken run or
      // tick, as a crashed tick's run always has.
      else if (narrowed && batchOverdueAt(Date.now())) {
        scheduleTaskWake(0, () =>
          runTask('galaxy:sync-analyses', { payload: { analysisIds: [] } }).catch(() => {}))
      }
      // What the shutdown holder waited on (#238): settled in every exit,
      // so `interruptTaskRuns` never waits out its cap for this run.
      resolveCompletion()
      unregister()
    }
  },
})
