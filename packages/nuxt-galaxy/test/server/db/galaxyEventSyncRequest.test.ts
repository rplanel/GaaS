import { drizzle } from 'drizzle-orm/postgres-js'
import { Effect, Layer } from 'effect'
import postgres from 'postgres'
import { afterAll, describe, expect, it } from 'vitest'
import { Drizzle } from '../../../src/runtime/server/utils/drizzle'
import { requestSyncForGalaxyHistories, requestSyncForUnfinishedAnalyses } from '../../../src/runtime/server/utils/grizzle/analyses'

/**
 * A **Galaxy event**'s Sync request against a live Postgres (#309): the
 * query joins the history Galaxy named to its analysis, and only the
 * database can say what it matches. Every case takes back the rows it
 * seeded. Without Postgres the file skips, as in CI.
 */

const DATABASE_URL = process.env.GALAXY_DRIZZLE_DATABASE_URL ?? 'postgresql://postgres:postgres@127.0.0.1:54322/postgres'

const sql = postgres(DATABASE_URL, { max: 1, connect_timeout: 2, onnotice: () => {} })

async function reachable() {
  try {
    await sql`select 1`
    return true
  }
  catch {
    return false
  }
}

const live = await reachable()

afterAll(async () => {
  await sql.end({ timeout: 1 })
})

type Tx = postgres.TransactionSql

const OWNER = '00000000-0000-4000-8000-000000000309'

/**
 * Runs `body` on seeded rows and takes them back after, whatever step it
 * stopped at. Not a rolled-back transaction: the query under test runs
 * through Drizzle, which needs a whole client, not a transaction's.
 */
async function withCleanup(body: (tx: Tx) => Promise<void>) {
  try {
    await body(sql as unknown as Tx)
  }
  finally {
    await sql`delete from galaxy.analyses where owner_id = ${OWNER}`
    await sql`delete from galaxy.histories where owner_id = ${OWNER}`
    await sql`delete from galaxy.workflows where galaxy_id = 'wf-309'`
    await sql`delete from galaxy."user" where email = 'service309@galaxy.test'`
    await sql`delete from galaxy.instances where url = 'https://galaxy.test/309'`
    await sql`delete from auth.users where id = ${OWNER}`
  }
}

/** A version with the Galaxy instance and service user it needs. */
async function version(tx: Tx) {
  await tx`insert into auth.users (id) values (${OWNER}) on conflict (id) do nothing`
  const [instance] = await tx`insert into galaxy.instances (url, name) values ('https://galaxy.test/309', 'Test Galaxy') returning id`
  const [galaxyUser] = await tx`insert into galaxy."user" (email, instance_id) values ('service309@galaxy.test', ${instance!.id}) returning id`
  const [workflow] = await tx`
    insert into galaxy.workflows (galaxy_id, name, revision, revision_uuid, version_key, name_key, user_id, definition, published_by)
    values ('wf-309', 'Event Test Finder', 3, 'fa95ecd4-ed11-49e2-b3d6-8f178b800309', '0.309-test', 'eventTestFinder', ${galaxyUser!.id}, '{"a_galaxy_workflow": "true"}', ${OWNER})
    returning id`
  return { workflowId: workflow!.id as number, galaxyUserId: galaxyUser!.id as number }
}

/** An analysis on the Galaxy history `galaxyHistoryId`, with `syncAttempts` failed syncs behind it. */
async function analysisOn(tx: Tx, seed: { workflowId: number, galaxyUserId: number }, galaxyHistoryId: string, syncAttempts: number) {
  const [history] = await tx`insert into galaxy.histories (galaxy_id, name, state, user_id, owner_id) values (${galaxyHistoryId}, 'run', 'ok', ${seed.galaxyUserId}, ${OWNER}) returning id`
  const [analysis] = await tx`
    insert into galaxy.analyses (name, state, parameters, owner_id, history_id, workflow_id, galaxy_id, invocation, sync_attempts)
    values ('run', 'scheduled', '{}', ${OWNER}, ${history!.id}, ${seed.workflowId}, ${`inv-${galaxyHistoryId}`}, '{}', ${syncAttempts})
    returning id`
  return analysis!.id as number
}

async function requestedAt(tx: Tx, analysisId: number) {
  const [row] = await tx`select sync_requested_at from galaxy.analyses where id = ${analysisId}`
  return row!.sync_requested_at as unknown
}

function run(_tx: Tx, galaxyHistoryIds: ReadonlyArray<string>) {
  return Effect.runPromise(requestSyncForGalaxyHistories(galaxyHistoryIds).pipe(
    Effect.provide(Layer.succeed(Drizzle, drizzle({ client: sql }) as never)),
  ))
}

