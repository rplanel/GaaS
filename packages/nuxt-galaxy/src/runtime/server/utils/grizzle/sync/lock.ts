import type { SupabaseClient } from '@supabase/supabase-js'
import type { Database } from '../../../../types/database'
import { Data, Effect } from 'effect'

// Sync trace fields: see docs/LOGGING-SPEC.md ## Sync trace field allowlist

export class SyncLockError extends Data.TaggedError('SyncLockError')<{
  readonly message: string
}> {}

/**
 * Another sync holds the analysis's lock (#238). A typed error rather than a
 * quiet success, so the task can count the analysis as skipped instead of
 * syncing it — and so nothing downstream mistakes a held lock for a failure
 * that needs a backoff.
 */
export class SyncLockHeld extends Data.TaggedError('SyncLockHeld')<{
  readonly analysisId: string
}> {}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Takes the analysis's sync lock, answering the lock's `locked_at` — stamped
 * by the database's clock, in the same statement that took the lock — or null
 * when the lock was already held (#237, R7).
 *
 * The token is PostgREST's raw string, microseconds included (#238): it is
 * what the release deletes by, so it must never pass through `Date`, which
 * keeps only milliseconds and would no longer match the row.
 *
 * The timestamp is also the sync request clear's bound: it comes from the
 * same clock that writes `sync_requested_at`, so no app-server skew can blur
 * the "made during the sync" boundary.
 */
export function acquireSyncLock(
  supabase: SupabaseClient<Database>,
  analysisId: number,
  ttlSeconds: number,
): Effect.Effect<string | null, SyncLockError, never> {
  return Effect.gen(function* () {
    yield* Effect.logDebug('acquiring sync lock', { analysisId, ttlSeconds })

    const { data, error } = yield* Effect.tryPromise(() =>
      supabase.schema('galaxy').rpc('acquire_sync_lock', {
        p_analysis_id: analysisId,
        p_ttl_seconds: ttlSeconds,
      }),
    ).pipe(
      Effect.tapError(error => Effect.logError('acquire sync lock failed', { message: getErrorMessage(error) })),
      Effect.mapError(_error => new SyncLockError({ message: 'Failed to acquire sync lock' })),
    )

    if (error) {
      yield* Effect.logError('acquire sync lock failed', { message: error.message })
      return yield* Effect.fail(
        new SyncLockError({ message: 'Failed to acquire sync lock' }),
      )
    }

    // PostgREST hands a timestamptz back as an ISO string, microseconds
    // included; null means the lock was held and not acquired. The string
    // is kept raw: it is the release's token and the request clear's bound,
    // and a `Date` would keep only its milliseconds.
    if (data === null) {
      return null
    }
    return data
  }).pipe(
    Effect.annotateLogs({
      analysisId: String(analysisId),
      ownerId: null,
      galaxyInvocationId: null,
      historyId: null,
      jobId: null,
      datasetId: null,
    }),
  )
}

/**
 * Releases the lock the token names (#238): the row is deleted by
 * `analysis_id` **and** `locked_at`, so a sync that outlived its lease
 * deletes nothing — by then another sync holds a row with a later
 * `locked_at`. The token is the raw PostgREST string `acquireSyncLock`
 * answered, never a `Date`, whose millisecond rounding would not match.
 */
export function releaseSyncLock(
  supabase: SupabaseClient<Database>,
  analysisId: number,
  lockedAt: string,
): Effect.Effect<void, SyncLockError, never> {
  return Effect.gen(function* () {
    yield* Effect.logDebug('releasing sync lock', { analysisId, lockedAt })
    const { error } = yield* Effect.tryPromise({
      try: () =>
        supabase
          .schema('galaxy')
          .from('sync_locks')
          .delete()
          .eq('analysis_id', analysisId)
          .eq('locked_at', lockedAt),
      catch: error => new SyncLockError({ message: `Failed to release sync lock: ${error instanceof Error ? error.message : String(error)}` }),
    })

    if (error) {
      return yield* Effect.fail(new SyncLockError({ message: `Failed to release sync lock: ${error.message}` }))
    }
  }).pipe(
    Effect.annotateLogs({
      analysisId: String(analysisId),
      ownerId: null,
      galaxyInvocationId: null,
      historyId: null,
      jobId: null,
      datasetId: null,
    }),
  )
}
