import type { Sql } from 'postgres'
import postgres from 'postgres'
import {
  GUARDED_RELATION,
  pairingIsBroken,
  probeStorageApiDelete,
  shouldProbePairing,
  storageDeleteGuardPresent,
  storagePairingMessage,
} from './db/storagePairing'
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
 * probe and the explanation, and the two decisions this file carries out —
 * `shouldProbePairing` and `pairingIsBroken`, pure and unit-tested there.
 * What runs here is the I/O they gate.
 *
 * Every step is a no-op unless it can speak: no database, as in CI, ends
 * the run here — the database tests skip on their own; and whatever
 * `shouldProbePairing` or `pairingIsBroken` declines — a volume without
 * the guard, no service key, an upload that fails, a removal refused for
 * another reason — leaves the tests their own signal to fail or skip on.
 */
export default async function setupStoragePairing(): Promise<void> {
  const sql: Sql = postgres(DATABASE_URL, { max: 1, connect_timeout: 2, onnotice: () => {} })
  try {
    let guardPresent: boolean
    try {
      await sql`select 1`
      guardPresent = await storageDeleteGuardPresent(sql, GUARDED_RELATION)
    }
    catch {
      // No Postgres answers (as in CI), or the database is behind on the
      // storage migrations and has no `storage.objects` for the guard query
      // to read: the pairing cannot be the broken one, and the database
      // tests fail or skip with their own signal.
      return
    }

    const serviceKey = resolveServiceKey()
    if (!shouldProbePairing(guardPresent, serviceKey))
      return

    const probed = await probeStorageApiDelete(createServiceRoleClient(serviceKey), sql)
    if (pairingIsBroken(probed))
      throw new Error(storagePairingMessage())
  }
  finally {
    await sql.end({ timeout: 1 })
  }
}
