import type { SupabaseClient } from '@supabase/supabase-js'
import type { Database } from '../../../../types/database'
import { Data, Effect } from 'effect'

// Sync trace fields: see docs/LOGGING-SPEC.md ## Sync trace field allowlist

export class SyncLockError extends Data.TaggedError('SyncLockError')<{
  readonly message: string
}> {}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Takes the analysis's sync lock, answering the lock's `locked_at` — stamped
 * by the database's clock, in the same statement that took the lock — or null
 * when the lock was already held (#237, R7).
 *
 * The timestamp is the sync request clear's bound: it comes from the same
 * clock that writes `sync_requested_at`, so no app-server skew can blur the
 * "made during the sync" boundary.
 */
export function acquireSyncLock(
  supabase: SupabaseClient<Database>,
  analysisId: number,
  ttlSeconds: number,
): Effect.Effect<Date | null, SyncLockError, never> {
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

    // PostgREST hands a timestamptz back as an ISO string; null means the
    // lock was held and not acquired.
    if (data === null) {
      return null
    }
    return new Date(data)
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

export function releaseSyncLock(
  supabase: SupabaseClient<Database>,
  analysisId: number,
): Effect.Effect<void, SyncLockError, never> {
  return Effect.gen(function* () {
    yield* Effect.logDebug('releasing sync lock', { analysisId })
    const { error } = yield* Effect.tryPromise({
      try: () => supabase.schema('galaxy').from('sync_locks').delete().eq('analysis_id', analysisId),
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
