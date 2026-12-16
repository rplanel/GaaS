import type { SupabaseClient } from '@supabase/supabase-js'
import type { Sql, TransactionSql } from 'postgres'
import type { Database } from '../../../src/runtime/types/database'
import { randomUUID } from 'node:crypto'

/**
 * The version pairing a local Supabase stack can silently enter, and the
 * probe that names it (#351).
 *
 * The storage guard: a trigger on `storage.objects` rejects every `DELETE`
 * on the storage tables unless the session sets
 * `storage.allow_delete_query = 'true'`. A recent storage-api sets that
 * flag itself, so its deletes go through; an older one never sets it, and
 * every delete through the Storage API fails — surfaced by supabase-js as
 * "new row violates row-level security policy", which reads as an RLS bug
 * and is not: the API's own service-role connection is not being denied,
 * the guard is rejecting the statement. The guard lives in the database
 * volume (it arrives with the storage schema once any recent storage-api
 * has run against it), while the storage-api image is whatever the stack
 * was last started with — so one container recreation can pair an old
 * storage-api with a guarded volume, and one can fix it again.
 *
 * The probe is version-blind: it looks for the guard's behaviour, not for
 * a storage-api version number. A delete trigger on `storage.objects`
 * says the volume carries the guard; a delete through the Storage API
 * says whether the running storage-api sets the flag. Both pointing the
 * wrong way is the broken pairing.
 */

/** The bucket the suite's probes and the product code share. */
export const ANALYSIS_FILES_BUCKET = 'analysis_files'

/**
 * The relation the storage guard lives on, and the one the run's guard
 * query asks about. A parameter to `storageDeleteGuardPresent` rather
 * than a name the query hardcodes, so the query's test can prove it
 * against tables it raises itself — whether `storage.objects` carries
 * the guard belongs to the volume's history, whichever storage-api last
 * ran against it, not to the code under test, and a hardcoded name would
 * leave the query's negative case unreachable by any test.
 */
export const GUARDED_RELATION = 'storage.objects'

/**
 * Whether the given relation carries a delete guard: any trigger that is
 * not internal and fires on DELETE of it. Reading the catalogue rather
 * than attempting a delete keeps the probe free of statement- versus
 * row-level differences between guard versions.
 *
 * Both conjuncts matter. A foreign key with ON DELETE CASCADE puts
 * internal RI triggers (tgtype 9) on the referenced table — GaaS's own
 * foreign keys from `galaxy.datasets` and `galaxy.uploaded_datasets` to
 * `storage.objects` leave them there — and a table can carry a
 * non-internal trigger that fires on everything but DELETE, such as the
 * real volume's `update_objects_updated_at` (tgtype 19). Neither is a
 * guard. The relation is a parameter — `GUARDED_RELATION` for the run,
 * tables the test raises for its own test of this query. The connection
 * may be a plain one or a transaction's: the test for this query reads
 * it inside the transaction that raised the trigger it looks for.
 */
export async function storageDeleteGuardPresent(sql: Sql | TransactionSql, relation: string): Promise<boolean> {
  const [row] = await sql`
    select exists (
      select 1 from pg_trigger
      where tgrelid = ${relation}::regclass
        and not tgisinternal
        and (tgtype & 8) <> 0
    ) as present`
  return row!.present
}

/**
 * Whether the run probes the Storage API at all: the volume carries the
 * guard, and a service key exists to send the probe with. A volume
 * without the guard deletes fine on any storage-api, so the pairing
 * cannot be broken there and a probe would say nothing; without a
 * service key the probe cannot be sent, and the database tests fail with
 * their own missing-key error when they need one. A type predicate, so
 * the caller that goes on to probe hands the resolved key to
 * `createServiceRoleClient` without an assertion.
 */
export function shouldProbePairing(guardPresent: boolean, serviceKey: string | undefined): serviceKey is string {
  return guardPresent && serviceKey !== undefined
}

/**
 * Whether a failed Storage-API delete is the guard's doing. The broken
 * pairing answers with the statement rejection translated by supabase-js;
 * the guard's own message is the trigger's, so both shapes are accepted.
 * The error's class has changed across supabase-js versions, so anything
 * carrying such a message counts — an object with a string `message` as
 * much as an Error. An unrelated failure — a missing bucket, a network
 * error — never matches, and is left to the tests to report their own way.
 */
export function isStorageGuardRejection(error: unknown): boolean {
  const message = error instanceof Error
    ? error.message
    : typeof error === 'object' && error !== null && 'message' in error && typeof error.message === 'string'
      ? error.message
      : undefined
  if (message === undefined)
    return false
  return /row-level security/i.test(message)
    || /direct deletion from storage tables/i.test(message)
}

