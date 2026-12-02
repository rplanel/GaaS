import type * as bt from 'blendtype'
import type { Layer } from 'effect'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { Effect } from 'effect'
import postgres from 'postgres'
import { afterAll, describe, expect, it } from 'vitest'
import { syncOutputDatasetEffect } from '../../../src/runtime/server/utils/grizzle/sync/output'
import { createRoutedGalaxyLayer, mockGalaxyDataset } from '../fixtures'
import { CLIENT_FALLBACKS, createServiceRoleClient, DATABASE_URL, missingServiceKeyError, resolveServiceKey } from './serviceRole'

/**
 * An orphaned output dataset row — a `galaxy.datasets` row whose
 * `analysis_outputs` row was never written, which is what an attempt
 * stopped between the sync's two writes leaves behind (#263) — healed by
 * one attempt against a live Postgres and its real
 * unique(history_id, galaxy_id) constraint.
 *
 * The mocked tests in `test/server/utils/grizzle/sync/output.test.ts` cover
 * what an attempt writes; this one proves those writes go through, where
 * the code before #263 answered `Insert dataset failed: duplicate key
 * value violates unique constraint` and backed off forever.
 *
 * The seed rides the same connection as `apiRoles.test.ts` — the local
 * Supabase, or `GALAXY_DRIZZLE_DATABASE_URL` — but the effect under test
 * runs through a real service-role Supabase client, the way the sync task
 * runs it, so its writes cannot live in that harness's rolled-back
 * transaction: the case seeds its own rows under keys unique to the run
 * and deletes them after.
 *
 * The client takes its URL from `SUPABASE_URL` or `NUXT_PUBLIC_SUPABASE_URL`,
 * else the local Supabase's, and its service key from the first variable
 * of `SERVICE_KEY_CHAIN` (`serviceRole.ts`, which the analysis delete's
 * database test shares) that holds one, in the environment or else in
 * this package's `.env` (gitignored; the file the bins read). That chain
 * is `createServiceRoleSupabaseClient`'s with its two runtime-config
 * sources, `supabase.secretKey` and `supabase.serviceKey`, replaced by the
 * variables `@nuxtjs/supabase` fills them from. A key an app writes into
 * its own `nuxt.config` has no equivalent in a bare test, so this one
 * cannot find it.
 *
 * Without Postgres the file skips, as every database test does and as CI
 * needs: it has neither Postgres nor a key. When Postgres answers but no
 * key is found, the case fails rather than skip. A skip there is a green
 * run in which the #263 regression test never ran — the state of every
 * fresh worktree, whose `.env` git does not hold (MR !266 R6) — and a
 * warning beside a green run goes unread. Postgres answering means the
 * machine is set up for the database tests, so a missing key is this
 * test's setup left half done, which the failure names; skipping on
 * purpose stays one variable away, as the package `AGENTS.md` says: point
 * `GALAXY_DRIZZLE_DATABASE_URL` at a closed port.
 */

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

const postgresAnswers = await reachable()
const serviceKey = resolveServiceKey()

afterAll(async () => {
  await sql.end({ timeout: 1 })
})

// Runs without Postgres, so CI catches the drift R6 found: a variable the
// client starts reading that `serviceRole.ts` does not look for.
describe('the service key chain the database tests read', () => {
  it('holds createServiceRoleSupabaseClient\'s own fallbacks, in its order', () => {
    const source = readFileSync(fileURLToPath(new URL('../../../src/runtime/server/utils/grizzle/supabase.ts', import.meta.url)), 'utf8')
    const client = source.slice(source.indexOf('export function createServiceRoleSupabaseClient'))
    const start = client.indexOf('const secretKey =')
    const end = client.indexOf('const serviceKey', start)
    const secretKey = start === -1 || end === -1 ? undefined : client.slice(start, end)

    expect(secretKey, 'the client\'s `const secretKey = …` expression').toBeDefined()
    expect([...secretKey!.matchAll(/process\.env\.(\w+)/g)].map(match => match[1])).toEqual(CLIENT_FALLBACKS)
  })
})

interface Seeded {
  owner: string
  instanceId: number
  galaxyUserId: number
  versionId: number
  historyId: number
  analysisId: number
  jobId: number
  /** The orphaned row: a dataset of the analysis's history with no analysis_outputs row. */
  datasetId: number
  galaxyDatasetId: string
}

