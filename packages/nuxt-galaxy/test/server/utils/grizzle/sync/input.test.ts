import type * as bt from 'blendtype'
import type { SupabaseRow } from '../../../fixtures'
import { GalaxyApiError } from 'blendtype'
import { Effect } from 'effect'
import { describe, expect, it } from 'vitest'
import { syncInputDatasetsEffect, SyncInputError } from '../../../../../src/runtime/server/utils/grizzle/sync/input'
import { createFailingGalaxyLayer, createLogCaptureLayer, createRecordingRoutedGalaxyLayer, createStatefulSupabase, expectFailureOf, mockGalaxyDataset } from '../../../fixtures'

const HISTORY_GALAXY_ID = 'galaxy-history-1'
/**
 * The analysis's history row. Not the analysis id (1), and seeded after a
 * history whose id is the analysis's, so a lookup by the wrong id, or by
 * none, reads the wrong Galaxy history (R2 of the !281 first review).
 */
const HISTORY_ID = 20
const HISTORIES = [{ id: 1, galaxy_id: 'galaxy-history-of-another' }, { id: HISTORY_ID, galaxy_id: HISTORY_GALAXY_ID }]

/**
 * An analysis's input, as the start endpoint left it: its state, and its
 * dataset row's `galaxy_metadata`, as Galaxy reported them when the analysis
 * started. The metadata defaults to what Galaxy reports for an upload not yet
 * read: an extension and no lines.
 */
function input(
  id: number,
  datasetId: number,
  galaxyId: string,
  state: bt.DatasetState,
  galaxyMetadata: Record<string, unknown> = { extension: 'tabular', data_lines: 0 },
) {
  return {
    dataset: { id: datasetId, history_id: HISTORY_ID, galaxy_id: galaxyId, galaxy_metadata: galaxyMetadata },
    // The embed the step reads the dataset's Galaxy id through
    link: { id, analysis_id: 1, dataset_id: datasetId, state, datasets: { galaxy_id: galaxyId } },
  }
}

function seed(...inputs: ReturnType<typeof input>[]) {
  return createStatefulSupabase({
    histories: HISTORIES,
    datasets: inputs.map(({ dataset }) => dataset),
    analysis_inputs: inputs.map(({ link }) => link),
  })
}

function row(rows: SupabaseRow[], id: number) {
  return rows.find(candidate => candidate.id === id)
}

const okTabular: bt.GalaxyDataset = {
  ...mockGalaxyDataset,
  state: 'ok',
  extension: 'tabular',
  metadata_data_lines: 3,
  metadata_column_types: ['str', 'int'],
  metadata_column_names: ['gene', 'count'],
  misc_blurb: '3 lines',
  peek: 'gene\tcount',
}

