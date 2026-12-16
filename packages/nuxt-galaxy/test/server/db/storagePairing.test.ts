import type { SupabaseClient } from '@supabase/supabase-js'
import type { Sql } from 'postgres'
import type { Database } from '../../../src/runtime/types/database'
import type { StoragePairingProbe } from './storagePairing'
import { readFile } from 'node:fs/promises'
import postgres from 'postgres'
import { afterAll, describe, expect, it } from 'vitest'
import { setupStoragePairing } from '../globalSetup'
import { ANALYSIS_FILES_BUCKET, isOldSchemaRejection, isStorageGuardRejection, pairingIsBroken, probeStorageApiDelete, shouldProbePairing, storageDeleteGuardPresent, storagePairingMessage } from './storagePairing'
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
 * everywhere; the setup that feeds and acts on them — the vitest
 * globalSetup — runs here too, against a connection and a client that
 * answer in the shapes the wiring must react to (R4 of !336's second
 * review). The end-to-end behaviour against a stack whose storage-api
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

/**
 * A Supabase client whose Storage API answers with the given upload and
 * remove. The stub stands in for the Storage API where the probe's failure
 * phases cannot be reached against a healthy stack: a live run exercises
 * the probe's happy path or the globalSetup has already failed on the
 * pairing.
 */
function stubClient(storage: {
  upload: (path: string) => Promise<{ data: unknown, error: unknown }>
  remove: (paths: string[]) => Promise<{ data: unknown, error: unknown }>
}) {
  return ({ storage: { from: () => storage } }) as unknown as SupabaseClient<Database>
}

/**
 * A Postgres connection with nothing behind it, for the setup's wiring: it
 * answers the two statements the setup runs on the connection itself — the
 * reachability probe, which interpolates nothing, and the guard query,
 * which interpolates exactly the relation (`storageDeleteGuardPresent`) —
 * and records what it was asked about, so the test can name the relation
 * the run asks about literally, where a wrong `GUARDED_RELATION` shows. The
 * transaction the probe's cleanup opens is answered with one that speaks
 * nothing, and `end` records only that the setup ended the connection,
 * which its `finally` must do on every path.
 */
function fakeConnection(options: {
  /** Whether the reachability probe (`select 1`) is answered at all. */
  reachable?: boolean
  /** Whether the relation the guard query asks about carries the guard. */
  guardPresentFor: (relation: string) => boolean
  /**
   * Whether the transaction the probe's cleanup opens fails: the probe
   * swallows it, so a stack whose guard refuses even the cleanup — a
   * version whose flag name differs, say — still leaves the run going
   * (R10 of !336's third review).
   */
  cleanupFails?: boolean
}) {
  const askedRelations: string[] = []
  let ended = false

  const connection = Object.assign(
    // The two statements the setup runs on the connection itself, told
    // apart by their parameter count rather than their wording: the
    // reachability probe interpolates nothing, the guard query
    // interpolates exactly the relation. Should the guard query ever stop
    // interpolating the relation, `askedRelations` stays empty and the
    // test's literal relation assertion fails — the fake never answers a
    // query it did not see.
    (_parts: TemplateStringsArray, ...params: unknown[]) => {
      if (params.length === 1) {
        const relation = params[0] as string
        askedRelations.push(relation)
        return Promise.resolve([{ present: options.guardPresentFor(relation) }])
      }
      if (options.reachable === false)
        return Promise.reject(new Error('connect ECONNREFUSED 127.0.0.1:1'))
      return Promise.resolve([])
    },
    {
      // The transaction the probe's cleanup opens: its statements are
      // answered and dropped, or the transaction fails when the case says
      // so, as a guard whose flag name differs refuses even the cleanup's
      // DELETE — a statement trigger fires on zero rows too.
      begin: async (fn: (tx: unknown) => Promise<unknown>) => {
        if (options.cleanupFails)
          throw new Error('the cleanup transaction failed')
        await fn(() => Promise.resolve([]))
      },
      end: () => {
        ended = true
        return Promise.resolve()
      },
    },
  ) as unknown as Sql

  return {
    sql: connection,
    askedRelations,
    get ended() {
      return ended
    },
  }
}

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
  // The removal stub leaves a real row behind, as the real API does before
  // the guard rejects the delete, so the test can watch the probe take
  // it back over direct SQL.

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
    try {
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
    }
    finally {
      // The row the stub inserts is taken back here whatever the probe did,
      // so a run that fails on the cleanup under test — the very regression
      // this test exists to catch — leaves nothing on the volume every
      // checkout with this project id shares (R7). The flag is set locally
      // because the volume's guard rejects every DELETE on the storage
      // tables, this cleanup's included.
      if (probePath) {
        await sql.begin(async (tx) => {
          await tx`set local storage.allow_delete_query = 'true'`
          await tx`delete from storage.objects where bucket_id = ${ANALYSIS_FILES_BUCKET} and name = ${probePath}`
        })
      }
    }
  })
})