/**
 * What the suite raises when the probe finds the broken pairing. Names the
 * pairing, says it is not RLS, and gives the refresh — the same commands
 * the get-started guide's "When the Storage API refuses to delete" section
 * carries, which keeps the db volume and its data. The refresh heals the
 * pairing whenever the CLI that starts the stack bundles a storage-api
 * that sets the flag — as this workspace's catalog does — so the upgrade
 * is the fallback for a stack a CLI predating the flag started, and the
 * message says what to check, not a version threshold: CLIs from 2.80.0
 * on already bundle a storage-api past the guard, and naming the catalog's
 * version would misdiagnose them.
 */
export function storagePairingMessage(): string {
  return [
    'The database tests cannot delete through this Supabase stack\'s Storage API.',
    '',
    'This stack pairs a storage-api that predates the `storage.allow_delete_query` flag',
    'with a database volume that carries the storage.objects delete guard. The guard rejects',
    'every DELETE on the storage tables unless the session sets the flag, and only a recent',
    'storage-api sets it itself. This is a version pairing, not an RLS bug: nothing is wrong',
    'with the policies or the code under test.',
    '',
    'Refresh the stack — the database volume and its data are kept:',
    '',
    '  pnpm supabase:stop',
    '  pnpm supabase:start',
    '',
    'If the pairing comes back, the stack was last started by a CLI whose storage-api',
    'predates the flag: start it with this checkout\'s own CLI (`pnpm supabase:start`), or',
    'upgrade it the way the workspace\'s dependency rules require. The get-started guide\'s',
    '"Supabase setup" page documents this under "When the Storage API refuses to delete".',
  ].join('\n')
}

/**
 * One delete through the Storage API, against a real object this probe
 * uploads first: a nonexistent path is answered 404 before any delete
 * reaches the database, so the probe needs the real row. Names the phase
 * that failed: the guard is a delete-only trigger, so only a `remove`
 * failure can be the guard's doing — an `upload` failure is something
 * else (a missing bucket, keys the storage-api cannot read, a schema the
 * old storage-api cannot write) and says nothing about the pairing.
 *
 * When the removal fails, the object cannot go through the API — that is
 * the bug — so the probe takes it back with the documented flag over
 * direct SQL. The flag is set locally, inside one transaction. What may
 * outlive a failed cleanup is the object's file under the stack's storage
 * volume, small and unnamed for anything else.
 */
export type StoragePairingProbe
  = | { ok: true }
    | { ok: false, phase: 'upload', error: unknown }
    | { ok: false, phase: 'remove', error: unknown }

export async function probeStorageApiDelete(
  supabase: SupabaseClient<Database>,
  sql: Sql,
): Promise<StoragePairingProbe> {
  const path = `__pairing_probe/${randomUUID()}`
  const { error: uploadError } = await supabase.storage.from(ANALYSIS_FILES_BUCKET).upload(path, new Blob(['storage pairing probe']))
  if (uploadError)
    return { ok: false, phase: 'upload', error: uploadError }
  try {
    const { error } = await supabase.storage.from(ANALYSIS_FILES_BUCKET).remove([path])
    if (error)
      return { ok: false, phase: 'remove', error }
    return { ok: true }
  }
  catch (error) {
    return { ok: false, phase: 'remove', error }
  }
  finally {
    await sql.begin(async (tx) => {
      await tx`set local storage.allow_delete_query = 'true'`
      await tx`delete from storage.objects where bucket_id = ${ANALYSIS_FILES_BUCKET} and name = ${path}`
    }).catch(() => {
      // The flag's name may differ on another guard version; the row, and
      // its file, stay. Nothing else in the suite reads the probe path.
    })
  }
}

/**
 * Whether the probe's answer names the broken pairing: a removal the
 * guard rejected. The guard is a delete-only trigger on the storage
 * tables, so only a `remove` failure can be its doing — an `upload`
 * failure is something else (a missing bucket, keys the storage-api
 * cannot read, a schema the old storage-api cannot write) and says
 * nothing about the pairing. A `remove` failure that is not the guard's
 * either — a missing bucket, a network error — is left to the tests too:
 * `isStorageGuardRejection` only matches the two message shapes the
 * broken pairing answers with.
 */
export function pairingIsBroken(probe: StoragePairingProbe): boolean {
  return !probe.ok && probe.phase === 'remove' && isStorageGuardRejection(probe.error)
}
