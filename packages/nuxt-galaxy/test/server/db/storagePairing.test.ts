import type { Sql } from 'postgres'
import postgres from 'postgres'
import { afterAll, describe, expect, it } from 'vitest'
import { isStorageGuardRejection, probeStorageApiDelete, storageDeleteGuardPresent, storagePairingMessage } from './storagePairing'
import { createServiceRoleClient, DATABASE_URL, missingKeyError, resolveServiceKey } from './supabaseClients'

/**
 * The version pairing a local Supabase stack can enter, and what each side
 * of the probe says about it (#351).
 *
 * The db half runs against the real volume when one answers (CI has none,
 * and skips): the guard query must find a DELETE trigger on
 * `storage.objects` — proven against one the test raises and takes back
 * within its own transaction, because whether the volume carries the guard
 * belongs to its history, whichever storage-api last ran against it, not
 * to the code under test — and the probe's upload-and-remove round-trip
 * must go through on a healthy stack. The classifier and the explanation
 * are pure and run everywhere; the end-to-end behaviour against a stack
 * whose storage-api predates the flag is recorded on #351's merge request,
 * where a container was swapped for `storage-api:v1.17.1` against the
 * guarded volume.
 */

const sql: Sql = postgres(DATABASE_URL, { max: 1, connect_timeout: 2, onnotice: () => {} })

async function reachable() {
  try {
    await sql`select 1`
    return true
  }
  catch {
    return false
  }
}

const postgresAnswers = await reachable()

afterAll(async () => {
  await sql.end({ timeout: 1 })
})

describe.skipIf(!postgresAnswers)('the guard query', () => {
  it('finds a trigger that fires on DELETE of storage.objects, one the test raises and takes back within its own transaction', async () => {
    // Whether the volume carries the guard is its history — whichever
    // storage-api last ran against it — so the test raises a trigger of
    // its own instead of requiring one: a healthy stack with a pre-guard
    // volume passes, and the real `protect_objects_delete` trigger, whose
    // `tgtype` carries the same DELETE bit, would be found just the same.
    await sql.begin(async (tx) => {
      await tx`create function storage.__pairing_probe_guard() returns trigger language plpgsql as $probe$ begin raise exception 'Direct deletion from storage tables is not allowed.' using errcode = '42501'; end $probe$`
      await tx`create trigger __pairing_probe_guard before delete on storage.objects for each statement execute function storage.__pairing_probe_guard()`
      expect(await storageDeleteGuardPresent(tx)).toBe(true)
      await tx`drop trigger __pairing_probe_guard on storage.objects`
      await tx`drop function storage.__pairing_probe_guard()`
    })
  })
})

describe.skipIf(!postgresAnswers)('the pairing probe against the running Storage API', () => {
  it('removes what it uploads when the stack is healthy', async () => {
    const serviceKey = resolveServiceKey()
    if (serviceKey === undefined)
      throw missingKeyError('the #351 pairing probe')
    const probed = await probeStorageApiDelete(createServiceRoleClient(serviceKey), sql)
    expect(probed).toEqual({ ok: true })
  })
})

describe('a Storage-API delete the guard rejected', () => {
  it('is recognised by what the rejection says', () => {
    expect(isStorageGuardRejection({ message: 'new row violates row-level security policy for table objects' })).toBe(true)
    expect(isStorageGuardRejection(new Error('Direct deletion from storage tables is not allowed. Use the Storage API instead.'))).toBe(true)
  })

  it('is not recognised from a failure that is not the guard', () => {
    expect(isStorageGuardRejection({ message: 'Bucket not found' })).toBe(false)
    expect(isStorageGuardRejection(new Error('fetch failed'))).toBe(false)
    expect(isStorageGuardRejection({ message: 4 })).toBe(false)
    expect(isStorageGuardRejection(null)).toBe(false)
    expect(isStorageGuardRejection(undefined)).toBe(false)
  })
})

describe('the explanation the suite raises on the broken pairing', () => {
  it('names the pairing, clears RLS, and gives the refresh that keeps the data', () => {
    const message = storagePairingMessage()
    expect(message).toMatch(/The database tests cannot delete through this Supabase stack's Storage API/)
    expect(message).toMatch(/predates the `storage\.allow_delete_query` flag/)
    expect(message).toMatch(/carries the storage\.objects delete guard/)
    expect(message).toMatch(/version pairing, not an RLS bug/)
    expect(message).toMatch(/older than 2\.122\.1/)
    expect(message).toMatch(/upgrade the CLI first/)
    expect(message).toMatch(/recreates this pairing when it starts the stack/)
    expect(message).toMatch(/pnpm supabase:stop/)
    expect(message).toMatch(/pnpm supabase:start/)
    expect(message).toMatch(/volume and its data are kept/)
    expect(message).toMatch(/When the Storage API refuses to delete/)
  })
})