describe('the setup that carries the decisions out', () => {
  // R4 of !336's second review: the decisions are pure and unit-tested, but
  // nothing ran the setup that feeds and acts on them — a guard inverted at
  // the call site, a dropped `throw`, or a run pointed at a relation that
  // never carries the guard left every test green. The setup takes its
  // connection, service key and client as injectable dependencies with real
  // defaults, and these cases run it against the fake connection and the
  // stub client — no live stack, the fakes answer everything — asserting
  // the outcome, the setup rejecting or resolving, not how the fakes were
  // called.

  /** A guarded volume: only the relation the guard lives on carries it. */
  const guarded = (relation: string) => relation === 'storage.objects'

  /** The service key the real chain resolves, present unless a case says otherwise. */
  const serviceKey = (): string | undefined => 'a service key'

  /**
   * The client factory for the cases where the setup must not reach the
   * Storage API: it throws instead of handing a client out, so a wiring
   * that probes anyway rejects, and the case's `resolves` assertion fails
   * with this error rather than a request to a live stack.
   */
  const neverBuilt = (): never => {
    throw new Error('the setup built a Storage-API client where the wiring must not probe')
  }

  it('rejects with the pairing\'s explanation when the guarded volume refuses the probe\'s delete', async () => {
    const fake = fakeConnection({ guardPresentFor: guarded })
    let builtWith: string | undefined
    const run = setupStoragePairing({
      connect: () => fake.sql,
      serviceKey,
      buildClient: (key) => {
        builtWith = key
        return stubClient({
          upload: async () => ({ data: {}, error: null }),
          remove: async () => ({ data: null, error: new Error('new row violates row-level security policy for table objects') }),
        })
      },
    })
    await expect(run).rejects.toThrowError(new Error(storagePairingMessage()))
    // The run asked the guard query about the relation the guard lives on,
    // named here rather than read from `GUARDED_RELATION`: that constant is
    // what a run pointed at a relation that never carries the guard flows
    // through, so reading the expectation from it would agree with the bug.
    expect(fake.askedRelations).toEqual(['storage.objects'])
    // And the client is built with the key the resolver returned: anything
    // else — a publishable key, an empty string — has its probe refused, and
    // the pairing stays silent (R9 of !336's third review).
    expect(builtWith).toBe('a service key')
    expect(fake.ended).toBe(true)
  })

  it('resolves on a volume without the guard, where any storage-api deletes fine', async () => {
    const fake = fakeConnection({ guardPresentFor: () => false })
    const run = setupStoragePairing({
      connect: () => fake.sql,
      serviceKey,
      buildClient: neverBuilt,
    })
    await expect(run).resolves.toBeUndefined()
  })

  it('resolves when the probe\'s upload is refused for another reason: only the migrated schema\'s refusal is the pairing', async () => {
    const fake = fakeConnection({ guardPresentFor: guarded })
    const run = setupStoragePairing({
      connect: () => fake.sql,
      serviceKey,
      buildClient: () => stubClient({
        upload: async () => ({ data: null, error: new Error('Bucket not found') }),
        remove: async () => ({ data: null, error: null }),
      }),
    })
    await expect(run).resolves.toBeUndefined()
  })

  it('rejects with the pairing\'s explanation when the migrated volume refuses the probe\'s upload', async () => {
    // R8 of !336's third review: with the catalog's CLI, every volume the
    // stack starts is migrated past object versioning, so the January-2025
    // pairing surfaces at upload — the old api's upsert targets the index
    // the versioning migration dropped. The same explanation and refresh
    // cover it. The error is the code-only form an api past the guard but
    // predating versioning answers with, verified live against v1.41.8.
    const fake = fakeConnection({ guardPresentFor: guarded })
    const run = setupStoragePairing({
      connect: () => fake.sql,
      serviceKey,
      buildClient: () => stubClient({
        upload: async () => ({ data: null, error: new Error('database error, code: 42P10') }),
        remove: async () => ({ data: null, error: null }),
      }),
    })
    await expect(run).rejects.toThrowError(new Error(storagePairingMessage()))
    expect(fake.ended).toBe(true)
  })

  it('resolves when the probe\'s delete goes through', async () => {
    const fake = fakeConnection({ guardPresentFor: guarded })
    const run = setupStoragePairing({
      connect: () => fake.sql,
      serviceKey,
      buildClient: () => stubClient({
        upload: async () => ({ data: {}, error: null }),
        remove: async () => ({ data: null, error: null }),
      }),
    })
    await expect(run).resolves.toBeUndefined()
  })

  it('resolves when the probe\'s own cleanup fails: a healthy stack must not fail the run', async () => {
    // The cleanup's DELETE fires the statement-level guard even when the
    // API has already removed the row — a trigger of its kind fires on
    // zero rows — so a guard version whose flag name differs refuses the
    // cleanup on a healthy stack too. The probe swallows that refusal;
    // without it the run would fail on every server run, whatever the
    // tests had to say (R10 of !336's third review).
    const fake = fakeConnection({ guardPresentFor: guarded, cleanupFails: true })
    const run = setupStoragePairing({
      connect: () => fake.sql,
      serviceKey,
      buildClient: () => stubClient({
        upload: async () => ({ data: {}, error: null }),
        remove: async () => ({ data: null, error: null }),
      }),
    })
    await expect(run).resolves.toBeUndefined()
    expect(fake.ended).toBe(true)
  })

  it('resolves without building a client when no service key exists: the tests fail with their own error', async () => {
    const fake = fakeConnection({ guardPresentFor: guarded })
    const run = setupStoragePairing({
      connect: () => fake.sql,
      serviceKey: () => undefined,
      buildClient: neverBuilt,
    })
    await expect(run).resolves.toBeUndefined()
  })

  it('resolves when no Postgres answers, as in CI', async () => {
    const fake = fakeConnection({ reachable: false, guardPresentFor: guarded })
    const run = setupStoragePairing({
      connect: () => fake.sql,
      serviceKey,
      buildClient: neverBuilt,
    })
    await expect(run).resolves.toBeUndefined()
    expect(fake.ended).toBe(true)
  })

  it('resolves when the guard query itself fails: a volume behind on the storage migrations has no storage.objects', async () => {
    const fake = fakeConnection({ guardPresentFor: () => {
      throw new Error('relation "storage.objects" does not exist')
    } })
    const run = setupStoragePairing({
      connect: () => fake.sql,
      serviceKey,
      buildClient: neverBuilt,
    })
    await expect(run).resolves.toBeUndefined()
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

describe('a Storage-API upload the migrated schema rejected', () => {
  it('is recognised by what the rejection says', () => {
    expect(isOldSchemaRejection({ message: 'there is no unique or exclusion constraint matching the ON CONFLICT specification' })).toBe(true)
    expect(isOldSchemaRejection(new Error('database error, code: 42P10'))).toBe(true)
  })

  it('is not recognised from a failure that is not the schema', () => {
    expect(isOldSchemaRejection({ message: 'Bucket not found' })).toBe(false)
    expect(isOldSchemaRejection(new Error('new row violates row-level security policy for table objects'))).toBe(false)
    expect(isOldSchemaRejection(new Error('database error, code: 23505'))).toBe(false)
    expect(isOldSchemaRejection(new Error('fetch failed'))).toBe(false)
    expect(isOldSchemaRejection({ message: 4 })).toBe(false)
    expect(isOldSchemaRejection(null)).toBe(false)
    expect(isOldSchemaRejection(undefined)).toBe(false)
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
  // The shapes the broken pairing's refusal answers with — the guard's two
  // message shapes, and the migrated schema's text and its SQLSTATE-only
  // form — which the classifiers match; here they stand for any error
  // carrying such a message.
  const guardShaped = { message: 'new row violates row-level security policy for table objects' }
  const oldSchemaText = { message: 'there is no unique or exclusion constraint matching the ON CONFLICT specification' }
  const oldSchemaCode = { message: 'database error, code: 42P10' }

  const cases: Array<[name: string, probe: StoragePairingProbe, broken: boolean]> = [
    ['does not name the pairing for a removal that went through', { ok: true }, false],
    ['does not name the pairing for an upload failure that is not the migrated schema\'s', { ok: false, phase: 'upload', error: { message: 'Bucket not found' } }, false],
    ['does not name the pairing for a guard-shaped upload failure: the guard is delete-only', { ok: false, phase: 'upload', error: guardShaped }, false],
    ['names the pairing for a removal the guard rejected', { ok: false, phase: 'remove', error: guardShaped }, true],
    ['does not name the pairing for a removal refused for another reason', { ok: false, phase: 'remove', error: { message: 'Bucket not found' } }, false],
    ['does not name the pairing for a removal carrying the migrated schema\'s message', { ok: false, phase: 'remove', error: oldSchemaText }, false],
    ['names the pairing for an upload the migrated schema refused', { ok: false, phase: 'upload', error: oldSchemaText }, true],
    ['names the pairing for an upload refusal the older api reports as a code alone', { ok: false, phase: 'upload', error: oldSchemaCode }, true],
  ]

  it.each(cases)('%s', (_name, probe, broken) => {
    expect(pairingIsBroken(probe)).toBe(broken)
  })
})

describe('the explanation the suite raises on the broken pairing', () => {
  it('names the pairing, clears RLS, and gives the refresh that keeps the data', () => {
    const message = storagePairingMessage()
    expect(message).toMatch(/The database tests cannot work through this Supabase stack's Storage API/)
    expect(message).toMatch(/was last migrated by a newer storage-api than the one running/)
    expect(message).toMatch(/carries the storage\.objects delete guard/)
    // R13 of !336's fourth review: the two faces have different culprits —
    // predating the flag fails deletes, predating object versioning fails
    // uploads while deletes go through — and the message names each, so a
    // developer who saw the upload face is not sent looking for a CLI
    // older than the flag.
    expect(message).toMatch(/predates the `storage\.allow_delete_query` flag \(v1\.35\.0\)/)
    expect(message).toMatch(/object versioning \(v1\.70\.0\)/)
    expect(message).toMatch(/there is no unique or exclusion constraint matching the ON CONFLICT specification/)
    expect(message).toMatch(/database error, code: 42P10/)
    expect(message).toMatch(/dropped the unique index on `\(bucket_id, name\)`/)
    expect(message).toMatch(/version pairing, not an RLS bug/)
    expect(message).toMatch(/Refresh the stack/)
    expect(message).toMatch(/If the pairing comes back/)
    expect(message).toMatch(/predates what the volume needs — the flag, or object versioning/)
    expect(message).toMatch(/this checkout's own CLI/)
    expect(message).toMatch(/the way the workspace's dependency rules require/)
    expect(message).toMatch(/pnpm supabase:stop/)
    expect(message).toMatch(/pnpm supabase:start/)
    expect(message).toMatch(/volume and its data are kept/)
    expect(message).toMatch(/When the Storage API refuses to delete/)
  })

  it('is quoted by the guide page it points at, with the refresh it names', async () => {
    // #351: the entry's commands are the ones the suite's message points
    // at, and the page quotes the explanation. The message names the
    // page's section and the page quotes the message, and nothing else
    // holds the two together — the test reads the page, so a command or a
    // paragraph changed on one side only fails here.
    const page = await readFile(new URL('../../../../../docs/content/1.get-started/3.supabase-setup.md', import.meta.url), 'utf8')
    expect(page).toContain(storagePairingMessage().split('\n\n').slice(0, 2).join('\n\n'))
    // R11 of !336's fourth review: each command on its own is not enough —
    // the upgrade prose further down the page also names
    // `pnpm supabase:start`, so a refresh block whose second command
    // drifted (`pnpm supabase:restart`) still passed. The two commands
    // must stand together, consecutive lines, as the block carries them.
    expect(page).toContain('pnpm supabase:stop\npnpm supabase:start')
  })
})