/** Every row the case needs, under keys unique to the run. */
async function seed(): Promise<Seeded> {
  const key = `263-${crypto.randomUUID()}`
  const owner = crypto.randomUUID()
  await sql`insert into auth.users (id) values (${owner})`
  const [instance] = await sql`insert into galaxy.instances (url, name) values (${`https://galaxy.test/${key}`}, 'Orphan Test Galaxy') returning id`
  const [galaxyUser] = await sql`insert into galaxy."user" (email, instance_id) values (${`run@${key}.test`}, ${instance!.id}) returning id`
  const [version] = await sql`
    insert into galaxy.workflows (galaxy_id, name, revision, revision_uuid, version_key, name_key, user_id, definition, published_by)
    values (${`wf-${key}`}, 'Orphan Test Finder', 1, gen_random_uuid(), ${`0.${key}`}, ${`orphanFinder${key.replace(/-/g, '')}`}, ${galaxyUser!.id}, '{"a_galaxy_workflow": "true"}', ${owner})
    returning id`
  const [history] = await sql`insert into galaxy.histories (galaxy_id, name, state, user_id, owner_id) values (${`hist-${key}`}, 'run', 'ok', ${galaxyUser!.id}, ${owner}) returning id`
  const [analysis] = await sql`
    insert into galaxy.analyses (name, state, parameters, owner_id, history_id, workflow_id, workflow_revision, galaxy_id, invocation)
    values ('run', 'scheduled', '{}', ${owner}, ${history!.id}, ${version!.id}, 1, ${`inv-${key}`}, '{}')
    returning id`
  const [job] = await sql`insert into galaxy.jobs (state, tool_id, owner_id, galaxy_id, step_id, analysis_id) values ('running', 'cat1', ${owner}, ${`job-${key}`}, 1, ${analysis!.id}) returning id`
  const galaxyDatasetId = `ds-${key}`
  const [dataset] = await sql`
    insert into galaxy.datasets (owner_id, history_id, uuid, galaxy_metadata, dataset_name, galaxy_id)
    values (${owner}, ${history!.id}, gen_random_uuid(), '{"extension": "tsv"}', 'orphaned.tsv', ${galaxyDatasetId})
    returning id`
  return {
    owner,
    instanceId: instance!.id,
    galaxyUserId: galaxyUser!.id,
    versionId: version!.id,
    historyId: history!.id,
    analysisId: analysis!.id,
    jobId: job!.id,
    datasetId: dataset!.id,
    galaxyDatasetId,
  }
}

/** Takes the seed's rows back out, in the order their foreign keys allow. */
async function unseed(seeded: Seeded) {
  await sql`delete from galaxy.analysis_outputs where dataset_id = ${seeded.datasetId}`
  await sql`delete from galaxy.jobs where analysis_id = ${seeded.analysisId}`
  await sql`delete from galaxy.analyses where id = ${seeded.analysisId}`
  // The history's datasets go with it, by cascade; the analysis_outputs
  // rows with them.
  await sql`delete from galaxy.histories where id = ${seeded.historyId}`
  await sql`delete from galaxy.workflows where id = ${seeded.versionId}`
  await sql`delete from galaxy."user" where id = ${seeded.galaxyUserId}`
  await sql`delete from galaxy.instances where id = ${seeded.instanceId}`
  await sql`delete from auth.users where id = ${seeded.owner}`
}

describe.skipIf(!postgresAnswers)('an orphaned output dataset row in Postgres', () => {
  it('is completed by one attempt, not refused by the unique(history_id, galaxy_id) constraint', async () => {
    // Fails rather than skip: see the head of the file. Names the
    // variables only, never a value.
    // Fails rather than skip: see the head of the file.
    if (serviceKey === undefined) {
      throw missingServiceKeyError('the #263 regression test')
    }
    const supabase = createServiceRoleClient(serviceKey)

    const seeded = await seed()
    try {
      // Galaxy still has the dataset running: nothing to download, so the
      // attempt is only its two database writes. The uuid is a real one:
      // on the code before #263 the attempt reached the second dataset
      // insert, and a valid uuid lets it fail on the
      // unique(history_id, galaxy_id) constraint — the loop the ticket
      // describes — rather than on the uuid column first.
      const galaxyDataset = { ...mockGalaxyDataset, uuid: crypto.randomUUID(), state: 'running' as bt.DatasetState }
      const galaxyLayer: Layer.Layer<bt.GalaxyFetch> = createRoutedGalaxyLayer({
        [`contents/${seeded.galaxyDatasetId}`]: galaxyDataset,
      })

      await Effect.runPromise(syncOutputDatasetEffect(
        seeded.galaxyDatasetId,
        seeded.analysisId,
        seeded.historyId,
        seeded.jobId,
        seeded.owner,
        supabase,
        galaxyLayer,
      ))

      const datasetRows = await sql`
        select id, dataset_name, storage_object_id from galaxy.datasets
        where history_id = ${seeded.historyId} and galaxy_id = ${seeded.galaxyDatasetId}`
      // One row, the orphaned one updated where it stands — not a second
      // one the constraint would have refused.
      expect(datasetRows).toHaveLength(1)
      expect(datasetRows[0]?.id).toBe(seeded.datasetId)
      expect(datasetRows[0]?.dataset_name).toBe(galaxyDataset.name)
      expect(datasetRows[0]?.storage_object_id).toBeNull()

      const outputRows = await sql`
        select state, analysis_id, job_id from galaxy.analysis_outputs
        where dataset_id = ${seeded.datasetId} and job_id = ${seeded.jobId}`
      expect(outputRows).toHaveLength(1)
      expect(outputRows[0]?.state).toBe('running')
      expect(outputRows[0]?.analysis_id).toBe(seeded.analysisId)
    }
    finally {
      await unseed(seeded)
    }
  })
})
