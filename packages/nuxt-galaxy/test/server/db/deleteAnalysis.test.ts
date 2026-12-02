import { drizzle } from 'drizzle-orm/postgres-js'
import { Effect, Layer } from 'effect'
import postgres from 'postgres'
import { afterAll, describe, expect, it } from 'vitest'
import { Drizzle } from '../../../src/runtime/server/utils/drizzle'
import { deleteAnalysis } from '../../../src/runtime/server/utils/grizzle/analyses'
import { AnalysisFiles } from '../../../src/runtime/server/utils/grizzle/analysisFiles'
import { createMockGalaxyLayer, mockGalaxyHistory } from '../fixtures'
import { createServiceRoleClient, DATABASE_URL, missingKeyError, resolvePublishableKey, resolveServiceKey, signInAsNewUser } from './supabaseClients'

/**
 * Deleting an analysis against a live Postgres and a live storage (#265):
 * the history row goes, and its foreign keys' cascades take every row
 * hanging off it; the monitoring row stays; the analysis's own files are
 * removed; a Datasets-page file one of its inputs points at stays, with its
 * `uploaded_datasets` row.
 *
 * The mocked tests in `test/server/utils/grizzle/analyses.test.ts` cover
 * the order of the calls; this one proves what the cascades and the
 * storage-path read do, which only the database can say.
 *
 * Galaxy is mocked. The database is the one `apiRoles.test.ts` uses. The
 * files are removed through a real signed-in user's session, as the
 * endpoint removes them, so the bucket's delete policy is the one that
 * runs: the case owns its files as the sync and the Datasets page leave
 * them, the output set to its owner after a service-role upload. It seeds
 * its own user, rows and files under keys unique to the run and takes back
 * what is left after. Without Postgres the file skips, as in CI; with
 * Postgres and no service or publishable key it fails, for the reason
 * `syncOutputDataset.test.ts` gives.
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
const publishableKey = resolvePublishableKey()

afterAll(async () => {
  await sql.end({ timeout: 1 })
})

describe.skipIf(!postgresAnswers)('deleting an analysis in Postgres', () => {
  it('deletes its history and every row hanging off it, keeps its monitoring row and its Datasets-page input, and removes its own files', async () => {
    if (serviceKey === undefined) {
      throw missingKeyError('the #265 delete test')
    }
    if (publishableKey === undefined) {
      throw missingKeyError('the #265 delete test', 'publishable')
    }
    const supabase = createServiceRoleClient(serviceKey)
    const user = await signInAsNewUser(supabase, publishableKey)
    const owner = user.userId
    const key = `265-${crypto.randomUUID()}`

    const upload = async (path: string) => {
      const { data, error } = await supabase.storage.from('analysis_files').upload(path, new Blob([key]))
      if (error || !data)
        throw new Error(`seed upload failed: ${error?.message}`)
      return data
    }
    const outputFile = await upload(`${key}/output/out.tsv`)
    const datasetsPageFile = await upload(`${key}/datasets-page/in.fasta`)
    // the sync sets an output's owner after its upload; a Datasets-page file
    // is the user's own upload
    await sql`update storage.objects set owner = ${owner} where id in (${outputFile.id}, ${datasetsPageFile.id})`
    const [instance] = await sql`insert into galaxy.instances (url, name) values (${`https://galaxy.test/${key}`}, 'Delete Test Galaxy') returning id`
    const [galaxyUser] = await sql`insert into galaxy."user" (email, instance_id) values (${`run@${key}.test`}, ${instance!.id}) returning id`
    const [version] = await sql`
      insert into galaxy.workflows (galaxy_id, name, revision, revision_uuid, version_key, name_key, user_id, definition, published_by)
      values (${`wf-${key}`}, 'Delete Test Finder', 1, gen_random_uuid(), ${`0.${key}`}, ${`deleteFinder${key.replace(/-/g, '')}`}, ${galaxyUser!.id}, '{"a_galaxy_workflow": "true"}', ${owner})
      returning id`
    const [history] = await sql`insert into galaxy.histories (galaxy_id, name, state, user_id, owner_id) values (${`hist-${key}`}, 'run', 'ok', ${galaxyUser!.id}, ${owner}) returning id`
    const [analysis] = await sql`
      insert into galaxy.analyses (name, state, parameters, owner_id, history_id, workflow_id, workflow_revision, galaxy_id, invocation)
      values ('run', 'scheduled', '{}', ${owner}, ${history!.id}, ${version!.id}, 1, ${`inv-${key}`}, '{}')
      returning id`
    const [monitoring] = await sql`
      insert into galaxy.analysis_monitoring (analysis_id, owner_id, workflow_id, name, galaxy_invocation_id)
      values (${analysis!.id}, ${owner}, ${version!.id}, 'run', ${`inv-${key}`})
      returning id`
    const [job] = await sql`insert into galaxy.jobs (state, tool_id, owner_id, galaxy_id, step_id, analysis_id) values ('ok', 'cat1', ${owner}, ${`job-${key}`}, 1, ${analysis!.id}) returning id`
    const [uploaded] = await sql`
      insert into galaxy.uploaded_datasets (owner_id, dataset_name, storage_object_id)
      values (${owner}, 'in.fasta', ${datasetsPageFile.id})
      returning id`
    // The input's row in the analysis's history points at the Datasets-page
    // file itself, as `uploadSingleDatasetEffect` writes it: no copy is made.
    const [input] = await sql`
      insert into galaxy.datasets (owner_id, history_id, uuid, galaxy_metadata, dataset_name, galaxy_id, storage_object_id, storage_path)
      values (${owner}, ${history!.id}, gen_random_uuid(), '{"extension": "fasta"}', 'in.fasta', ${`in-${key}`}, ${datasetsPageFile.id}, ${datasetsPageFile.path})
      returning id`
    const [output] = await sql`
      insert into galaxy.datasets (owner_id, history_id, uuid, galaxy_metadata, dataset_name, galaxy_id, storage_object_id, storage_path)
      values (${owner}, ${history!.id}, gen_random_uuid(), '{"extension": "tsv"}', 'out.tsv', ${`out-${key}`}, ${outputFile.id}, ${outputFile.path})
      returning id`
    await sql`insert into galaxy.analysis_inputs (state, dataset_id, analysis_id) values ('ok', ${input!.id}, ${analysis!.id})`
    await sql`insert into galaxy.analysis_outputs (state, dataset_id, analysis_id, job_id) values ('ok', ${output!.id}, ${analysis!.id}, ${job!.id})`

    try {
      const deleted = await deleteAnalysis(analysis!.id, owner).pipe(
        Effect.provide(Layer.mergeAll(
          Layer.succeed(Drizzle, drizzle({ client: sql })),
          AnalysisFiles.fromClient(user.session),
          createMockGalaxyLayer(mockGalaxyHistory),
        )),
        Effect.runPromise,
      )

      // the endpoint's answer: the deleted analysis row
      expect(deleted).toHaveLength(1)
      expect(deleted[0]?.id).toBe(analysis!.id)

      const left = await sql`
        select
          (select count(*)::int from galaxy.histories where id = ${history!.id}) as histories,
          (select count(*)::int from galaxy.analyses where id = ${analysis!.id}) as analyses,
          (select count(*)::int from galaxy.datasets where history_id = ${history!.id}) as datasets,
          (select count(*)::int from galaxy.analysis_inputs where analysis_id = ${analysis!.id}) as inputs,
          (select count(*)::int from galaxy.analysis_outputs where analysis_id = ${analysis!.id}) as outputs,
          (select count(*)::int from galaxy.jobs where id = ${job!.id}) as jobs`
      expect(left[0]).toEqual({ histories: 0, analyses: 0, datasets: 0, inputs: 0, outputs: 0, jobs: 0 })

      const [kept] = await sql`select analysis_id, outcome from galaxy.analysis_monitoring where id = ${monitoring!.id}`
      expect(kept).toEqual({ analysis_id: null, outcome: 'cancelled' })

      const objects = await sql`select id from storage.objects where id in (${outputFile.id}, ${datasetsPageFile.id})`
      expect(objects.map(({ id }) => id)).toEqual([datasetsPageFile.id])
      const uploadedLeft = await sql`select id from galaxy.uploaded_datasets where id = ${uploaded!.id}`
      expect(uploadedLeft).toHaveLength(1)
    }
    finally {
      await supabase.storage.from('analysis_files').remove([outputFile.path, datasetsPageFile.path])
      await sql`delete from galaxy.analysis_monitoring where id = ${monitoring!.id}`
      await sql`delete from galaxy.histories where id = ${history!.id}`
      await sql`delete from galaxy.uploaded_datasets where id = ${uploaded!.id}`
      await sql`delete from galaxy.workflows where id = ${version!.id}`
      await sql`delete from galaxy."user" where id = ${galaxyUser!.id}`
      await sql`delete from galaxy.instances where id = ${instance!.id}`
      await user.deleteUser()
    }
  })
})
