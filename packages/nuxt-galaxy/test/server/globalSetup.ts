import type { Sql } from 'postgres'
import postgres from 'postgres'
import { isStorageGuardRejection, probeStorageApiDelete, storageDeleteGuardPresent, storagePairingMessage } from './db/storagePairing'
import { createServiceRoleClient, DATABASE_URL, resolveServiceKey } from './db/supabaseClients'

/**
 * Fails the database test run once, before any test file, when the local
 * Supabase stack answers but cannot delete through its Storage API (#351).
 *
 * The failure the suite would otherwise report first is the product-level
 * `RemoveAnalysisFilesError`, behind an RLS-shaped error from supabase-js —
 * which reads as a bug in the policies or the code under test and is
 * neither. The real cause is the stack's version pairing: a storage-api
 * that predates the `storage.allow_delete_query` flag against a database
 * volume that carries the storage guard. `storagePairing.ts` holds the
 * probe and the explanation.
 *
 * Every step is a no-op unless it can speak: no database, as in CI, ends
 * the run here — the database tests skip on their own; a volume without
 * the guard deletes fine on any storage-api; no service key, and the tests
 * fail with their own missing-key error; and a Storage-API failure that is
 * not the guard's — an upload that fails, a removal refused for another
 * reason — is left to the tests too.
 */
export default async function setupStoragePairing(): Promise<void> {
  const sql: Sql = postgres(DATABASE_URL, { max: 1, connect_timeout: 2, onnotice: () => {} })
  try {
    // No Postgres answers (as in CI), or the database is behind on the
    // storage migrations and has no `storage.objects` for the guard query
    // to read: the pairing cannot be the broken one, and the database
    // tests fail or skip with their own signal.
    try {
      await sql`select 1`
      if (!(await storageDeleteGuardPresent(sql)))
        return
    }
    catch {
      return
    }

    const serviceKey = resolveServiceKey()
    if (serviceKey === undefined)
      return

    const probed = await probeStorageApiDelete(createServiceRoleClient(serviceKey), sql)
    if (probed.ok)
      return
    // The guard is a delete-only trigger on the storage tables, so only a
    // refusal of the removal can be its doing. An `upload` failure — a
    // missing bucket, keys the storage-api cannot read, a schema an old
    // storage-api cannot write — says nothing about the pairing, and the
    // tests keep their own signal.
    if (probed.phase === 'remove' && isStorageGuardRejection(probed.error))
      throw new Error(storagePairingMessage())
  }
  finally {
    await sql.end({ timeout: 1 })
  }
}
