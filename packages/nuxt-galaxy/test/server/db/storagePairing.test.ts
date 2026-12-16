import type { SupabaseClient } from '@supabase/supabase-js'
import type { Sql } from 'postgres'
import type { Database } from '../../../src/runtime/types/database'
import type { StoragePairingProbe } from './storagePairing'
import postgres from 'postgres'
import { afterAll, describe, expect, it } from 'vitest'
import { ANALYSIS_FILES_BUCKET, isStorageGuardRejection, pairingIsBroken, probeStorageApiDelete, shouldProbePairing, storageDeleteGuardPresent, storagePairingMessage } from './storagePairing'
import { createServiceRoleClient, DATABASE_URL, missingKeyError, resolveServiceKey } from './supabaseClients'

/**
 * The version pairing a local Supabase stack can enter, and what each side
 * of the probe says about it (#351).
 *
 * The db half runs against the real volume when one answers (CI has none,
 * and skips). The guard query is proven against a parent and child table
 * the test raises and takes back within its own transaction: a foreign
 * key with ON DELETE CASCADE gives the parent the internal RI trigger
 * that fires on DELETE — the shape GaaS's own foreign keys to
 * `storage.objects` leave on the real volume — and an UPDATE-only trigger
 * stands where the volume's `update_objects_updated_at` stands, so
 * neither may count as the guard, and the query must answer about the
 * relation it is asked about, not about whichever relation the volume
 * happens to carry. Whether `storage.objects` itself carries the guard
 * belongs to its history, whichever storage-api last ran against it, not
 * to the code under test. The probe's upload-and-remove round-trip must
 * go through on a healthy stack. The classifier, the two decisions the
 * run makes on their answers and the explanation are pure and run
 * everywhere; the end-to-end behaviour against a stack whose storage-api
 * predates the flag is recorded on #351's merge request, where a
 * container was swapped for `storage-api:v1.17.1` against the guarded
 * volume.
 */

const sql: Sql = postgres(DATABASE_URL, { max: 1, connect_timeout: 2, onnotice: () => {} })