describe('syncInputDatasetsEffect', () => {
  it('writes the metadata and the state Galaxy reports for an input not yet terminal', async () => {
    const { supabase, rows } = seed(input(3, 9, 'gd-in', 'queued'))
    const galaxy = createRecordingRoutedGalaxyLayer({ 'contents/gd-in': okTabular })

    await syncInputDatasetsEffect(1, HISTORY_ID, supabase, galaxy.layer).pipe(Effect.runPromise)

    expect(galaxy.requests.map(request => request.url)).toEqual([`api/histories/${HISTORY_GALAXY_ID}/contents/gd-in`])
    expect(JSON.parse(JSON.stringify(row(rows('datasets'), 9)?.galaxy_metadata))).toStrictEqual({
      extension: 'tabular',
      data_lines: 3,
      column_types: ['str', 'int'],
      column_names: ['gene', 'count'],
      misc_blurb: '3 lines',
      peek: 'gene\tcount',
    })
    expect(row(rows('analysis_inputs'), 3)?.state).toBe('ok')
  })

  it('writes a state that is still not terminal, so the next sync reads the input again', async () => {
    const { supabase, rows } = seed(input(3, 9, 'gd-in', 'new'))
    const galaxy = createRecordingRoutedGalaxyLayer({ 'contents/gd-in': { ...okTabular, state: 'setting_metadata' } })

    await syncInputDatasetsEffect(1, HISTORY_ID, supabase, galaxy.layer).pipe(Effect.runPromise)

    expect(row(rows('analysis_inputs'), 3)?.state).toBe('setting_metadata')
  })

  // The start already wrote what Galaxy reported for an input whose state
  // had ended (#291), and an ended state does not change.
  it('leaves the inputs terminal in GaaS as they were recorded, reading from Galaxy only the others', async () => {
    const recorded = { extension: 'tabular', data_lines: 3, column_types: ['str', 'int'], column_names: ['gene', 'count'] }
    const { supabase, rows, calls } = seed(
      input(3, 9, 'gd-ok', 'ok', recorded),
      input(4, 10, 'gd-error', 'error', { extension: 'tabular', data_lines: 0, misc_blurb: 'error' }),
      input(5, 11, 'gd-queued', 'queued'),
    )
    const galaxy = createRecordingRoutedGalaxyLayer({ 'contents/gd-queued': okTabular })

    await syncInputDatasetsEffect(1, HISTORY_ID, supabase, galaxy.layer).pipe(Effect.runPromise)

    expect(galaxy.requests.map(request => request.url)).toEqual([`api/histories/${HISTORY_GALAXY_ID}/contents/gd-queued`])
    expect(row(rows('datasets'), 9)?.galaxy_metadata).toEqual(recorded)
    expect(row(rows('datasets'), 10)?.galaxy_metadata).toEqual({ extension: 'tabular', data_lines: 0, misc_blurb: 'error' })
    expect(calls.update).toHaveLength(2)
  })

  it('asks Galaxy nothing, nor the history row, when every input is terminal', async () => {
    const { supabase, calls } = seed(input(3, 9, 'gd-ok', 'ok'), input(4, 10, 'gd-empty', 'empty'))
    const galaxy = createRecordingRoutedGalaxyLayer({})

    await syncInputDatasetsEffect(1, HISTORY_ID, supabase, galaxy.layer).pipe(Effect.runPromise)

    expect(galaxy.requests).toEqual([])
    expect(calls.from).toEqual([['analysis_inputs']])
  })

  it('reads only the inputs of its own analysis', async () => {
    const own = input(3, 9, 'gd-own', 'queued')
    const other = input(4, 10, 'gd-other', 'queued')
    const { supabase } = seed(own, { ...other, link: { ...other.link, analysis_id: 2 } })
    const galaxy = createRecordingRoutedGalaxyLayer({ 'contents/gd-own': okTabular })

    await syncInputDatasetsEffect(1, HISTORY_ID, supabase, galaxy.layer).pipe(Effect.runPromise)

    expect(galaxy.requests.map(request => request.url)).toEqual([`api/histories/${HISTORY_GALAXY_ID}/contents/gd-own`])
  })

  // Read as no inputs, a refused query would let the attempt go on and the
  // analysis be marked synced with its inputs never brought up to date.
  it('fails when the inputs query is refused, asking Galaxy nothing', async () => {
    const { dataset, link } = input(3, 9, 'gd-in', 'queued')
    const { supabase, calls } = createStatefulSupabase(
      { histories: HISTORIES, datasets: [dataset], analysis_inputs: [link] },
      { failures: { 'analysis_inputs:select': { message: 'refused' } } },
    )
    const galaxy = createRecordingRoutedGalaxyLayer({ 'contents/gd-in': okTabular })

    const exit = await syncInputDatasetsEffect(1, HISTORY_ID, supabase, galaxy.layer).pipe(Effect.exit, Effect.runPromise)

    expectFailureOf(exit, SyncInputError, error => expect(error.message).toMatch(/Failed to query analysis inputs: refused/))
    expect(galaxy.requests).toEqual([])
    expect(calls.update).toBeUndefined()
  })

  it('fails on a failed Galaxy read, keeping the cause and writing nothing', async () => {
    const { supabase, calls, rows } = seed(input(3, 9, 'gd-in', 'queued'))
    const refused = new Error('Galaxy refused')

    const exit = await syncInputDatasetsEffect(1, HISTORY_ID, supabase, createFailingGalaxyLayer(refused)).pipe(Effect.exit, Effect.runPromise)

    expectFailureOf(exit, SyncInputError, (error) => {
      expect(error.message).toMatch(/Failed to fetch input dataset from Galaxy/)
      expect(error.cause).toBeDefined()
    })
    expect(calls.update).toBeUndefined()
    expect(row(rows('analysis_inputs'), 3)?.state).toBe('queued')
  })

  // A dataset Galaxy no longer has would otherwise fail every attempt
  // before the jobs, and the analysis would never be marked synced.
  it('skips an input Galaxy answers 404 for, warning, and brings the others up to date', async () => {
    const { supabase, rows } = seed(input(3, 9, 'gd-gone', 'queued'), input(4, 10, 'gd-here', 'queued'))
    const galaxy = createRecordingRoutedGalaxyLayer({
      'contents/gd-gone': new GalaxyApiError({ message: 'Not Found', statusCode: 404 }),
      'contents/gd-here': okTabular,
    })
    const logs: string[] = []

    await syncInputDatasetsEffect(1, HISTORY_ID, supabase, galaxy.layer).pipe(Effect.provide(createLogCaptureLayer(logs)), Effect.runPromise)

    expect(row(rows('analysis_inputs'), 3)?.state).toBe('queued')
    expect(row(rows('datasets'), 9)?.galaxy_metadata).toEqual({ extension: 'tabular', data_lines: 0 })
    expect(row(rows('analysis_inputs'), 4)?.state).toBe('ok')
    expect(logs.join('\n')).toMatch(/input dataset not found in Galaxy, skipped/)
    expect(logs.join('\n')).toContain('"datasetId":"gd-gone"')
  })

  // 401 and 403 can mean Galaxy refuses GaaS's key, which concerns every
  // analysis, not this input: skipping would hide it.
  // A 401 is GaaS's key refused, like a 403 can be (R3 of the !281 first
  // review): skipping it would mark the analysis synced on a broken key.
  it('fails on a 401, which it does not take for a dataset that is gone', async () => {
    const { supabase } = seed(input(3, 9, 'gd-in', 'queued'))
    const galaxy = createRecordingRoutedGalaxyLayer({
      'contents/gd-in': new GalaxyApiError({ message: 'Unauthorized', statusCode: 401 }),
    })

    const exit = await syncInputDatasetsEffect(1, HISTORY_ID, supabase, galaxy.layer).pipe(Effect.exit, Effect.runPromise)

    expectFailureOf(exit, SyncInputError, error => expect(error.message).toMatch(/Failed to fetch input dataset from Galaxy/))
  })

  it('fails when the analysis\'s history row is missing, asking Galaxy nothing (R5 of the !281 first review)', async () => {
    const { dataset, link } = input(3, 9, 'gd-in', 'queued')
    const { supabase } = createStatefulSupabase({ histories: [], datasets: [dataset], analysis_inputs: [link] })
    const galaxy = createRecordingRoutedGalaxyLayer({ 'contents/gd-in': okTabular })

    const exit = await syncInputDatasetsEffect(1, HISTORY_ID, supabase, galaxy.layer).pipe(Effect.exit, Effect.runPromise)

    expectFailureOf(exit, SyncInputError, error => expect(error.message).toMatch(/Failed to query history: history 20 not found/))
    expect(galaxy.requests).toEqual([])
  })

  it('fails on a 403, which it does not take for a dataset that is gone', async () => {
    const { supabase } = seed(input(3, 9, 'gd-in', 'queued'))
    const galaxy = createRecordingRoutedGalaxyLayer({
      'contents/gd-in': new GalaxyApiError({ message: 'Forbidden', statusCode: 403 }),
    })

    const exit = await syncInputDatasetsEffect(1, HISTORY_ID, supabase, galaxy.layer).pipe(Effect.exit, Effect.runPromise)

    expectFailureOf(exit, SyncInputError, error => expect(error.message).toMatch(/Failed to fetch input dataset from Galaxy/))
  })

  it('leaves the state as it was when the metadata write is refused, so the next sync reads the input again', async () => {
    const { dataset, link } = input(3, 9, 'gd-in', 'queued')
    const { supabase, rows } = createStatefulSupabase(
      { histories: HISTORIES, datasets: [dataset], analysis_inputs: [link] },
      { failures: { 'datasets:update': { message: 'refused' } } },
    )
    const galaxy = createRecordingRoutedGalaxyLayer({ 'contents/gd-in': okTabular })

    const exit = await syncInputDatasetsEffect(1, HISTORY_ID, supabase, galaxy.layer).pipe(Effect.exit, Effect.runPromise)

    expectFailureOf(exit, SyncInputError, error => expect(error.message).toMatch(/refused/))
    expect(row(rows('analysis_inputs'), 3)?.state).toBe('queued')
  })

  it('fails when the state write is refused', async () => {
    const { dataset, link } = input(3, 9, 'gd-in', 'queued')
    const { supabase } = createStatefulSupabase(
      { histories: HISTORIES, datasets: [dataset], analysis_inputs: [link] },
      { failures: { 'analysis_inputs:update': { message: 'refused' } } },
    )
    const galaxy = createRecordingRoutedGalaxyLayer({ 'contents/gd-in': okTabular })

    const exit = await syncInputDatasetsEffect(1, HISTORY_ID, supabase, galaxy.layer).pipe(Effect.exit, Effect.runPromise)

    expectFailureOf(exit, SyncInputError, error => expect(error.message).toMatch(/refused/))
  })
})
