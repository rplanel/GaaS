import type * as bt from 'blendtype'
import type { SupabaseRow } from '../../../fixtures'
import { GalaxyApiError } from 'blendtype'
import { Effect } from 'effect'
import { describe, expect, it } from 'vitest'
import { syncInputDatasetsEffect, SyncInputError } from '../../../../../src/runtime/server/utils/grizzle/sync/input'
import { createFailingGalaxyLayer, createLogCaptureLayer, createRecordingRoutedGalaxyLayer, createStatefulSupabase, expectFailureOf, mockGalaxyDataset } from '../../../fixtures'

const HISTORY_GALAXY_ID = 'galaxy-history-1'

/**
 * An analysis's input, as the start endpoint left it: its dataset row holds
 * only what `uploadDatasetsEffect` wrote, and its state is the one Galaxy
 * reported when the analysis started.
 */
function input(id: number, datasetId: number, galaxyId: string, state: bt.DatasetState) {
  return {
    dataset: { id: datasetId, history_id: 1, galaxy_id: galaxyId, galaxy_metadata: { extension: 'tabular', data_lines: 0 } },
    // The embed the step reads the dataset's Galaxy id through
    link: { id, analysis_id: 1, dataset_id: datasetId, state, datasets: { galaxy_id: galaxyId } },
  }
}

function seed(...inputs: ReturnType<typeof input>[]) {
  return createStatefulSupabase({
    histories: [{ id: 1, galaxy_id: HISTORY_GALAXY_ID }],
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

    await syncInputDatasetsEffect(1, 1, supabase, galaxy.layer).pipe(Effect.runPromise)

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

    await syncInputDatasetsEffect(1, 1, supabase, galaxy.layer).pipe(Effect.runPromise)

    expect(row(rows('analysis_inputs'), 3)?.state).toBe('setting_metadata')
  })

  it('reads from Galaxy only the inputs that are not terminal in GaaS', async () => {
    const { supabase, rows, calls } = seed(
      input(3, 9, 'gd-ok', 'ok'),
      input(4, 10, 'gd-error', 'error'),
      input(5, 11, 'gd-queued', 'queued'),
    )
    const galaxy = createRecordingRoutedGalaxyLayer({ 'contents/gd-queued': okTabular })

    await syncInputDatasetsEffect(1, 1, supabase, galaxy.layer).pipe(Effect.runPromise)

    expect(galaxy.requests.map(request => request.url)).toEqual([`api/histories/${HISTORY_GALAXY_ID}/contents/gd-queued`])
    expect(row(rows('datasets'), 9)?.galaxy_metadata).toEqual({ extension: 'tabular', data_lines: 0 })
    expect(row(rows('datasets'), 10)?.galaxy_metadata).toEqual({ extension: 'tabular', data_lines: 0 })
    expect(calls.update).toHaveLength(2)
  })

  it('asks Galaxy nothing, nor the history row, when every input is terminal', async () => {
    const { supabase, calls } = seed(input(3, 9, 'gd-ok', 'ok'), input(4, 10, 'gd-empty', 'empty'))
    const galaxy = createRecordingRoutedGalaxyLayer({})

    await syncInputDatasetsEffect(1, 1, supabase, galaxy.layer).pipe(Effect.runPromise)

    expect(galaxy.requests).toEqual([])
    expect(calls.from).toEqual([['analysis_inputs']])
  })

  it('reads only the inputs of its own analysis', async () => {
    const own = input(3, 9, 'gd-own', 'queued')
    const other = input(4, 10, 'gd-other', 'queued')
    const { supabase } = seed(own, { ...other, link: { ...other.link, analysis_id: 2 } })
    const galaxy = createRecordingRoutedGalaxyLayer({ 'contents/gd-own': okTabular })

    await syncInputDatasetsEffect(1, 1, supabase, galaxy.layer).pipe(Effect.runPromise)

    expect(galaxy.requests.map(request => request.url)).toEqual([`api/histories/${HISTORY_GALAXY_ID}/contents/gd-own`])
  })

  it('fails on a failed Galaxy read, keeping the cause and writing nothing', async () => {
    const { supabase, calls, rows } = seed(input(3, 9, 'gd-in', 'queued'))
    const refused = new Error('Galaxy refused')

    const exit = await syncInputDatasetsEffect(1, 1, supabase, createFailingGalaxyLayer(refused)).pipe(Effect.exit, Effect.runPromise)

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

    await syncInputDatasetsEffect(1, 1, supabase, galaxy.layer).pipe(Effect.provide(createLogCaptureLayer(logs)), Effect.runPromise)

    expect(row(rows('analysis_inputs'), 3)?.state).toBe('queued')
    expect(row(rows('datasets'), 9)?.galaxy_metadata).toEqual({ extension: 'tabular', data_lines: 0 })
    expect(row(rows('analysis_inputs'), 4)?.state).toBe('ok')
    expect(logs.join('\n')).toMatch(/input dataset not found in Galaxy, skipped/)
    expect(logs.join('\n')).toContain('"datasetId":"gd-gone"')
  })

  // 401 and 403 can mean Galaxy refuses GaaS's key, which concerns every
  // analysis, not this input: skipping would hide it.
  it('fails on a 403, which it does not take for a dataset that is gone', async () => {
    const { supabase } = seed(input(3, 9, 'gd-in', 'queued'))
    const galaxy = createRecordingRoutedGalaxyLayer({
      'contents/gd-in': new GalaxyApiError({ message: 'Forbidden', statusCode: 403 }),
    })

    const exit = await syncInputDatasetsEffect(1, 1, supabase, galaxy.layer).pipe(Effect.exit, Effect.runPromise)

    expectFailureOf(exit, SyncInputError, error => expect(error.message).toMatch(/Failed to fetch input dataset from Galaxy/))
  })

  it('leaves the state as it was when the metadata write is refused, so the next sync reads the input again', async () => {
    const { dataset, link } = input(3, 9, 'gd-in', 'queued')
    const { supabase, rows } = createStatefulSupabase(
      { histories: [{ id: 1, galaxy_id: HISTORY_GALAXY_ID }], datasets: [dataset], analysis_inputs: [link] },
      { failures: { 'datasets:update': { message: 'refused' } } },
    )
    const galaxy = createRecordingRoutedGalaxyLayer({ 'contents/gd-in': okTabular })

    const exit = await syncInputDatasetsEffect(1, 1, supabase, galaxy.layer).pipe(Effect.exit, Effect.runPromise)

    expectFailureOf(exit, SyncInputError, error => expect(error.message).toMatch(/refused/))
    expect(row(rows('analysis_inputs'), 3)?.state).toBe('queued')
  })

  it('fails when the state write is refused', async () => {
    const { dataset, link } = input(3, 9, 'gd-in', 'queued')
    const { supabase } = createStatefulSupabase(
      { histories: [{ id: 1, galaxy_id: HISTORY_GALAXY_ID }], datasets: [dataset], analysis_inputs: [link] },
      { failures: { 'analysis_inputs:update': { message: 'refused' } } },
    )
    const galaxy = createRecordingRoutedGalaxyLayer({ 'contents/gd-in': okTabular })

    const exit = await syncInputDatasetsEffect(1, 1, supabase, galaxy.layer).pipe(Effect.exit, Effect.runPromise)

    expectFailureOf(exit, SyncInputError, error => expect(error.message).toMatch(/refused/))
  })
})
