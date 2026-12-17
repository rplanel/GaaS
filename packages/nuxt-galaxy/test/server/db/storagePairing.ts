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
 * the guard is rejecting the statement.
 *
 * The pairing has a second face once the volume has moved past object
 * versioning (storage-api v1.70.0): the versioning migration dropped the
 * unique index on `(bucket_id, name)`, and an api predating versioning —
 * one that sets the flag, even — upserts against it, so the volume
 * refuses its uploads with Postgres's own words, "there is no unique
 * or exclusion constraint matching the ON CONFLICT specification". The
 * migrations run in order, so a volume migrated past versioning always
 * carries the guard: the same pairing, surfaced at upload instead of at
 * delete — by an api that is past the flag, not predating it.
 *
 * The guard lives in the database volume (it arrives with the storage
 * schema once any recent storage-api has run against it), while the
 * storage-api image is whatever the stack was last started with — so one
 * container recreation can pair an old storage-api with a guarded volume,
 * and one can fix it again.
 *
 * The probe is version-blind: it looks for the pairing's behaviour, not
 * for a storage-api version number. A delete trigger on `storage.objects`
 * says the volume carries the guard; a delete through the Storage API says
 * whether the running storage-api sets the flag; an upload through it says
 * whether the volume's schema is still the one the running api knows.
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
 * The message an error carries, however supabase-js wrapped it. The
 * error's class has changed across supabase-js versions, so anything
 * carrying such a message counts — an object with a string `message` as
 * much as an Error.
 */
function rejectionMessage(error: unknown): string | undefined {
  return error instanceof Error
    ? error.message
    : typeof error === 'object' && error !== null && 'message' in error && typeof error.message === 'string'
      ? error.message
      : undefined
}

/**
 * Whether a failed Storage-API delete is the guard's doing. The broken
 * pairing answers with the statement rejection translated by supabase-js;
 * the guard's own message is the trigger's, so both shapes are accepted.
 * An unrelated failure — a missing bucket, a network error — never
 * matches, and is left to the tests to report their own way.
 */
export function isStorageGuardRejection(error: unknown): boolean {
  const message = rejectionMessage(error)
  if (message === undefined)
    return false
  return /row-level security/i.test(message)
    || /direct deletion from storage tables/i.test(message)
}

/**
 * Whether a failed Storage-API upload is the migrated schema's refusal of
 * an older api's write: the versioning migration dropped the unique index
 * on `(bucket_id, name)`, the statement an api predating versioning
 * upserts with, and Postgres refuses it with `invalid_column_reference`
 * (42P10). How much of that reaches the probe depends on the api: one
 * past the guard but predating versioning answers with the SQLSTATE alone
 * ("database error, code: 42P10", verified live against v1.41.8), a newer
 * one adds Postgres's own words. A healthy pairing cannot produce this
 * error — a storage-api that knows versioning does not target the dropped
 * index, and a volume the versioning migrations have not reached still
 * has it — and the migrations' order (the guard's before the versioning
 * one) makes a volume that can produce it a guarded one: the same pairing
 * the delete shape names, surfaced at upload. Anything else an upload
 * answers with — a missing bucket, keys the api cannot read — is left to
 * the tests to report their own way.
 */
export function isOldSchemaRejection(error: unknown): boolean {
  const message = rejectionMessage(error)
  if (message === undefined)
    return false
  return /there is no unique or exclusion constraint matching the ON CONFLICT specification/i.test(message)
    || /database error, code: 42P10/i.test(message)
}

/**
 * What the suite raises when the probe finds the broken pairing. Names the
 * pairing, both faces its refusal can show — the guard's rejection of a
 * delete, the migrated schema's rejection of an upload — and each face's
 * own boundary, which differ: predating the flag fails deletes, predating
 * object versioning fails uploads while deletes go through (R13 of !336's
 * fourth review — one culprit does not fit both faces, so the message
 * names each). Says it is not RLS, and gives the refresh, the same
 * commands the get-started guide's "When the Storage API refuses to
 * delete" section carries, which keeps the db volume and its data. One
 * message for both faces: the refresh heals either, and whichever face
 * the developer has just seen, its words are in here. The refresh heals
 * the pairing whenever the CLI that starts the stack bundles a storage-api
 * past what the volume needs — as this workspace's catalog does — so the
 * upgrade is the fallback for a stack a CLI predating either boundary
 * started, and the message says what to check, not a version threshold:
 * naming a CLI version would misdiagnose a checkout whose lockfile
 * resolved the range differently.
 */
export function storagePairingMessage(): string {
  return [
    'The database tests cannot work through this Supabase stack\'s Storage API.',
    '',
    'This stack pairs a storage-api older than its database volume: the volume\'s storage',
    'schema was last migrated by a newer storage-api than the one running. The volume',
    'carries the storage.objects delete guard. Which face the refusal takes depends on how',
    'far behind the volume the running api is.',
    'An api that predates the `storage.allow_delete_query` flag (v1.35.0) never sets it',
    'itself, so every delete through the Storage API fails. An api past the flag but',
    'predating object versioning (v1.70.0) sets it itself — its deletes go through — but',
    'its uploads are refused, with Postgres\'s own words:',
    '`there is no unique or exclusion constraint matching the ON CONFLICT specification` —',
    'which an older api may report only as `database error, code: 42P10` — the versioning',
    'migration dropped the unique index on `(bucket_id, name)` its upsert targets. Either',
    'way, this is a version pairing, not an RLS bug: nothing is wrong with the policies',
    'or the code under test.',
    '',
    'Refresh the stack — the database volume and its data are kept:',
    '',
    '  pnpm supabase:stop',
    '  pnpm supabase:start',
    '',
    'If the pairing comes back, the stack was last started by a CLI whose storage-api',
    'predates what the volume needs — the flag, or object versioning. Start it with',
    'this checkout\'s own CLI (`pnpm supabase:start`), or upgrade it',
    'the way the workspace\'s dependency rules require. The get-started guide\'s',
    '"Supabase setup" page documents this under "When the Storage API refuses to delete".',
  ].join('\n')
}

/**
 * One delete through the Storage API, against a real object this probe
 * uploads first: a nonexistent path is answered 404 before any delete
 * reaches the database, so the probe needs the real row. Names the phase
 * that failed, so the classification can tell the pairing's two faces
 * apart: the guard's refusal only ever surfaces on a `remove`, and the
 * migrated schema's refusal of an older api's upsert only ever surfaces
 * on an `upload` — the phase is what keeps an unrelated failure of one
 * from being read as the other.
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
 * Whether the probe's answer names the broken pairing: the pairing's
 * refusal of the probe, whichever face it showed. The guard is a
 * delete-only trigger on the storage tables, so its refusal only ever
 * surfaces on a `remove`; the migrated schema refuses an older api's
 * upsert, so its refusal only ever surfaces on an `upload`. The phase
 * keeps the two faces apart, and each classifier only matches the message
 * shapes the broken pairing answers with — anything else (a missing
 * bucket, a network error) is left to the tests to report their own way.
 */
export function pairingIsBroken(probe: StoragePairingProbe): boolean {
  return !probe.ok && (
    (probe.phase === 'remove' && isStorageGuardRejection(probe.error))
    || (probe.phase === 'upload' && isOldSchemaRejection(probe.error))
  )
}
