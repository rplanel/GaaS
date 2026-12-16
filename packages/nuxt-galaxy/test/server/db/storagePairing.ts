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
 * Whether this db volume carries a delete guard on `storage.objects`: any
 * trigger that fires on DELETE of the table. Reading the catalogue rather
 * than attempting a delete keeps the probe free of statement- versus
 * row-level differences between guard versions. The connection may be a
 * plain one or a transaction's: the test for this query reads it inside
 * the transaction that raised the trigger it looks for.
 */
export async function storageDeleteGuardPresent(sql: Sql | TransactionSql): Promise<boolean> {
  const [row] = await sql`
    select exists (
      select 1 from pg_trigger
      where tgrelid = 'storage.objects'::regclass
        and not tgisinternal
        and (tgtype & 8) <> 0
    ) as present`
  return row!.present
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
 * carries, which keeps the db volume and its data. The refresh recreates
 * the containers with the CLI's own bundled images, so a CLI old enough to
 * bundle a pre-guard storage-api would recreate the pairing, and the
 * message says to check the version first.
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
    'If `pnpm supabase --version` is older than 2.122.1, upgrade the CLI first — an older',
    'CLI recreates this pairing when it starts the stack.',
    '',
    'Then refresh the stack — the database volume and its data are kept:',
    '',
    '  pnpm supabase:stop',
    '  pnpm supabase:start',
    '',
    'The get-started guide\'s "Supabase setup" page documents this under',
    '"When the Storage API refuses to delete".',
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
