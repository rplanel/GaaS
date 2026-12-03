import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { drizzle } from 'drizzle-orm/postgres-js'
import { Effect, Layer } from 'effect'
import postgres from 'postgres'
import { afterAll, describe, expect, it } from 'vitest'
import { Drizzle } from '../../../src/runtime/server/utils/drizzle'
import { deleteAnalysis } from '../../../src/runtime/server/utils/grizzle/analyses'
import { AnalysisFiles } from '../../../src/runtime/server/utils/grizzle/analysisFiles'
import { createMockGalaxyLayer, mockGalaxyHistory } from '../fixtures'
import { createServiceRoleClient, DATABASE_URL, missingKeyError, PUBLISHABLE_KEY_CHAIN, resolvePublishableKey, resolveServiceKey, signInAsNewUser } from './supabaseClients'

/**
 * Deleting an analysis against a live Postgres and a live storage (#265):
 * the history row goes, and its foreign keys' cascades take every row
 * hanging off it; the monitoring row stays; the analysis's own files are
 * removed; a file something else points at stays: a Datasets-page file one
 * of its inputs points at, with its `uploaded_datasets` row, and another
 * analysis's output one of its inputs was started from, with that
 * analysis's rows. Its datasets' and outputs' tag links go with them, and a
 * kept dataset keeps its own (#268).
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
 * what is left after, whatever step it stopped at. Without Postgres the file skips, as in CI; with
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

// Runs without Postgres, so CI catches a variable the module starts reading
// that this test does not look for (R4 on !270).
describe('the publishable key chain the database tests read', () => {
  it('holds the variables @nuxtjs/supabase reads its key from, in its order', () => {
    // this package's own dependency; its `exports` name no file to resolve
    const source = readFileSync(fileURLToPath(new URL('../../../node_modules/@nuxtjs/supabase/dist/module.mjs', import.meta.url)), 'utf8')
    const key = source.split('\n').find(line => /^\s*key: process\.env\./.test(line))

    expect(key, 'the module\'s `key: process.env.…` default').toBeDefined()
    expect([...key!.matchAll(/process\.env\.(\w+)/g)].map(match => match[1])).toEqual(PUBLISHABLE_KEY_CHAIN)
  })
})

describe.skipIf(!postgresAnswers)('deleting an analysis in Postgres', () => {
  it('deletes its history and every row hanging off it, tag links included, keeps its monitoring row and every file something else points at, and removes its own files', async () => {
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
    const tagLabel = `name:${key}`
    const uploadedPaths: string[] = []

    // Everything after the user is inside the `try`, so a seed that fails
    // halfway is taken back too (R5 on !270); the `finally` deletes by keys
    // unique to the run, which match nothing that was never written.
    try {
      const upload = async (path: string) => {
        const { data, error } = await supabase.storage.from('analysis_files').upload(path, new Blob([key]))
        if (error || !data)
          throw new Error(`seed upload failed: ${error?.message}`)
        uploadedPaths.push(data.path)
        return data
      }
      const outputFile = await upload(`${key}/output/out.tsv`)
      const datasetsPageFile = await upload(`${key}/datasets-page/in.fasta`)
      const otherOutputFile = await upload(`${key}/other-output/counts.tsv`)
      // the sync sets an output's owner after its upload; a Datasets-page
      // file is the user's own upload
      await sql`update storage.objects set owner = ${owner} where id in (${outputFile.id}, ${datasetsPageFile.id}, ${otherOutputFile.id})`

      const [instance] = await sql`insert into galaxy.instances (url, name) values (${`https://galaxy.test/${key}`}, 'Delete Test Galaxy') returning id`
      const [galaxyUser] = await sql`insert into galaxy."user" (email, instance_id) values (${`run@${key}.test`}, ${instance!.id}) returning id`
      const [version] = await sql`
        insert into galaxy.workflows (galaxy_id, name, revision, revision_uuid, version_key, name_key, user_id, definition, published_by)
        values (${`wf-${key}`}, 'Delete Test Finder', 1, gen_random_uuid(), ${`0.${key}`}, ${`deleteFinder${key.replace(/-/g, '')}`}, ${galaxyUser!.id}, '{"a_galaxy_workflow": "true"}', ${owner})
        returning id`

      /** One analysis in a history of its own, with one job. */
      const seedAnalysis = async (name: string) => {
        const [history] = await sql`insert into galaxy.histories (galaxy_id, name, state, user_id, owner_id) values (${`hist-${name}-${key}`}, ${name}, 'ok', ${galaxyUser!.id}, ${owner}) returning id`
        const [analysis] = await sql`
          insert into galaxy.analyses (name, state, parameters, owner_id, history_id, workflow_id, workflow_revision, galaxy_id, invocation)
          values (${name}, 'scheduled', '{}', ${owner}, ${history!.id}, ${version!.id}, 1, ${`inv-${name}-${key}`}, '{}')
          returning id`
        const [job] = await sql`insert into galaxy.jobs (state, tool_id, owner_id, galaxy_id, step_id, analysis_id) values ('ok', 'cat1', ${owner}, ${`job-${name}-${key}`}, 1, ${analysis!.id}) returning id`
        return { historyId: history!.id as number, analysisId: analysis!.id as number, jobId: job!.id as number }
      }
      const seedDataset = async (historyId: number, name: string, file: { id: string, path: string }) => {
        const [dataset] = await sql`
          insert into galaxy.datasets (owner_id, history_id, uuid, galaxy_metadata, dataset_name, galaxy_id, storage_object_id, storage_path)
          values (${owner}, ${historyId}, gen_random_uuid(), '{"extension": "tsv"}', ${name}, ${`${name}-${historyId}-${key}`}, ${file.id}, ${file.path})
          returning id`
        return dataset!.id as number
      }

      // Another analysis of the same user, which stays: its output is one of
      // the deleted analysis's inputs, as a start request may name any of
      // the caller's own stored files (R2 on !270).
      const other = await seedAnalysis('other')
      const otherOutput = await seedDataset(other.historyId, 'counts.tsv', otherOutputFile)
      await sql`insert into galaxy.analysis_outputs (state, dataset_id, analysis_id, job_id) values ('ok', ${otherOutput}, ${other.analysisId}, ${other.jobId})`

      const deleted = await seedAnalysis('run')
      const [monitoring] = await sql`
        insert into galaxy.analysis_monitoring (analysis_id, owner_id, workflow_id, name, galaxy_invocation_id)
        values (${deleted.analysisId}, ${owner}, ${version!.id}, 'run', ${`inv-run-${key}`})
        returning id`
      const [uploaded] = await sql`
        insert into galaxy.uploaded_datasets (owner_id, dataset_name, storage_object_id)
        values (${owner}, 'in.fasta', ${datasetsPageFile.id})
        returning id`
      // The inputs' rows in the analysis's history point at the files
      // themselves, as `uploadSingleDatasetEffect` writes them: no copy is made.
      const pageInput = await seedDataset(deleted.historyId, 'in.fasta', datasetsPageFile)
      const otherInput = await seedDataset(deleted.historyId, 'counts.tsv', otherOutputFile)
      const output = await seedDataset(deleted.historyId, 'out.tsv', outputFile)
      await sql`insert into galaxy.analysis_inputs (state, dataset_id, analysis_id) values ('ok', ${pageInput}, ${deleted.analysisId}), ('ok', ${otherInput}, ${deleted.analysisId})`
      const [analysisOutput] = await sql`insert into galaxy.analysis_outputs (state, dataset_id, analysis_id, job_id) values ('ok', ${output}, ${deleted.analysisId}, ${deleted.jobId}) returning id`

      // An input and an output dataset carry a tag, as does the output row,
      // and so does the kept analysis's output, which keeps its link (#268).
      const [tag] = await sql`insert into galaxy.tags (label) values (${tagLabel}) returning id`
      await sql`insert into galaxy.datasets_to_tags (dataset_id, tag_id) values (${pageInput}, ${tag!.id}), (${output}, ${tag!.id}), (${otherOutput}, ${tag!.id})`
      await sql`insert into galaxy.analysis_outputs_to_tags (analysis_output_id, tag_id) values (${analysisOutput!.id}, ${tag!.id})`

      const answered = await deleteAnalysis(deleted.analysisId, owner).pipe(
        Effect.provide(Layer.mergeAll(
          Layer.succeed(Drizzle, drizzle({ client: sql })),
          AnalysisFiles.fromClient(user.session),
          createMockGalaxyLayer(mockGalaxyHistory),
        )),
        Effect.runPromise,
      )

      // the endpoint's answer: the deleted analysis row
      expect(answered).toHaveLength(1)
      expect(answered[0]?.id).toBe(deleted.analysisId)

      const left = await sql`
        select
          (select count(*)::int from galaxy.histories where id = ${deleted.historyId}) as histories,
          (select count(*)::int from galaxy.analyses where id = ${deleted.analysisId}) as analyses,
          (select count(*)::int from galaxy.datasets where history_id = ${deleted.historyId}) as datasets,
          (select count(*)::int from galaxy.analysis_inputs where analysis_id = ${deleted.analysisId}) as inputs,
          (select count(*)::int from galaxy.analysis_outputs where analysis_id = ${deleted.analysisId}) as outputs,
          (select count(*)::int from galaxy.jobs where id = ${deleted.jobId}) as jobs`
      expect(left[0]).toEqual({ histories: 0, analyses: 0, datasets: 0, inputs: 0, outputs: 0, jobs: 0 })

      const [kept] = await sql`select analysis_id, outcome from galaxy.analysis_monitoring where id = ${monitoring!.id}`
      expect(kept).toEqual({ analysis_id: null, outcome: 'cancelled' })

      // only the deleted analysis's own output goes
      const objects = await sql`select id from storage.objects where id in (${outputFile.id}, ${datasetsPageFile.id}, ${otherOutputFile.id}) order by name`
      expect(objects.map(({ id }) => id).sort()).toEqual([datasetsPageFile.id, otherOutputFile.id].sort())
      const uploadedLeft = await sql`select id from galaxy.uploaded_datasets where id = ${uploaded!.id}`
      expect(uploadedLeft).toHaveLength(1)
      const otherLeft = await sql`
        select
          (select count(*)::int from galaxy.analyses where id = ${other.analysisId}) as analyses,
          (select count(*)::int from galaxy.datasets where id = ${otherOutput}) as datasets,
          (select count(*)::int from galaxy.analysis_outputs where analysis_id = ${other.analysisId}) as outputs`
      expect(otherLeft[0]).toEqual({ analyses: 1, datasets: 1, outputs: 1 })

      const tagLinksLeft = await sql`
        select
          (select array_agg(dataset_id order by dataset_id) from galaxy.datasets_to_tags where tag_id = ${tag!.id}) as datasets,
          (select count(*)::int from galaxy.analysis_outputs_to_tags where tag_id = ${tag!.id}) as outputs`
      expect(tagLinksLeft[0]).toEqual({ datasets: [otherOutput], outputs: 0 })
    }
    finally {
      if (uploadedPaths.length > 0)
        await supabase.storage.from('analysis_files').remove(uploadedPaths)
      // the links before the tag they name, whose foreign keys do not
      // cascade; and before the histories, in case a link was left behind
      await sql`delete from galaxy.datasets_to_tags where tag_id in (select id from galaxy.tags where label = ${tagLabel})`
      await sql`delete from galaxy.analysis_outputs_to_tags where tag_id in (select id from galaxy.tags where label = ${tagLabel})`
      await sql`delete from galaxy.tags where label = ${tagLabel}`
      await sql`delete from galaxy.analysis_monitoring where owner_id = ${owner}`
      await sql`delete from galaxy.histories where owner_id = ${owner}`
      await sql`delete from galaxy.uploaded_datasets where owner_id = ${owner}`
      await sql`delete from galaxy.workflows where version_key = ${`0.${key}`}`
      await sql`delete from galaxy."user" where email = ${`run@${key}.test`}`
      await sql`delete from galaxy.instances where url = ${`https://galaxy.test/${key}`}`
      await user.deleteUser()
    }
  })
})