// The relations the guard-query test raises and takes back within one
// transaction, in a schema of their own. The child references its parent
// with ON DELETE CASCADE, which leaves the internal RI trigger on the
// parent; the parent carries every non-internal trigger the test stages.
const SCRATCH_SCHEMA = '__pairing_probe_guard'
const SCRATCH_PARENT = `${SCRATCH_SCHEMA}.parent`
const SCRATCH_CHILD = `${SCRATCH_SCHEMA}.child`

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
  it('counts only a non-internal trigger that fires on DELETE, of the relation it is asked about', async () => {
    // The trigger function is never fired: the test stages the triggers
    // and reads the catalogue, it does not delete. `sql.begin` commits on
    // success, so the schema goes before the transaction ends; a failed
    // assertion rolls everything back.
    await sql.begin(async (tx) => {
      await tx.unsafe(`create schema ${SCRATCH_SCHEMA}`)
      await tx.unsafe(`create table ${SCRATCH_PARENT} (id integer primary key)`)
      await tx.unsafe(`create table ${SCRATCH_CHILD} (id integer primary key, parent_id integer not null references ${SCRATCH_PARENT} on delete cascade)`)
      // The cascade leaves an internal RI trigger (tgtype 9) on the
      // parent, as GaaS's foreign keys to `storage.objects` leave one
      // there: internal, so not a guard.
      expect(await storageDeleteGuardPresent(tx, SCRATCH_PARENT)).toBe(false)
      expect(await storageDeleteGuardPresent(tx, SCRATCH_CHILD)).toBe(false)

      await tx.unsafe(`create function ${SCRATCH_SCHEMA}.touch() returns trigger language plpgsql as $probe$ begin return null; end $probe$`)
      // A trigger that fires on everything but DELETE (tgtype 19, where
      // the real volume's `update_objects_updated_at` sits) is not a
      // guard either.
      await tx.unsafe(`create trigger touch before update on ${SCRATCH_PARENT} for each row execute function ${SCRATCH_SCHEMA}.touch()`)
      expect(await storageDeleteGuardPresent(tx, SCRATCH_PARENT)).toBe(false)

      // A trigger that fires on DELETE — the statement-level BEFORE
      // DELETE the real guard is (tgtype 10) — is one.
      await tx.unsafe(`create trigger protect_delete before delete on ${SCRATCH_PARENT} for each statement execute function ${SCRATCH_SCHEMA}.touch()`)
      expect(await storageDeleteGuardPresent(tx, SCRATCH_PARENT)).toBe(true)
      // And it answers about the parent only: the relation is what the
      // query is asked about, not whichever trigger exists anywhere.
      expect(await storageDeleteGuardPresent(tx, SCRATCH_CHILD)).toBe(false)

      await tx.unsafe(`drop schema ${SCRATCH_SCHEMA} cascade`)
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

describe('the pairing probe against a stub client', () => {
  // The failure phases cannot be reached against a healthy stack — a live
  // run exercises the probe's happy path or the globalSetup has already
  // failed on the pairing — so a stub stands in for the Storage API. The
  // removal stub leaves a real row behind, as the real API does before
  // the guard rejects the delete, so the test can watch the probe take
  // it back over direct SQL.
  const stubClient = (storage: {
    upload: (path: string) => Promise<{ data: unknown, error: unknown }>
    remove: (paths: string[]) => Promise<{ data: unknown, error: unknown }>
  }) => ({ storage: { from: () => storage } }) as unknown as SupabaseClient<Database>

  it('names an upload failure for what it is', async () => {
    const probed = await probeStorageApiDelete(
      stubClient({
        upload: async () => ({ data: null, error: new Error('Bucket not found') }),
        remove: async () => ({ data: null, error: null }),
      }),
      sql,
    )
    expect(probed).toEqual({ ok: false, phase: 'upload', error: expect.anything() })
  })

  it.skipIf(!postgresAnswers)('takes the row of a refused removal back over direct SQL', async () => {
    let probePath = ''
    const probed = await probeStorageApiDelete(
      stubClient({
        upload: async (path) => {
          probePath = path
          await sql`insert into storage.objects (bucket_id, name) values (${ANALYSIS_FILES_BUCKET}, ${path})`
          return { data: {}, error: null }
        },
        remove: async () => ({ data: null, error: new Error('new row violates row-level security policy for table objects') }),
      }),
      sql,
    )
    expect(probed).toEqual({ ok: false, phase: 'remove', error: expect.anything() })
    const [row] = await sql`select 1 from storage.objects where bucket_id = ${ANALYSIS_FILES_BUCKET} and name = ${probePath}`
    expect(row).toBeUndefined()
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

describe('the decision to probe', () => {
  const cases: Array<[name: string, guardPresent: boolean, serviceKey: string | undefined, probes: boolean]> = [
    ['probes a guarded volume that has a service key', true, 'a service key', true],
    ['skips a volume without the guard, where any storage-api deletes fine', false, 'a service key', false],
    ['skips a guarded volume with no service key: the tests fail with their own missing-key error', true, undefined, false],
    ['skips a volume without the guard and no service key', false, undefined, false],
  ]

  it.each(cases)('%s', (_name, guardPresent, serviceKey, probes) => {
    expect(shouldProbePairing(guardPresent, serviceKey)).toBe(probes)
  })
})

describe('the decision on the probe\'s answer', () => {
  // The two shapes the broken pairing's removal answers with, which
  // `isStorageGuardRejection` matches; here they stand for any error
  // carrying such a message.
  const guardShaped = { message: 'new row violates row-level security policy for table objects' }

  const cases: Array<[name: string, probe: StoragePairingProbe, broken: boolean]> = [
    ['does not name the pairing for a removal that went through', { ok: true }, false],
    ['does not name the pairing for an upload failure, even a guard-shaped one: the guard is delete-only', { ok: false, phase: 'upload', error: guardShaped }, false],
    ['names the pairing for a removal the guard rejected', { ok: false, phase: 'remove', error: guardShaped }, true],
    ['does not name the pairing for a removal refused for another reason', { ok: false, phase: 'remove', error: { message: 'Bucket not found' } }, false],
  ]

  it.each(cases)('%s', (_name, probe, broken) => {
    expect(pairingIsBroken(probe)).toBe(broken)
  })
})

describe('the explanation the suite raises on the broken pairing', () => {
  it('names the pairing, clears RLS, and gives the refresh that keeps the data', () => {
    const message = storagePairingMessage()
    expect(message).toMatch(/The database tests cannot delete through this Supabase stack's Storage API/)
    expect(message).toMatch(/predates the `storage\.allow_delete_query` flag/)
    expect(message).toMatch(/carries the storage\.objects delete guard/)
    expect(message).toMatch(/version pairing, not an RLS bug/)
    expect(message).toMatch(/Refresh the stack/)
    expect(message).toMatch(/If the pairing comes back/)
    expect(message).toMatch(/this checkout's own CLI/)
    expect(message).toMatch(/the way the workspace's dependency rules require/)
    expect(message).toMatch(/pnpm supabase:stop/)
    expect(message).toMatch(/pnpm supabase:start/)
    expect(message).toMatch(/volume and its data are kept/)
    expect(message).toMatch(/When the Storage API refuses to delete/)
  })
})