describe.skipIf(!live)('a Galaxy event\'s Sync request in Postgres', () => {
  it('sets a request on the analysis of a history named, when its last sync succeeded', async () => {
    await withCleanup(async (tx) => {
      const seed = await version(tx)
      const synced = await analysisOn(tx, seed, 'hist-309-ok', 0)
      const other = await analysisOn(tx, seed, 'hist-309-other', 0)

      expect(await run(tx, ['hist-309-ok'])).toBe(1)
      expect(await requestedAt(tx, synced)).not.toBeNull()
      expect(await requestedAt(tx, other)).toBeNull()
    })
  })

  it('sets none on an analysis whose last sync failed, so it keeps its backoff', async () => {
    await withCleanup(async (tx) => {
      const seed = await version(tx)
      const failing = await analysisOn(tx, seed, 'hist-309-failing', 2)

      expect(await run(tx, ['hist-309-failing'])).toBe(0)
      expect(await requestedAt(tx, failing)).toBeNull()
    })
  })

  it('sets none for a history GaaS does not know, and answers how many it set', async () => {
    await withCleanup(async (tx) => {
      const seed = await version(tx)
      await analysisOn(tx, seed, 'hist-309-a', 0)
      await analysisOn(tx, seed, 'hist-309-b', 0)

      expect(await run(tx, ['hist-309-unknown'])).toBe(0)
      expect(await run(tx, ['hist-309-a', 'hist-309-b', 'hist-309-unknown'])).toBe(2)
    })
  })

  it('makes no query for an event naming no history', async () => {
    // no transaction: a query would need one, so none is the proof
    await expect(Effect.runPromise(requestSyncForGalaxyHistories([]).pipe(
      Effect.provide(Layer.succeed(Drizzle, {} as never)),
    ))).resolves.toBe(0)
  })
})

/** An analysis in `state`, with `isSync` and `syncAttempts` failed syncs behind it. */
async function analysisIn(tx: Tx, seed: { workflowId: number, galaxyUserId: number }, name: string, row: { state: string, isSync: boolean, syncAttempts: number }) {
  const [history] = await tx`insert into galaxy.histories (galaxy_id, name, state, user_id, owner_id) values (${`hist-310-${name}`}, 'run', 'ok', ${seed.galaxyUserId}, ${OWNER}) returning id`
  const [analysis] = await tx`
    insert into galaxy.analyses (name, state, parameters, owner_id, history_id, workflow_id, galaxy_id, invocation, is_sync, sync_attempts)
    values (${name}, ${row.state}, '{}', ${OWNER}, ${history!.id}, ${seed.workflowId}, ${`inv-310-${name}`}, '{}', ${row.isSync}, ${row.syncAttempts})
    returning id`
  return analysis!.id as number
}

function catchUp() {
  return Effect.runPromise(requestSyncForUnfinishedAnalyses.pipe(
    Effect.provide(Layer.succeed(Drizzle, drizzle({ client: sql }) as never)),
  ))
}

/**
 * The Sync requests each connect makes (#310), against a live Postgres. It sets
 * a request on every unfinished analysis in the database, so on a local
 * Supabase it reaches the developer's own analyses too, which only brings
 * their next sync forward: the cases read their own rows and a lower bound
 * on the count.
 */
describe.skipIf(!live)('a connect\'s Sync requests in Postgres (#310)', () => {
  it('sets a request on every unfinished analysis whose last sync succeeded, and on none other', async () => {
    await withCleanup(async (tx) => {
      const seed = await version(tx)
      const scheduled = await analysisIn(tx, seed, 'scheduled', { state: 'scheduled', isSync: false, syncAttempts: 0 })
      const unsynced = await analysisIn(tx, seed, 'completed-not-synced', { state: 'completed', isSync: false, syncAttempts: 0 })
      const cancelling = await analysisIn(tx, seed, 'cancelling', { state: 'cancelling', isSync: true, syncAttempts: 0 })
      const finished = await analysisIn(tx, seed, 'finished', { state: 'completed', isSync: true, syncAttempts: 0 })
      const failed = await analysisIn(tx, seed, 'failed', { state: 'failed', isSync: true, syncAttempts: 0 })
      const backingOff = await analysisIn(tx, seed, 'backing-off', { state: 'scheduled', isSync: false, syncAttempts: 3 })

      expect(await catchUp()).toBeGreaterThanOrEqual(3)
      expect(await requestedAt(tx, scheduled)).not.toBeNull()
      expect(await requestedAt(tx, unsynced)).not.toBeNull()
      expect(await requestedAt(tx, cancelling)).not.toBeNull()
      expect(await requestedAt(tx, finished)).toBeNull()
      expect(await requestedAt(tx, failed)).toBeNull()
      expect(await requestedAt(tx, backingOff)).toBeNull()
    })
  })
})
