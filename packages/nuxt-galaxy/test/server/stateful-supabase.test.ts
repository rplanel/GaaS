import type { SupabaseRow } from './fixtures'
import { describe, expect, it } from 'vitest'
import { createStatefulSupabase } from './fixtures'

// Pins the grammar of `createStatefulSupabase` (see #225): every behaviour
// the double answers with is exercised here directly, with the chain a
// production query actually issues, so no behaviour is pinned only by the
// happy path of a flow test. Each test names the line of the double it
// keeps; break that line and the test must fail.

/** Reads `id` out of every row, for an assertion on ids alone. */
function ids(rows: SupabaseRow[] | null): number[] {
  return (rows ?? []).map(row => row.id as number)
}

describe('the stateful Supabase double', () => {
  describe('the batch page query', () => {
    it('answers only unsynced, due rows: a synced-and-terminal row and a not-yet-due row stay out', async () => {
      const now = new Date().toISOString()
      const dueNow = { id: 1, is_sync: false, state: 'scheduled', next_sync_at: null }
      const dueByLte = { id: 2, is_sync: false, state: 'ready', next_sync_at: '2000-01-01T00:00:00.000Z' }
      // Fails both conditions of the first group (`or(...)` is a
      // disjunction), so no answer of the second can save it.
      const syncedAndTerminal = { id: 3, is_sync: true, state: 'ok', next_sync_at: null }
      // Passes the first group but neither condition of the second, so the
      // groups AND together and it stays out.
      const notDueYet = { id: 4, is_sync: false, state: 'scheduled', next_sync_at: `2999-01-01T00:00:00.000Z` }
      // Each of these is admitted to the first group by one condition
      // alone, as PostgREST's disjunction reads them, so a broken
      // condition has a row that notices: `state.in.(…)` for the first,
      // `is_sync.eq.false` for the second.
      const admittedByState = { id: 5, is_sync: true, state: 'scheduled', next_sync_at: null }
      const admittedBySync = { id: 6, is_sync: false, state: 'ok', next_sync_at: null }
      // No `next_sync_at` column at all: Postgres would answer null for
      // an unset column, and the double reads a missing one the same way,
      // so this row is due by the same `is.null`.
      const dueWithoutColumn = { id: 7, is_sync: false, state: 'scheduled' }
      const { supabase } = createStatefulSupabase({
        analyses: [dueNow, dueByLte, syncedAndTerminal, notDueYet, admittedByState, admittedBySync, dueWithoutColumn],
      })

      const { data, error } = await supabase
        .schema('galaxy')
        .from('analyses')
        .select('id, owner_id')
        .or('is_sync.eq.false,state.in.(new,requires_materialization,ready,scheduled,cancelling)')
        .or(`next_sync_at.is.null,next_sync_at.lte.${now}`)
        .gt('id', 0)
        .order('id', { ascending: true })
        .limit(20)

      expect(error).toBeNull()
      // The rows answer in `id` order, the one order the page asks for
      // (#239), and the rows the filter admits keep their seed order
      // under it.
      expect(data).toEqual([dueNow, dueByLte, admittedByState, admittedBySync, dueWithoutColumn])
    })

    it('answers a row with a stored sync request whatever its is_sync, state and next_sync_at say (#237)', async () => {
      const now = new Date().toISOString()
      // Finished, synced and waiting out a backoff: taken up only through
      // its stored request.
      const requestedAndBackedOff = {
        id: 1,
        is_sync: true,
        state: 'completed',
        next_sync_at: '2999-01-01T00:00:00.000Z',
        sync_requested_at: '2026-11-09T00:00:00.000Z',
      }
      // Admitted to the second group by `next_sync_at.is.null`, but no
      // request: without one, the first group keeps it out.
      const syncedWithoutRequest = {
        id: 2,
        is_sync: true,
        state: 'completed',
        next_sync_at: null,
        sync_requested_at: null,
      }
      const { supabase } = createStatefulSupabase({
        analyses: [requestedAndBackedOff, syncedWithoutRequest],
      })

      const { data, error } = await supabase
        .schema('galaxy')
        .from('analyses')
        .select('id, owner_id')
        .or('sync_requested_at.not.is.null,is_sync.eq.false,state.in.(new,requires_materialization,ready,scheduled,cancelling)')
        .or(`sync_requested_at.not.is.null,next_sync_at.is.null,next_sync_at.lte.${now}`)
        .gt('id', 0)
        .order('id', { ascending: true })
        .limit(20)

      expect(error).toBeNull()
      expect(ids(data)).toEqual([requestedAndBackedOff.id])
    })
  })

  describe('the sync-request clear (#237)', () => {
    it('clears only the request the attempt was already holding, by the lte bound on the chain', async () => {
      // One request from before the attempt (cleared) and one made during
      // it, after the attempt started (kept): the `lte` bound is what
      // tells them apart.
      const heldRequest = { id: 1, sync_requested_at: '2026-11-09T00:00:00.000Z' }
      const duringAttemptRequest = { id: 2, sync_requested_at: '2999-01-01T00:00:00.000Z' }
      const { supabase, rows, calls } = createStatefulSupabase({
        analyses: [heldRequest, duringAttemptRequest],
      })

      const attemptStartedAt = '2026-11-09T00:00:01.000Z'
      await supabase
        .schema('galaxy')
        .from('analyses')
        .update({ sync_requested_at: null })
        .eq('id', 1)
        .lte('sync_requested_at', attemptStartedAt)

      expect(calls.lte).toContainEqual(['sync_requested_at', attemptStartedAt])
      // The pre-attempt request is cleared; the one made during the
      // attempt outlives it.
      expect(rows('analyses').map(row => row.sync_requested_at)).toEqual([null, '2999-01-01T00:00:00.000Z'])
    })
  })

  describe('gt', () => {
    it('answers a page with only the rows after the keyset cursor, the cursor being the last id the page before it returned (#239)', async () => {
      const { supabase } = createStatefulSupabase({
        analyses: [
          { id: 9 },
          { id: 100 },
          { id: 101 },
        ],
      })

      const page = (afterId: number) =>
        supabase.schema('galaxy').from('analyses').select().order('id', { ascending: true }).gt('id', afterId).limit(2)

      const first = await page(0)
      // 100 is the last id the first page returned: the next page starts
      // after it, whatever the rows before it have done since — an
      // analysis that stops being due mid-run cannot shift another row
      // out of reach.
      const second = await page(100)

      expect(ids(first.data)).toEqual([9, 100])
      expect(ids(second.data)).toEqual([101])
    })

    it('compares the cursor numerically, not as a string', async () => {
      const { supabase } = createStatefulSupabase({
        analyses: [
          { id: 9 },
          { id: 100 },
          { id: 101 },
        ],
      })

      const { data } = await supabase
        .schema('galaxy')
        .from('analyses')
        .select()
        .order('id', { ascending: true })
        .gt('id', 9)
        .limit(2)

      // As strings, '100' would not read greater than '9', and the page
      // after the cursor would be empty.
      expect(ids(data)).toEqual([100, 101])
    })
  })

  describe('rpc', () => {
    it('answers options.rpc one call per entry, in call order', async () => {
      const { supabase } = createStatefulSupabase(
        { analyses: [] },
        {
          rpc: [
            { data: { locked: true }, error: null },
            { data: null, error: { message: 'lock refused' } },
          ],
        },
      )

      const first = await supabase.schema('galaxy').rpc('acquire_sync_lock', { p_analysis_id: 1, p_ttl_seconds: 900 })
      const second = await supabase.schema('galaxy').rpc('acquire_sync_lock', { p_analysis_id: 2, p_ttl_seconds: 900 })

      expect(first).toEqual({ data: { locked: true }, error: null })
      expect(second).toEqual({ data: null, error: { message: 'lock refused' } })
    })

    it('refuses an rpc call once the answer queue runs out, naming the rpc', async () => {
      const { supabase } = createStatefulSupabase(
        { analyses: [] },
        { rpc: [{ data: { locked: true }, error: null }] },
      )

      await supabase.schema('galaxy').rpc('acquire_sync_lock')
      expect(() => supabase.schema('galaxy').rpc('acquire_sync_lock')).toThrow(/acquire_sync_lock/)
    })

    it('grants every rpc call when no answers are configured, as acquire_sync_lock is', async () => {
      const { supabase } = createStatefulSupabase({ analyses: [] })

      // The default answer is the `locked_at` the real RPC returns: a
      // timestamptz, so the lock is granted.
      const granted = await supabase.schema('galaxy').rpc('acquire_sync_lock')
      expect(granted.error).toBeNull()
      expect(granted.data).toEqual(expect.any(String))
      expect(Number.isNaN(new Date(granted.data as string).getTime())).toBe(false)
    })
  })

  describe('a dotted eq', () => {
    // Every case reads the same five datasets rows, all in one history, as
    // the output sync's lookup reads them. `otherJob` comes first: the
    // double's `maybeSingle` answers the first row however many match, so a
    // dotted `eq` that filtered nothing would answer it for every lookup.
    // `severalJobs` lists job 21's output before job 20's, so an embed
    // answered unfiltered puts job 21's row at `analysis_outputs[0]`, the
    // row the sync reads as this job's (MR !266 R5: it rewrote job 21's
    // output to job 42's state).
    function datasetsWorld() {
      const matching = {
        id: 1,
        history_id: 10,
        galaxy_id: 'dataset-1',
        analysis_outputs: [{ id: 5, state: 'ok', job_id: 20 }],
      }
      // Only another job's output points back at this row
      const otherJob = {
        id: 2,
        history_id: 10,
        galaxy_id: 'dataset-2',
        analysis_outputs: [{ id: 6, state: 'ok', job_id: 21 }],
      }
      const severalJobs = {
        id: 3,
        history_id: 10,
        galaxy_id: 'dataset-3',
        analysis_outputs: [{ id: 7, state: 'ok', job_id: 21 }, { id: 8, state: 'running', job_id: 20 }],
      }
      // No output row points back at either row below — an empty embed and
      // none seeded at all — which is what #263's orphaned dataset row is.
      const noOutputs = { id: 4, history_id: 10, galaxy_id: 'dataset-4', analysis_outputs: [] }
      const orphaned = { id: 5, history_id: 10, galaxy_id: 'dataset-5' }
      const world = createStatefulSupabase({
        datasets: [otherJob, severalJobs, matching, noOutputs, orphaned],
      })
      const lookup = (embed: string, galaxyId: string) => world.supabase
        .schema('galaxy')
        .from('datasets')
        .select(`id, storage_object_id, ${embed}(id, state)`)
        .eq('history_id', 10)
        .eq('galaxy_id', galaxyId)
        .eq('analysis_outputs.job_id', 20)
        .maybeSingle()
      return { ...world, lookup, matching, otherJob, severalJobs, noOutputs, orphaned }
    }

    it('filters a !left embed to the job\'s output and keeps every parent, as the output sync reads it (#263)', async () => {
      const { lookup, rows, matching, otherJob, severalJobs, noOutputs, orphaned } = datasetsWorld()

      const { data, error } = await lookup('analysis_outputs!left', 'dataset-1')
      expect(error).toBeNull()
      expect(data).toEqual(matching)

      // Another job's output on the same dataset row: the row comes back,
      // its embed emptied — the orphaned row for this job, not no row
      const { data: wrongJob } = await lookup('analysis_outputs!left', 'dataset-2')
      expect(wrongJob).toEqual({ ...otherJob, analysis_outputs: [] })

      // Several outputs, one of them this job's: only that one comes back
      const { data: oneOfSeveral } = await lookup('analysis_outputs!left', 'dataset-3')
      expect(oneOfSeveral).toEqual({ ...severalJobs, analysis_outputs: [{ id: 8, state: 'running', job_id: 20 }] })

      // No embedded rows, either way the world says it
      const { data: noEmbed } = await lookup('analysis_outputs!left', 'dataset-4')
      expect(noEmbed).toEqual(noOutputs)
      const { data: orphan } = await lookup('analysis_outputs!left', 'dataset-5')
      expect(orphan).toEqual(orphaned)

      // A read filters what it answers, never the table: the stored rows
      // keep every output they were seeded with
      expect(rows('datasets').find(row => row.id === 3)?.analysis_outputs).toHaveLength(2)
      expect(rows('datasets').find(row => row.id === 2)?.analysis_outputs).toHaveLength(1)
    })

    it('reads an unhinted embed as !left, as PostgREST does: the parent stays', async () => {
      const { lookup, otherJob, severalJobs, orphaned } = datasetsWorld()

      const { data: wrongJob } = await lookup('analysis_outputs', 'dataset-2')
      expect(wrongJob).toEqual({ ...otherJob, analysis_outputs: [] })
      const { data: oneOfSeveral } = await lookup('analysis_outputs', 'dataset-3')
      expect(oneOfSeveral).toEqual({ ...severalJobs, analysis_outputs: [{ id: 8, state: 'running', job_id: 20 }] })
      const { data: orphan } = await lookup('analysis_outputs', 'dataset-5')
      expect(orphan).toEqual(orphaned)
    })

    it('drops a parent whose !inner embed the filter leaves empty, and filters the embed of one it keeps', async () => {
      const { lookup, matching, severalJobs } = datasetsWorld()

      const { data, error } = await lookup('analysis_outputs!inner', 'dataset-1')
      expect(error).toBeNull()
      expect(data).toEqual(matching)

      const { data: oneOfSeveral } = await lookup('analysis_outputs!inner', 'dataset-3')
      expect(oneOfSeveral).toEqual({ ...severalJobs, analysis_outputs: [{ id: 8, state: 'running', job_id: 20 }] })

      // Another job's output only, an empty embed, none seeded: no row
      for (const galaxyId of ['dataset-2', 'dataset-4', 'dataset-5']) {
        const { data: dropped, error: droppedError } = await lookup('analysis_outputs!inner', galaxyId)
        expect(droppedError).toBeNull()
        expect(dropped).toBeNull()
      }
    })

    it('filters a to-one embed to its row or null, and drops the parent under !inner, under an alias too', async () => {
      const matching = { id: 1, job_id: 20, datasets: { id: 11, galaxy_id: 'dataset-1' } }
      const other = { id: 2, job_id: 20, datasets: { id: 12, galaxy_id: 'dataset-2' } }
      const aliased = { id: 3, job_id: 21, dataset: { id: 13, galaxy_id: 'dataset-1' } }
      const { supabase } = createStatefulSupabase({ analysis_outputs: [other, matching, aliased] })
      const outputs = (select: string, column: string) => supabase
        .schema('galaxy')
        .from('analysis_outputs')
        .select(select)
        .eq(column, 'dataset-1')
        .order('id', { ascending: true })

      const { data: inner } = await outputs('id, datasets!inner(id, galaxy_id)', 'datasets.galaxy_id')
      expect(inner).toEqual([matching])

      const { data: left } = await outputs('id, datasets!left(id, galaxy_id)', 'datasets.galaxy_id')
      expect(left).toEqual([matching, { ...other, datasets: null }, aliased])

      // The rows come back under the alias, and the filter names the alias
      const { data: byAlias } = await outputs('id, dataset:datasets!fk_dataset!inner(id, galaxy_id)', 'dataset.galaxy_id')
      expect(byAlias).toEqual([aliased])
    })

    it('refuses a dotted eq on an embed the select does not name, as PostgREST does (PGRST108)', () => {
      const { supabase } = createStatefulSupabase({ datasets: [{ id: 1, analysis_outputs: [] }] })

      const query = supabase.schema('galaxy').from('datasets').select('id').eq('analysis_outputs.job_id', 20)

      expect(() => query.maybeSingle()).toThrow('the select does not embed it')
    })

    it('refuses a dotted eq it does not model: in a write, or more than one embed deep', () => {
      const { supabase } = createStatefulSupabase({ datasets: [] })

      expect(() => supabase.schema('galaxy').from('datasets').update({ dataset_name: 'renamed.tsv' }).eq('analysis_outputs.job_id', 20))
        .toThrow('in a write')
      expect(() => supabase.schema('galaxy').from('datasets').select('id, analysis_outputs(id, jobs(id))').eq('analysis_outputs.jobs.id', 20))
        .toThrow('one embed deep')
    })
  })

  describe('numeric comparisons', () => {
    it('orders ids numerically: 9 sorts before 100, not after it', async () => {
      const { supabase } = createStatefulSupabase({
        analyses: [
          { id: 100 },
          { id: 9 },
          { id: 50 },
        ],
      })

      const { data } = await supabase.schema('galaxy').from('analyses').select().order('id', { ascending: true })

      expect(ids(data)).toEqual([9, 50, 100])
    })

    it('compares a numeric or bound numerically, not as a string', async () => {
      const { supabase } = createStatefulSupabase({
        analyses: [
          { id: 9, sync_attempts: 9 },
          { id: 100, sync_attempts: 100 },
          { id: 101, sync_attempts: 101 },
        ],
      })

      const { data } = await supabase.schema('galaxy').from('analyses').select().or('sync_attempts.lte.100')

      // As strings, '9' would read greater than '100' and stay out.
      expect(ids(data)).toEqual([9, 100])
    })
  })

  describe('not, neq and limit', () => {
    it('answers the stderr query: the first row whose stderr is neither null nor empty', async () => {
      const { supabase } = createStatefulSupabase({
        jobs: [
          { id: 1, analysis_id: 10, owner_id: 'owner-uuid-1', stderr: null },
          { id: 2, analysis_id: 10, owner_id: 'owner-uuid-1', stderr: '' },
          { id: 3, analysis_id: 10, owner_id: 'owner-uuid-1', stderr: 'the failure' },
          { id: 4, analysis_id: 10, owner_id: 'owner-uuid-1', stderr: 'another failure' },
          { id: 5, analysis_id: 11, owner_id: 'owner-uuid-1', stderr: 'another analysis' },
        ],
      })

      const { data, error } = await supabase
        .schema('galaxy')
        .from('jobs')
        .select('stderr')
        .eq('analysis_id', 10)
        .eq('owner_id', 'owner-uuid-1')
        .not('stderr', 'is', null)
        .neq('stderr', '')
        .order('id', { ascending: true })
        .limit(1)
      // `getAnalysisStderrEffect` ends with `.maybeSingle()`, dropped
      // here so the row count stays observable and `limit` is pinned.

      expect(error).toBeNull()
      // The double answers whole rows: `select('stderr')` projects nothing,
      // which the fixture documents as deliberate.
      expect(data).toEqual([{
        id: 3,
        analysis_id: 10,
        owner_id: 'owner-uuid-1',
        stderr: 'the failure',
      }])
    })
  })

  describe('the unseeded-table refusal', () => {
    it('refuses a table it was not seeded with, naming the table', () => {
      const { supabase } = createStatefulSupabase({ analyses: [] })
      const from = supabase.from as unknown as (table: string) => unknown

      expect(() => from('no_such_table')).toThrow(/no_such_table/)
    })

    it('holds sync_locks and analysis_monitoring empty, since every sync needs them', async () => {
      const { supabase } = createStatefulSupabase({ analyses: [] })

      const locks = await supabase.schema('galaxy').from('sync_locks').select()
      const monitoring = await supabase.schema('galaxy').from('analysis_monitoring').select()

      expect(locks.data).toEqual([])
      expect(monitoring.data).toEqual([])
    })
  })

  describe('order with nulls', () => {
    // A null, a later and an earlier timestamp, so a null-first and a
    // null-last sort each have two rows that could disagree.
    const rows = [
      { id: 1, next_sync_at: '2001-01-01T00:00:00.000Z' },
      { id: 2, next_sync_at: null },
      { id: 3, next_sync_at: '2000-01-01T00:00:00.000Z' },
    ]

    it('puts nulls first under a descending order, as Postgres does under DESC', async () => {
      const { supabase } = createStatefulSupabase({ analyses: rows })

      const { data } = await supabase.schema('galaxy').from('analyses').select().order('next_sync_at', { ascending: false })

      expect(ids(data)).toEqual([2, 1, 3])
    })

    it('puts nulls last under an ascending order, as Postgres does under ASC', async () => {
      const { supabase } = createStatefulSupabase({ analyses: rows })

      const { data } = await supabase.schema('galaxy').from('analyses').select().order('next_sync_at', { ascending: true })

      expect(ids(data)).toEqual([3, 1, 2])
    })
  })
})
