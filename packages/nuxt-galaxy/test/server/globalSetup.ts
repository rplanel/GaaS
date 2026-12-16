import type { SupabaseClient } from '@supabase/supabase-js'
import type { Sql } from 'postgres'
import type { Database } from '../../src/runtime/types/database'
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

/** The connection the run reads the guard from and probes over. */
const defaultConnect = (): Sql => postgres(DATABASE_URL, { max: 1, connect_timeout: 2, onnotice: () => {} })

/**
 * What the run takes from the outside to carry the two decisions out, each
 * field defaulting to the real thing: the connection it opens and ends, the
 * service-key resolver, and the factory for the client the probe is sent
 * with. The vitest entry calls the file's default export, which calls
 * `setupStoragePairing()` bare (R12 of !336's third review); the wiring —
 * which feeds and acts on the two pure decisions — is tested by handing a
 * fake in for any of them (R4 of !336's second review).
 */
export interface StoragePairingDeps {
  connect?: () => Sql
  serviceKey?: () => string | undefined
  buildClient?: (serviceKey: string) => SupabaseClient<Database>
}

/**
 * Fails the database test run once, before any test file, when the local
 * Supabase stack answers but its Storage API cannot work against the
 * database volume (#351).
 *
 * The failure the suite would otherwise report first is the product-level
 * `RemoveAnalysisFilesError`, behind an RLS-shaped error from supabase-js —
 * which reads as a bug in the policies or the code under test and is
 * neither. The real cause is the stack's version pairing: the running
 * storage-api is older than what the volume's schema needs — predating
 * the `storage.allow_delete_query` flag, its deletes fail; past the flag
 * but predating object versioning, its uploads are refused.
 * `storagePairing.ts` holds the probe and the explanation, and the two
 * decisions this file carries out — `shouldProbePairing` and
 * `pairingIsBroken`, pure and unit-tested there. What runs here is the
 * I/O they gate.
 *
 * Every step is a no-op unless it can speak: no database, as in CI, ends
 * the run here — the database tests skip on their own; and whatever
 * `shouldProbePairing` or `pairingIsBroken` declines — a volume without
 * the guard, no service key, an upload or a removal refused for a reason
 * that is neither the migrated schema's nor the guard's — leaves the
 * tests their own signal to fail or skip on.
 */
export async function setupStoragePairing(deps: StoragePairingDeps = {}): Promise<void> {
  const connect = deps.connect ?? defaultConnect
  const serviceKey = deps.serviceKey ?? resolveServiceKey
  const buildClient = deps.buildClient ?? createServiceRoleClient
  const sql = connect()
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

    const key = serviceKey()
    if (!shouldProbePairing(guardPresent, key))
      return

    const probed = await probeStorageApiDelete(buildClient(key), sql)
    if (pairingIsBroken(probed))
      throw new Error(storagePairingMessage())
  }
  finally {
    await sql.end({ timeout: 1 })
  }
}

/**
 * The entry vitest loads and calls — with its own `TestProject`, not with
 * `{}`. The wrapper takes no argument, so whatever vitest hands over is
 * discarded and the real defaults hold: a vitest release that gave its
 * project a member named like one of the dependencies would otherwise
 * silently replace it, with no type error, since the config names this
 * file by path (R12 of !336's third review). The wiring tests import
 * `setupStoragePairing` by name instead.
 */
export default (): Promise<void> => setupStoragePairing()
