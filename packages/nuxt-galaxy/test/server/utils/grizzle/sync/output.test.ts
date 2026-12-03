import type { SupabaseClient } from '@supabase/supabase-js'
import type * as bt from 'blendtype'
import type { Database } from '../../../../../src/runtime/types/database'
import { Buffer } from 'node:buffer'
import { Readable } from 'node:stream'
import { GalaxyFetch, makeConfigLayer } from 'blendtype'
import { Cause, Effect, Layer } from 'effect'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { logStreamBytes } from '../../../../../src/runtime/server/utils/grizzle/stream-log'
import { syncOutputDatasetEffect, SyncOutputError } from '../../../../../src/runtime/server/utils/grizzle/sync/output'
import { createFailingGalaxyLayer, createLogCaptureContext, createLogCaptureLayer, createRoutedGalaxyLayer, createStatefulSupabase, expectFailure, expectFailureOf, mockGalaxyDataset } from '../../../fixtures'

const mockStorageUpload = vi.fn()

beforeEach(() => {
  mockStorageUpload.mockClear()
})

vi.mock('../../../../../src/runtime/server/utils/grizzle/supabase', () => ({
  uploadStreamToStorage: (...args: any[]) => mockStorageUpload(...args),
}))

interface MockSupabaseConfig {
  /** The storage upload, which answers at once with a stored object unless given. */
  upload?: (path: string, body: unknown) => Promise<{ data: unknown, error: unknown }>
  existingOutputResult?: { data: unknown, error: unknown }
  historyResult?: { data: unknown, error: unknown }
  datasetInsertResult?: { data: unknown, error: unknown }
  outputInsertResult?: { data: unknown, error: unknown }
  datasetUpdateResult?: { data: unknown, error: unknown }
  outputUpdateResult?: { data: unknown, error: unknown }
}

function createMockSupabase(config: MockSupabaseConfig = {}): SupabaseClient<Database> {
  const calls: Record<string, any[]> = {}
  let currentTable: string | null = null

  const terminal = (result?: { data: unknown, error: unknown }) =>
    Promise.resolve(result ?? { data: null, error: null })

  const updateChain: Record<string, any> = {}
  const insertChain: Record<string, any> = {}
  const selectChain: Record<string, any> = {}
  const chain: Record<string, any> = {}

  const recordCall = (method: string, ...args: any[]) => {
    if (!calls[method])
      calls[method] = []
    calls[method].push(args)
    return chain
  }

  Object.assign(chain, {
    schema: vi.fn(() => chain),
    from: vi.fn((table) => {
      currentTable = table
      return recordCall('from', table)
    }),
    select: vi.fn((columns) => {
      recordCall('select', columns)
      return selectChain
    }),
    eq: vi.fn((column, value) => recordCall('eq', column, value)),
    where: vi.fn(() => chain),
    single: vi.fn(() => terminal(config.historyResult)),
    maybeSingle: vi.fn(() => terminal(config.existingOutputResult)),
    insert: vi.fn((payload) => {
      recordCall('insert', payload)
      return insertChain
    }),
    update: vi.fn((payload) => {
      recordCall('update', payload)
      return updateChain
    }),
    delete: vi.fn(() => chain),
  })

  Object.assign(selectChain, chain, {
    single: vi.fn(() => terminal(config.datasetInsertResult)),
    maybeSingle: vi.fn(() => terminal(config.existingOutputResult)),
  })

  Object.assign(insertChain, chain, {
    select: vi.fn((columns) => {
      recordCall('insertSelect', columns)
      return selectChain
    }),
    then: vi.fn((resolve: (v: unknown) => unknown) => terminal(config.outputInsertResult).then(resolve)),
  })

  Object.assign(updateChain, chain, {
    eq: vi.fn((column, value) => {
      recordCall('updateEq', column, value)
      return {
        then: (resolve: (v: unknown) => unknown) =>
          terminal(currentTable === 'datasets' ? config.datasetUpdateResult : config.outputUpdateResult).then(resolve),
      }
    }),
  })

  return {
    schema: vi.fn(() => chain),
    from: vi.fn(() => chain),
    auth: {
      getUser: vi.fn(() => Promise.resolve({ data: { user: null }, error: null })),
      getSession: vi.fn(() => Promise.resolve({ data: { session: null }, error: null })),
    },
    storage: {
      from: vi.fn(() => ({
        upload: vi.fn(config.upload ?? (() => Promise.resolve({ data: { id: 'storage-id', path: 'path/to/file' }, error: null }))),
      })),
    },
    __calls: calls,
  } as unknown as SupabaseClient<Database>
}

const mockHistoryGalaxyId = 'galaxy-history-1'

function createMockStream(chunks: Uint8Array[] = []): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks)
        controller.enqueue(chunk)
      controller.close()
    },
  })
}

/**
 * Routes the two Galaxy reads for one dataset. `datasetId` is the id the code
 * under test is called with, not a field of the dataset: `GalaxyDataset` has
 * no `id`, and production builds these URLs from its own argument.
 */
function createGalaxyLayer(datasetId: string, dataset: bt.GalaxyDataset, stream: ReadableStream<Uint8Array> | NodeJS.ReadableStream | null) {
  return createRoutedGalaxyLayer({
    [`contents/${datasetId}/display`]: stream,
    [`contents/${datasetId}`]: dataset,
  })
}

describe('syncOutputDatasetEffect', () => {
  it('inserts output metadata without download for non-terminal dataset', async () => {
    const nonTerminalDataset = { ...mockGalaxyDataset, state: 'running' as bt.DatasetState }
    const layer = createGalaxyLayer('gdid', nonTerminalDataset, null)
    const supabase = createMockSupabase({
      existingOutputResult: { data: null, error: null },
      historyResult: { data: { galaxy_id: mockHistoryGalaxyId }, error: null },
      datasetInsertResult: { data: { id: 7 }, error: null },
      outputInsertResult: { data: null, error: null },
    })

    await Effect.runPromise(syncOutputDatasetEffect('gdid', 1, 1, 42, 'owner-uuid-1', supabase, layer))

    expect(mockStorageUpload).not.toHaveBeenCalled()
    // `schema()` ignores its argument and returns the one shared chain; the
    // assertion is on `from`, which does record the table it was given.
    expect(supabase.schema('galaxy').from).toHaveBeenCalledWith('analysis_outputs')
    expect(supabase.schema('galaxy').from).toHaveBeenCalledWith('histories')
    expect(supabase.schema('galaxy').from).toHaveBeenCalledWith('datasets')
  })

  it('skips download and upload when existing output dataset is unchanged', async () => {
    const terminalDataset = { ...mockGalaxyDataset, state: 'ok' as bt.DatasetState, name: 'terminal.txt' }
    const layer = createGalaxyLayer('gdid', terminalDataset, createMockStream())
    mockStorageUpload.mockReturnValue(Effect.succeed({ id: 'storage-id', path: 'uuid/terminal.txt' }))
    const supabase = createMockSupabase({
      existingOutputResult: {
        data: {
          id: 9,
          storage_object_id: 'storage-object-1',
          analysis_outputs: [{ id: 5, state: 'ok' }],
        },
        error: null,
      },
      historyResult: { data: { galaxy_id: mockHistoryGalaxyId }, error: null },
    })

    await Effect.runPromise(syncOutputDatasetEffect('gdid', 1, 1, 42, 'owner-uuid-1', supabase, layer))

    expect(mockStorageUpload).not.toHaveBeenCalled()

    const calls = (supabase as any).__calls
    expect(calls.insert).toBeUndefined()
    expect(calls.update).toBeUndefined()

    expect(calls.select).toContainEqual(['id, storage_object_id, analysis_outputs!left(id, state)'])
  })

  it('re-stores an unchanged output dataset that has no stored object', async () => {
    // A previous sync recorded the output as ok — the same state Galaxy
    // reports now — but the display route answered no stream, so the dataset
    // row holds no storage object. The skip must not fire on it: the file
    // has never been stored, and skipping it would leave the output out of
    // analysis_outputs_with_storage_path, which inner-joins the objects,
    // forever.
    const terminalDataset = { ...mockGalaxyDataset, state: 'ok' as bt.DatasetState, name: 'terminal.txt' }
    const layer = createGalaxyLayer('gdid', terminalDataset, createMockStream())
    mockStorageUpload.mockReturnValue(Effect.succeed({ id: 'storage-id', path: 'uuid/terminal.txt' }))
    const supabase = createMockSupabase({
      existingOutputResult: {
        data: {
          id: 9,
          storage_object_id: null,
          analysis_outputs: [{ id: 5, state: 'ok' }],
        },
        error: null,
      },
      historyResult: { data: { galaxy_id: mockHistoryGalaxyId }, error: null },
      datasetUpdateResult: { data: null, error: null },
      outputUpdateResult: { data: null, error: null },
    })

    await Effect.runPromise(syncOutputDatasetEffect('gdid', 1, 23, 42, 'owner-uuid-1', supabase, layer))

    expect(mockStorageUpload).toHaveBeenCalled()
    // The path the sync asked for, not the mock's echo (!269, R1).
    expect(mockStorageUpload.mock.calls[0]![1]).toBe('23/dataset-uuid-1/terminal.txt')

    const calls = (supabase as any).__calls
    expect(calls.insert).toBeUndefined()
    expect(calls.insertSelect).toBeUndefined()

    expect(calls.update).toHaveLength(3)
    expect(calls.update[0]).toEqual([{ owner: 'owner-uuid-1' }])
    expect(calls.update[1]).toEqual([
      {
        dataset_name: terminalDataset.name,
        galaxy_metadata: {
          extension: terminalDataset.extension,
          data_lines: terminalDataset.metadata_data_lines,
          misc_blurb: terminalDataset.misc_blurb,
          peek: terminalDataset.peek,
        },
        storage_object_id: 'storage-id',
        storage_path: 'uuid/terminal.txt',
      },
    ])
    expect(calls.update[2]).toEqual([{ state: terminalDataset.state }])
    expect(calls.updateEq).toEqual([['id', 'storage-id'], ['id', 9], ['id', 5]])
  })

  it('completes an orphaned output dataset without inserting a second dataset row', async () => {
    // An attempt stopped between the dataset write and the output write
    // (#263): the lookup answers the dataset row with no analysis_outputs
    // row, and this attempt completes the pair — update the dataset, insert
    // the missing output row — instead of failing on the
    // unique(history_id, galaxy_id) constraint a second dataset insert
    // would hit.
    const nonTerminalDataset = { ...mockGalaxyDataset, state: 'running' as bt.DatasetState, name: 'orphaned.txt', metadata_data_lines: 7, misc_blurb: '7 lines', peek: 'orphan peek' }
    const layer = createGalaxyLayer('gdid', nonTerminalDataset, null)
    const supabase = createMockSupabase({
      existingOutputResult: {
        data: { id: 9, storage_object_id: null, analysis_outputs: [] },
        error: null,
      },
      historyResult: { data: { galaxy_id: mockHistoryGalaxyId }, error: null },
      datasetUpdateResult: { data: null, error: null },
      outputInsertResult: { data: null, error: null },
    })
    const logs: string[] = []
    const logLayer = createLogCaptureLayer(logs)

    await syncOutputDatasetEffect('gdid', 1, 7, 42, 'owner-uuid-1', supabase, layer)
      .pipe(Effect.provide(logLayer), Effect.runPromise)

    const calls = (supabase as any).__calls
    // No datasets insert: the row is updated where it stands, and the only
    // insert is the missing analysis_outputs row.
    expect(calls.insert).toHaveLength(1)
    expect(calls.insert[0][0]).toEqual({ analysis_id: 1, dataset_id: 9, job_id: 42, state: 'running' })
    expect(calls.update).toHaveLength(1)
    expect(calls.update[0]).toEqual([
      {
        dataset_name: nonTerminalDataset.name,
        galaxy_metadata: {
          extension: nonTerminalDataset.extension,
          data_lines: nonTerminalDataset.metadata_data_lines,
          misc_blurb: nonTerminalDataset.misc_blurb,
          peek: nonTerminalDataset.peek,
        },
        storage_object_id: null,
        storage_path: null,
      },
    ])
    expect(mockStorageUpload).not.toHaveBeenCalled()

    // The lookup names the history, not the galaxy id alone (R1 of the
    // !266 first review): two instances can share Galaxy's default id
    // encoding, and only the pair with the history pins this analysis's
    // row. The other two filters of the same lookup ride along. The
    // analysis id and the history id differ in this call and in every
    // orphan call below (R7 of the !266 second review): the two come
    // from separate sequences in production, and with both passed as 1
    // no assertion could tell an insert or a lookup that wrote the
    // wrong one from one that wrote the right one.
    expect(calls.eq).toContainEqual(['history_id', 7])
    expect(calls.eq).toContainEqual(['galaxy_id', 'gdid'])
    expect(calls.eq).toContainEqual(['analysis_outputs.job_id', 42])

    const completed = logs.filter(log => log.includes('orphaned output dataset completed'))
    expect(completed).toHaveLength(1)
    expect(completed[0]).toContain('"datasetId":"gdid"')
    expect(completed[0]).toContain('"reusedStoredFile":false')
  })

  it('reuses the stored file of an orphaned output dataset that Galaxy reports ok', async () => {
    // Only an `ok` dataset is ever uploaded and `ok` is terminal in Galaxy
    // (#263), so a file the interrupted attempt already stored is the final
    // content: no download, no upload, and the dataset row keeps its file —
    // the missing analysis_outputs row is the only write left.
    const terminalDataset = { ...mockGalaxyDataset, state: 'ok' as bt.DatasetState, name: 'terminal.txt' }
    const layer = createGalaxyLayer('gdid', terminalDataset, createMockStream())
    mockStorageUpload.mockReturnValue(Effect.succeed({ id: 'storage-id', path: 'uuid/terminal.txt' }))
    const supabase = createMockSupabase({
      existingOutputResult: {
        data: { id: 9, storage_object_id: 'storage-object-1', analysis_outputs: [] },
        error: null,
      },
      historyResult: { data: { galaxy_id: mockHistoryGalaxyId }, error: null },
      outputInsertResult: { data: null, error: null },
    })
    const logs: string[] = []
    const logLayer = createLogCaptureLayer(logs)

    await syncOutputDatasetEffect('gdid', 1, 7, 42, 'owner-uuid-1', supabase, layer)
      .pipe(Effect.provide(logLayer), Effect.runPromise)

    expect(mockStorageUpload).not.toHaveBeenCalled()

    const calls = (supabase as any).__calls
    expect(calls.insert).toHaveLength(1)
    expect(calls.insert[0][0]).toEqual({ analysis_id: 1, dataset_id: 9, job_id: 42, state: 'ok' })
    // The dataset row keeps its file: nothing is written to it.
    expect(calls.update).toBeUndefined()

    const completed = logs.filter(log => log.includes('orphaned output dataset completed'))
    expect(completed).toHaveLength(1)
    expect(completed[0]).toContain('"datasetId":"gdid"')
    expect(completed[0]).toContain('"reusedStoredFile":true')
  })

  it('does not reuse the stored file of an orphaned output dataset that Galaxy no longer reports ok', async () => {
    // The reuse branch is only for a dataset Galaxy still reports `ok`
    // (R2 of the !266 first review): an orphan whose file was stored while
    // Galaxy was `ok` and that Galaxy now reports otherwise — running
    // again, discarded — goes through the changed-output path like any
    // other existing dataset. The stored file is not the final content, so
    // the attempt takes nothing from it, and the stale reference is
    // cleared with the rest of the changed-output path's update.
    const nonTerminalDataset = { ...mockGalaxyDataset, state: 'running' as bt.DatasetState, name: 'back-to-running.txt' }
    const layer = createGalaxyLayer('gdid', nonTerminalDataset, null)
    const supabase = createMockSupabase({
      existingOutputResult: {
        data: { id: 9, storage_object_id: 'storage-object-1', analysis_outputs: [] },
        error: null,
      },
      historyResult: { data: { galaxy_id: mockHistoryGalaxyId }, error: null },
      datasetUpdateResult: { data: null, error: null },
      outputInsertResult: { data: null, error: null },
    })
    const logs: string[] = []
    const logLayer = createLogCaptureLayer(logs)

    await syncOutputDatasetEffect('gdid', 1, 7, 42, 'owner-uuid-1', supabase, layer)
      .pipe(Effect.provide(logLayer), Effect.runPromise)

    const calls = (supabase as any).__calls
    // The dataset row is updated where it stands, its stale file reference
    // cleared — not kept untouched, as the reuse branch would leave it.
    expect(calls.update).toHaveLength(1)
    expect(calls.update[0][0]).toMatchObject({ storage_object_id: null, storage_path: null })
    expect(calls.insert).toHaveLength(1)
    expect(calls.insert[0][0]).toEqual({ analysis_id: 1, dataset_id: 9, job_id: 42, state: 'running' })

    const completed = logs.filter(log => log.includes('orphaned output dataset completed'))
    expect(completed).toHaveLength(1)
    expect(completed[0]).toContain('"reusedStoredFile":false')
  })

  it('downloads an orphaned output dataset with no stored file that Galaxy now reports ok', async () => {
    // The most common orphan (R3 of the !266 first review): the attempt
    // stopped while Galaxy was still running, so nothing was ever stored,
    // and Galaxy now reports `ok`. There is no file to reuse — the
    // completion is a download and an upload like any changed terminal
    // output, or the analysis would end marked synced with an output that
    // never got its file.
    const terminalDataset = { ...mockGalaxyDataset, state: 'ok' as bt.DatasetState, name: 'now-ok.txt' }
    const layer = createGalaxyLayer('gdid', terminalDataset, createMockStream())
    mockStorageUpload.mockReturnValue(Effect.succeed({ id: 'storage-id', path: 'uuid/now-ok.txt' }))
    const supabase = createMockSupabase({
      existingOutputResult: {
        data: { id: 9, storage_object_id: null, analysis_outputs: [] },
        error: null,
      },
      historyResult: { data: { galaxy_id: mockHistoryGalaxyId }, error: null },
      datasetUpdateResult: { data: null, error: null },
      outputInsertResult: { data: null, error: null },
    })
    const logs: string[] = []
    const logLayer = createLogCaptureLayer(logs)

    await syncOutputDatasetEffect('gdid', 1, 7, 42, 'owner-uuid-1', supabase, layer)
      .pipe(Effect.provide(logLayer), Effect.runPromise)

    expect(mockStorageUpload).toHaveBeenCalledTimes(1)
    // The path the sync asked for, not the mock's echo (!269, R1).
    expect(mockStorageUpload.mock.calls[0]![1]).toBe('7/dataset-uuid-1/now-ok.txt')
    const calls = (supabase as any).__calls
    // The storage object's owner is claimed for the dataset's owner, then
    // the dataset row is updated where it stands with the new file.
    expect(calls.update).toHaveLength(2)
    expect(calls.update[0][0]).toEqual({ owner: 'owner-uuid-1' })
    expect(calls.update[1][0]).toMatchObject({ storage_object_id: 'storage-id', storage_path: 'uuid/now-ok.txt' })
    expect(calls.insert).toHaveLength(1)
    expect(calls.insert[0][0]).toEqual({ analysis_id: 1, dataset_id: 9, job_id: 42, state: 'ok' })

    const completed = logs.filter(log => log.includes('orphaned output dataset completed'))
    expect(completed).toHaveLength(1)
    expect(completed[0]).toContain('"reusedStoredFile":false')
  })

  it('skips this job\'s unchanged output of a dataset two jobs share, without touching the other job\'s row', async () => {
    // Through the stateful double, whose dotted `eq` filters the embed as
    // PostgREST does (R5 of the !266 first review): a dataset two jobs
    // wrote to — this job's output row already recorded, another job's
    // beside it — is answered with only this job's row, so the skip is
    // decided on that row alone. The unfiltered embed the double once
    // answered put the other job's row first, and the attempt rewrote it
    // to this job's state and cleared the dataset's file references.
    const datasetRow = {
      id: 9,
      history_id: 1,
      galaxy_id: 'gdid',
      owner_id: 'owner-uuid-1',
      storage_object_id: 'storage-object-1',
      storage_path: 'uuid/kept.txt',
      analysis_outputs: [
        { id: 5, state: 'ok', job_id: 41, dataset_id: 9 },
        { id: 6, state: 'running', job_id: 42, dataset_id: 9 },
      ],
    }
    const { supabase, calls, rows } = createStatefulSupabase({
      histories: [{ id: 1, galaxy_id: mockHistoryGalaxyId }],
      datasets: [datasetRow],
      analysis_outputs: [
        { id: 5, analysis_id: 1, dataset_id: 9, job_id: 41, state: 'ok' },
        { id: 6, analysis_id: 1, dataset_id: 9, job_id: 42, state: 'running' },
      ],
    })
    const nonTerminalDataset = { ...mockGalaxyDataset, state: 'running' as bt.DatasetState }
    const layer = createGalaxyLayer('gdid', nonTerminalDataset, null)
    const logs: string[] = []
    const logLayer = createLogCaptureLayer(logs)

    await syncOutputDatasetEffect('gdid', 1, 1, 42, 'owner-uuid-1', supabase, layer)
      .pipe(Effect.provide(logLayer), Effect.runPromise)

    // The skip, not a write: no row moved, and the dataset kept its file.
    expect(calls.update).toBeUndefined()
    expect(calls.insert).toBeUndefined()
    expect(rows('datasets')).toEqual([datasetRow])
    expect(rows('analysis_outputs').find(row => row.id === 5)?.state).toBe('ok')
    expect(logs.some(log => log.includes('output dataset unchanged, skipping upload'))).toBe(true)
  })

  it('streams terminal-ok dataset to storage', async () => {
    const chunks = [new TextEncoder().encode('hello'), new TextEncoder().encode(' world')]
    const terminalDataset = { ...mockGalaxyDataset, state: 'ok' as bt.DatasetState, name: 'terminal.txt' }
    const layer = createGalaxyLayer('gdid', terminalDataset, createMockStream(chunks))
    mockStorageUpload.mockReturnValue(Effect.succeed({ id: 'storage-id', path: 'uuid/terminal.txt' }))
    const supabase = createMockSupabase({
      existingOutputResult: { data: null, error: null },
      historyResult: { data: { galaxy_id: mockHistoryGalaxyId }, error: null },
      datasetInsertResult: { data: { id: 8 }, error: null },
      outputInsertResult: { data: null, error: null },
    })
    const logs: string[] = []
    const logLayer = createLogCaptureLayer(logs)

    await syncOutputDatasetEffect('gdid', 1, 1, 42, 'owner-uuid-1', supabase, layer)
      .pipe(Effect.provide(logLayer), Effect.runPromise)

    expect(mockStorageUpload).toHaveBeenCalled()

    const wrappedStream = mockStorageUpload.mock.calls[0]![2] as ReadableStream<Uint8Array>
    const reader = wrappedStream.getReader()
    let totalBytes = 0

    while (true) {
      const { done, value } = await reader.read()
      if (done)
        break
      totalBytes += value.byteLength
    }

    expect(totalBytes).toBe(11)

    const downloadLogs = logs.filter(log => log.includes('dataset download'))
    expect(downloadLogs).toHaveLength(2)
    expect(downloadLogs[0]).toContain('dataset download started')
    expect(downloadLogs[0]).toContain('analysisId="1"')
    expect(downloadLogs[0]).toContain('jobId=42')
    expect(downloadLogs[0]).toContain('historyId="galaxy-history-1"')
    expect(downloadLogs[0]).toContain('datasetId="gdid"')
    expect(downloadLogs[1]).toContain('dataset download returned')

    const streamLogs = logs.filter(log => log.includes('context="sync-output"'))
    expect(streamLogs).toHaveLength(3)
    expect(streamLogs[0]).toContain('[sync-output] stream chunk')
    expect(streamLogs[0]).toContain('chunkBytes=5')
    expect(streamLogs[0]).toContain('totalBytes=5')
    expect(streamLogs[1]).toContain('[sync-output] stream chunk')
    expect(streamLogs[1]).toContain('chunkBytes=6')
    expect(streamLogs[1]).toContain('totalBytes=11')
    expect(streamLogs[2]).toContain('[sync-output] stream finished')
    expect(streamLogs[2]).toContain('totalBytes=11')

    expect(logs.some(log => log.includes('dataset upsert complete'))).toBe(true)
  })

  it('updates an existing output dataset when state differs', async () => {
    const terminalDataset = { ...mockGalaxyDataset, state: 'ok' as bt.DatasetState }
    const layer = createGalaxyLayer('gdid', terminalDataset, createMockStream())
    mockStorageUpload.mockReturnValue(Effect.succeed({ id: 'storage-id', path: 'uuid/terminal.txt' }))
    const supabase = createMockSupabase({
      existingOutputResult: {
        data: {
          id: 9,
          storage_object_id: 'storage-object-1',
          analysis_outputs: [{ id: 5, state: 'running' }],
        },
        error: null,
      },
      historyResult: { data: { galaxy_id: mockHistoryGalaxyId }, error: null },
      datasetUpdateResult: { data: null, error: null },
      outputUpdateResult: { data: null, error: null },
    })

    await Effect.runPromise(syncOutputDatasetEffect('gdid', 1, 23, 42, 'owner-uuid-1', supabase, layer))

    expect(mockStorageUpload).toHaveBeenCalled()
    // The path the sync asked for, not the mock's echo (!269, R1).
    expect(mockStorageUpload.mock.calls[0]![1]).toBe(`23/dataset-uuid-1/${terminalDataset.name}`)
    expect(supabase.schema('galaxy').from).toHaveBeenCalledWith('datasets')
    expect(supabase.schema('galaxy').from).toHaveBeenCalledWith('analysis_outputs')

    const calls = (supabase as any).__calls
    expect(calls.insert).toBeUndefined()
    expect(calls.insertSelect).toBeUndefined()

    expect(calls.select).toContainEqual(['id, storage_object_id, analysis_outputs!left(id, state)'])

    expect(calls.update).toHaveLength(3)
    expect(calls.update[0]).toEqual([{ owner: 'owner-uuid-1' }])
    expect(calls.update[1]).toEqual([
      {
        dataset_name: terminalDataset.name,
        galaxy_metadata: {
          extension: terminalDataset.extension,
          data_lines: terminalDataset.metadata_data_lines,
          misc_blurb: terminalDataset.misc_blurb,
          peek: terminalDataset.peek,
        },
        storage_object_id: 'storage-id',
        storage_path: 'uuid/terminal.txt',
      },
    ])
    expect(calls.update[2]).toEqual([{ state: terminalDataset.state }])
    expect(calls.from).toContainEqual(['objects'])
    expect(calls.updateEq).toEqual([['id', 'storage-id'], ['id', 9], ['id', 5]])
  })

  it('claims the owner again when the upload overwrites the object the dataset row already points to (!269, R4)', async () => {
    // An earlier attempt uploaded to the fixed path, pointed the row to the
    // object, then failed on the analysis_outputs update. This attempt's
    // upsert keeps that object's id and empties its owner, so the owner must
    // be set again even though the row already names the object.
    const terminalDataset = { ...mockGalaxyDataset, state: 'ok' as bt.DatasetState, name: 'terminal.txt' }
    const layer = createGalaxyLayer('gdid', terminalDataset, createMockStream())
    mockStorageUpload.mockReturnValue(Effect.succeed({ id: 'storage-id', path: '23/dataset-uuid-1/terminal.txt' }))
    const supabase = createMockSupabase({
      existingOutputResult: {
        data: { id: 9, storage_object_id: 'storage-id', analysis_outputs: [{ id: 5, state: 'running' }] },
        error: null,
      },
      historyResult: { data: { galaxy_id: mockHistoryGalaxyId }, error: null },
      datasetUpdateResult: { data: null, error: null },
      outputUpdateResult: { data: null, error: null },
    })

    await Effect.runPromise(syncOutputDatasetEffect('gdid', 1, 23, 42, 'owner-uuid-1', supabase, layer))

    expect(mockStorageUpload.mock.calls[0]![1]).toBe('23/dataset-uuid-1/terminal.txt')
    const calls = (supabase as any).__calls
    expect(calls.update[0]).toEqual([{ owner: 'owner-uuid-1' }])
    expect(calls.updateEq[0]).toEqual(['id', 'storage-id'])
  })

  it('clears stale storage references when re-syncing an existing non-terminal dataset', async () => {
    const updatedDataset = { ...mockGalaxyDataset, state: 'running' as bt.DatasetState, name: 'renamed.txt', metadata_data_lines: 200, misc_blurb: '200 lines', peek: 'updated peek' }
    const layer = createGalaxyLayer('gdid', updatedDataset, null)
    const supabase = createMockSupabase({
      // The output row last recorded `queued`, Galaxy reports `running`: the
      // states differ, so no skip fires and the re-sync clears the row's
      // stale storage references — a non-terminal dataset holds no file.
      existingOutputResult: {
        data: { id: 9, storage_object_id: 'stale-storage-object', analysis_outputs: [{ id: 5, state: 'queued' }] },
        error: null,
      },
      historyResult: { data: { galaxy_id: mockHistoryGalaxyId }, error: null },
      datasetUpdateResult: { data: null, error: null },
      outputUpdateResult: { data: null, error: null },
    })

    await Effect.runPromise(syncOutputDatasetEffect('gdid', 1, 1, 42, 'owner-uuid-1', supabase, layer))

    expect(mockStorageUpload).not.toHaveBeenCalled()

    const calls = (supabase as any).__calls
    expect(calls.insert).toBeUndefined()
    expect(calls.insertSelect).toBeUndefined()

    expect(calls.update).toHaveLength(2)
    expect(calls.update[0]).toEqual([
      {
        dataset_name: updatedDataset.name,
        galaxy_metadata: {
          extension: updatedDataset.extension,
          data_lines: updatedDataset.metadata_data_lines,
          misc_blurb: updatedDataset.misc_blurb,
          peek: updatedDataset.peek,
        },
        storage_object_id: null,
        storage_path: null,
      },
    ])
    expect(calls.update[1]).toEqual([{ state: updatedDataset.state }])
    // The dataset row the lookup answered, then its output row.
    expect(calls.updateEq).toEqual([['id', 9], ['id', 5]])
  })

  it('streams terminal-ok dataset to storage from Node ReadableStream', async () => {
    const chunks = [Buffer.from('hello'), Buffer.from(' world')]
    const terminalDataset = { ...mockGalaxyDataset, state: 'ok' as bt.DatasetState, name: 'terminal.txt' }
    const layer = createGalaxyLayer('gdid', terminalDataset, Readable.from(chunks))
    mockStorageUpload.mockReturnValue(Effect.succeed({ id: 'storage-id', path: 'uuid/terminal.txt' }))
    const supabase = createMockSupabase({
      existingOutputResult: { data: null, error: null },
      historyResult: { data: { galaxy_id: mockHistoryGalaxyId }, error: null },
      datasetInsertResult: { data: { id: 8 }, error: null },
      outputInsertResult: { data: null, error: null },
    })
    const logs: string[] = []
    const logLayer = createLogCaptureLayer(logs)

    await syncOutputDatasetEffect('gdid', 1, 1, 42, 'owner-uuid-1', supabase, layer)
      .pipe(Effect.provide(logLayer), Effect.runPromise)

    expect(mockStorageUpload).toHaveBeenCalled()

    const nodeStream = mockStorageUpload.mock.calls[0]![2] as NodeJS.ReadableStream
    const received: Buffer[] = []
    await new Promise<void>((resolve, reject) => {
      nodeStream.on('data', chunk => received.push(chunk as Buffer))
      nodeStream.on('end', () => resolve())
      nodeStream.on('error', reject)
    })

    expect(Buffer.concat(received).toString()).toBe('hello world')

    const downloadLogs = logs.filter(log => log.includes('dataset download'))
    expect(downloadLogs).toHaveLength(2)
    expect(downloadLogs[0]).toContain('dataset download started')
    expect(downloadLogs[1]).toContain('dataset download returned')

    const streamLogs = logs.filter(log => log.includes('context="sync-output"'))
    expect(streamLogs).toHaveLength(3)
    expect(streamLogs[0]).toContain('[sync-output] stream chunk')
    expect(streamLogs[0]).toContain('chunkBytes=5')
    expect(streamLogs[0]).toContain('totalBytes=5')
    expect(streamLogs[1]).toContain('[sync-output] stream chunk')
    expect(streamLogs[1]).toContain('chunkBytes=6')
    expect(streamLogs[1]).toContain('totalBytes=11')
    expect(streamLogs[2]).toContain('[sync-output] stream finished')
    expect(streamLogs[2]).toContain('totalBytes=11')

    expect(logs.some(log => log.includes('dataset upsert complete'))).toBe(true)
  })

  it('fails with SyncOutputError when dataset insert returns an error', async () => {
    const terminalDataset = { ...mockGalaxyDataset, state: 'ok' as bt.DatasetState }
    const layer = createGalaxyLayer('gdid', terminalDataset, createMockStream())
    mockStorageUpload.mockReturnValue(Effect.succeed({ id: 'storage-id', path: 'uuid/terminal.txt' }))
    const supabase = createMockSupabase({
      existingOutputResult: { data: null, error: null },
      historyResult: { data: { galaxy_id: mockHistoryGalaxyId }, error: null },
      datasetInsertResult: { data: null, error: { message: 'insert failed' } },
    })

    const exit = await Effect.runPromiseExit(syncOutputDatasetEffect('gdid', 1, 1, 42, 'owner-uuid-1', supabase, layer))

    expectFailure(exit, (error) => {
      expect(error).toBeInstanceOf(SyncOutputError)
      expect((error as SyncOutputError).message).toContain('insert failed')
    })
  })

  it('uploads a terminal-ok output to a path fixed by its history row id and its Galaxy uuid', async () => {
    // The history row id (31) differs from the analysis id (1) and from the
    // history's Galaxy id (!269, R2), and the dataset's uuid from its Galaxy
    // id ('gdid', computable from Galaxy's sequential ids, !269 R3), so a path
    // built from any of them fails here.
    const terminalDataset = { ...mockGalaxyDataset, state: 'ok' as bt.DatasetState, name: 'terminal.txt' }
    const layer = createGalaxyLayer('gdid', terminalDataset, createMockStream())
    mockStorageUpload.mockReturnValue(Effect.succeed({ id: 'storage-id', path: '31/dataset-uuid-1/terminal.txt' }))
    const supabase = createMockSupabase({
      existingOutputResult: { data: null, error: null },
      historyResult: { data: { galaxy_id: mockHistoryGalaxyId }, error: null },
      datasetInsertResult: { data: { id: 8 }, error: null },
      outputInsertResult: { data: null, error: null },
    })

    await Effect.runPromise(syncOutputDatasetEffect('gdid', 1, 31, 42, 'owner-uuid-1', supabase, layer))

    expect(mockStorageUpload).toHaveBeenCalledTimes(1)
    expect(mockStorageUpload.mock.calls[0]![1]).toBe('31/dataset-uuid-1/terminal.txt')
  })

  it('uploads a retried output to the path its interrupted attempt used, so no second file is left (#264)', async () => {
    // The first attempt's upload lands and its dataset row does not: the
    // retry must overwrite that file rather than add one at a new path.
    const terminalDataset = { ...mockGalaxyDataset, state: 'ok' as bt.DatasetState, name: 'terminal.txt' }
    mockStorageUpload.mockReturnValue(Effect.succeed({ id: 'storage-id', path: '1/dataset-uuid-1/terminal.txt' }))
    const failed = createMockSupabase({
      existingOutputResult: { data: null, error: null },
      historyResult: { data: { galaxy_id: mockHistoryGalaxyId }, error: null },
      datasetInsertResult: { data: null, error: { message: 'insert failed' } },
    })
    const retried = createMockSupabase({
      existingOutputResult: { data: null, error: null },
      historyResult: { data: { galaxy_id: mockHistoryGalaxyId }, error: null },
      datasetInsertResult: { data: { id: 8 }, error: null },
      outputInsertResult: { data: null, error: null },
    })

    const first = await Effect.runPromiseExit(syncOutputDatasetEffect('gdid', 1, 1, 42, 'owner-uuid-1', failed, createGalaxyLayer('gdid', terminalDataset, createMockStream())))
    await Effect.runPromise(syncOutputDatasetEffect('gdid', 1, 1, 42, 'owner-uuid-1', retried, createGalaxyLayer('gdid', terminalDataset, createMockStream())))

    expectFailureOf(first, SyncOutputError, error => expect(error.message).toContain('insert failed'))
    expect(mockStorageUpload).toHaveBeenCalledTimes(2)
    expect(mockStorageUpload.mock.calls[1]![1]).toBe(mockStorageUpload.mock.calls[0]![1])
    // An upsert empties the object's owner, so the retry must claim it again.
    const calls = (retried as any).__calls
    expect(calls.update[0]).toEqual([{ owner: 'owner-uuid-1' }])
    expect(calls.updateEq[0]).toEqual(['id', 'storage-id'])
  })

  it('fails with SyncOutputError when analysis_outputs insert returns an error', async () => {
    const terminalDataset = { ...mockGalaxyDataset, state: 'ok' as bt.DatasetState }
    const layer = createGalaxyLayer('gdid', terminalDataset, createMockStream())
    mockStorageUpload.mockReturnValue(Effect.succeed({ id: 'storage-id', path: 'uuid/terminal.txt' }))
    const supabase = createMockSupabase({
      existingOutputResult: { data: null, error: null },
      historyResult: { data: { galaxy_id: mockHistoryGalaxyId }, error: null },
      datasetInsertResult: { data: { id: 8 }, error: null },
      outputInsertResult: { data: null, error: { message: 'analysis_outputs insert failed' } },
    })

    const exit = await Effect.runPromiseExit(syncOutputDatasetEffect('gdid', 1, 1, 42, 'owner-uuid-1', supabase, layer))

    expectFailure(exit, (error) => {
      expect(error).toBeInstanceOf(SyncOutputError)
      expect((error as SyncOutputError).message).toContain('analysis_outputs insert failed')
    })

    const calls = (supabase as any).__calls
    expect(calls.insert).toHaveLength(2)
    expect(calls.insert[0][0]).toMatchObject({ owner_id: 'owner-uuid-1', galaxy_id: 'gdid' })
    expect(calls.insert[1][0]).toMatchObject({ analysis_id: 1, dataset_id: 8, job_id: 42, state: 'ok' })
  })

  it('fails with SyncOutputError when the stored-file completion\'s analysis_outputs insert returns an error', async () => {
    // The reuse branch's completion writes the missing analysis_outputs row
    // too (R4 of the !266 first review): a refusal fails the attempt, it
    // does not log the completion and return — an ended analysis would be
    // marked synced with its output row still missing, the #263 symptom
    // without the retry.
    const terminalDataset = { ...mockGalaxyDataset, state: 'ok' as bt.DatasetState }
    const layer = createGalaxyLayer('gdid', terminalDataset, createMockStream())
    const supabase = createMockSupabase({
      existingOutputResult: {
        data: { id: 9, storage_object_id: 'storage-object-1', analysis_outputs: [] },
        error: null,
      },
      historyResult: { data: { galaxy_id: mockHistoryGalaxyId }, error: null },
      outputInsertResult: { data: null, error: { message: 'stored-file insert refused' } },
    })
    const logs: string[] = []
    const logLayer = createLogCaptureLayer(logs)

    const exit = await Effect.runPromiseExit(syncOutputDatasetEffect('gdid', 1, 7, 42, 'owner-uuid-1', supabase, layer)
      .pipe(Effect.provide(logLayer)))

    expectFailure(exit, (error) => {
      expect(error).toBeInstanceOf(SyncOutputError)
      expect((error as SyncOutputError).message).toContain('stored-file insert refused')
    })
    // The refused insert named this analysis, not the history (R7 of the
    // !266 second review): the two ids differ in the call, and the mock
    // records the insert's arguments even when it answers an error.
    const calls = (supabase as any).__calls
    expect(calls.insert).toHaveLength(1)
    expect(calls.insert[0][0]).toEqual({ analysis_id: 1, dataset_id: 9, job_id: 42, state: 'ok' })
    expect(logs.some(log => log.includes('orphaned output dataset completed'))).toBe(false)
  })

  it('fails with SyncOutputError when the changed-output completion\'s analysis_outputs insert returns an error', async () => {
    // The changed-output path writes the missing analysis_outputs row after
    // updating the dataset row (R4 of the !266 first review): a refusal
    // fails the attempt, leaving the row orphaned for the next one to heal,
    // and never logs a completion that did not happen.
    const nonTerminalDataset = { ...mockGalaxyDataset, state: 'running' as bt.DatasetState }
    const layer = createGalaxyLayer('gdid', nonTerminalDataset, null)
    const supabase = createMockSupabase({
      existingOutputResult: {
        data: { id: 9, storage_object_id: null, analysis_outputs: [] },
        error: null,
      },
      historyResult: { data: { galaxy_id: mockHistoryGalaxyId }, error: null },
      datasetUpdateResult: { data: null, error: null },
      outputInsertResult: { data: null, error: { message: 'changed-output insert refused' } },
    })
    const logs: string[] = []
    const logLayer = createLogCaptureLayer(logs)

    const exit = await Effect.runPromiseExit(syncOutputDatasetEffect('gdid', 1, 7, 42, 'owner-uuid-1', supabase, layer)
      .pipe(Effect.provide(logLayer)))

    expectFailure(exit, (error) => {
      expect(error).toBeInstanceOf(SyncOutputError)
      expect((error as SyncOutputError).message).toContain('changed-output insert refused')
    })
    // The dataset row was updated where it stands before the refusal
    const calls = (supabase as any).__calls
    expect(calls.update).toHaveLength(1)
    // The refused insert named this analysis, not the history (R7 of the
    // !266 second review).
    expect(calls.insert).toHaveLength(1)
    expect(calls.insert[0][0]).toEqual({ analysis_id: 1, dataset_id: 9, job_id: 42, state: 'running' })
    expect(logs.some(log => log.includes('orphaned output dataset completed'))).toBe(false)
  })

  it('fails with SyncOutputError when Galaxy is unreachable', async () => {
    const layer = createFailingGalaxyLayer(new Error('Service Unavailable'))
    const supabase = createMockSupabase({
      existingOutputResult: { data: null, error: null },
      historyResult: { data: { galaxy_id: mockHistoryGalaxyId }, error: null },
    })

    const exit = await Effect.runPromiseExit(syncOutputDatasetEffect('gdid', 1, 1, 42, 'owner-uuid-1', supabase, layer))

    expectFailure(exit, (error) => {
      expect(error).toBeInstanceOf(SyncOutputError)
      expect((error as SyncOutputError).message).toContain('Service Unavailable')
    })
  })

  it('keeps the call limit\'s TimeoutError under its SyncOutputError', async () => {
    // The dataset description fetch cut off by the 60 s call limit — 50 ms
    // here — keeps its `TimeoutError` under the domain error (R5 of the
    // !255 first review), which is how the sync contract describes a
    // timed-out call.
    const display: { signal?: AbortSignal } = {}
    const fetchLayer = Layer.succeed(
      GalaxyFetch,
      ((_url: string, options?: { signal?: AbortSignal }) => {
        display.signal = options?.signal
        return new Promise(() => {})
      }) as unknown as GalaxyFetch['Service'],
    )
    const layer = Layer.merge(
      fetchLayer,
      makeConfigLayer({ apiKey: 'test-key', url: 'https://galaxy.test', callTimeoutMs: 50 }),
    )
    const supabase = createMockSupabase({
      existingOutputResult: { data: null, error: null },
      historyResult: { data: { galaxy_id: mockHistoryGalaxyId }, error: null },
    })

    const exit = await Effect.runPromiseExit(syncOutputDatasetEffect('gdid', 1, 1, 42, 'owner-uuid-1', supabase, layer))

    expectFailure(exit, (error) => {
      const syncError = error as SyncOutputError
      expect(syncError.message).toContain('Failed to fetch dataset from Galaxy')
      expect(Cause.isTimeoutError((syncError.cause as { cause?: unknown } | undefined)?.cause)).toBe(true)
    })
    // Effect's interruption aborted the request instead of letting it run on.
    expect(display.signal?.aborted).toBe(true)
  })
})

describe('a dataset\'s column types and column names (#280)', () => {
  const columnTypes = ['str', 'int', 'float']
  const columnNames = ['gene', 'count', 'score']

  /** The `galaxy_metadata` a sync of `dataset` wrote to a new dataset row, as stored (JSON). */
  async function storedMetadataOfNewRow(dataset: bt.GalaxyDataset) {
    const layer = createGalaxyLayer('gdid', dataset, null)
    const supabase = createMockSupabase({
      existingOutputResult: { data: null, error: null },
      historyResult: { data: { galaxy_id: mockHistoryGalaxyId }, error: null },
      datasetInsertResult: { data: { id: 7 }, error: null },
      outputInsertResult: { data: null, error: null },
    })

    await Effect.runPromise(syncOutputDatasetEffect('gdid', 1, 1, 42, 'owner-uuid-1', supabase, layer))

    const calls = (supabase as any).__calls
    const datasetInsert = calls.insert.find(([payload]: [Record<string, unknown>]) => 'galaxy_metadata' in payload)
    return JSON.parse(JSON.stringify(datasetInsert[0].galaxy_metadata))
  }

  /** The `galaxy_metadata` a sync of `dataset` wrote over an existing dataset row, as stored (JSON). */
  async function storedMetadataOfExistingRow(dataset: bt.GalaxyDataset) {
    const layer = createGalaxyLayer('gdid', dataset, null)
    const supabase = createMockSupabase({
      existingOutputResult: {
        data: { id: 9, storage_object_id: null, analysis_outputs: [{ id: 5, state: 'queued' }] },
        error: null,
      },
      historyResult: { data: { galaxy_id: mockHistoryGalaxyId }, error: null },
      datasetUpdateResult: { data: null, error: null },
      outputUpdateResult: { data: null, error: null },
    })

    await Effect.runPromise(syncOutputDatasetEffect('gdid', 1, 1, 42, 'owner-uuid-1', supabase, layer))

    const calls = (supabase as any).__calls
    const datasetUpdate = calls.update.find(([payload]: [Record<string, unknown>]) => 'galaxy_metadata' in payload)
    return JSON.parse(JSON.stringify(datasetUpdate[0].galaxy_metadata))
  }

  const running = { ...mockGalaxyDataset, state: 'running' as bt.DatasetState }

  it('stores the column types and column names Galaxy sent on a new output dataset', async () => {
    const stored = await storedMetadataOfNewRow({ ...running, metadata_column_types: columnTypes, metadata_column_names: columnNames })

    expect(stored.column_types).toEqual(['str', 'int', 'float'])
    expect(stored.column_names).toEqual(['gene', 'count', 'score'])
  })

  it('stores the column types and column names Galaxy sent over an existing output dataset', async () => {
    const stored = await storedMetadataOfExistingRow({ ...running, metadata_column_types: columnTypes, metadata_column_names: columnNames })

    expect(stored.column_types).toEqual(['str', 'int', 'float'])
    expect(stored.column_names).toEqual(['gene', 'count', 'score'])
  })

  // Galaxy sends `[]` for a tabular dataset whose metadata is unset or whose
  // file names no columns (Tabular's `default=[]`, Galaxy 26.1); it is stored
  // as sent, not taken for absent (R1 of the !279 first review).
  it('stores the empty column types and column names Galaxy sent on a new output dataset', async () => {
    const stored = await storedMetadataOfNewRow({ ...running, metadata_column_types: [], metadata_column_names: [] })

    expect(stored.column_types).toEqual([])
    expect(stored.column_names).toEqual([])
  })

  it('stores the empty column types and column names Galaxy sent over an existing output dataset', async () => {
    const stored = await storedMetadataOfExistingRow({ ...running, metadata_column_types: [], metadata_column_names: [] })

    expect(stored.column_types).toEqual([])
    expect(stored.column_names).toEqual([])
  })

  // `mockGalaxyDataset` carries neither field, as Galaxy sends a dataset
  // whose datatype is not tabular.
  it('stores neither on a new output dataset Galaxy sent neither for', async () => {
    const stored = await storedMetadataOfNewRow(running)

    expect(stored).not.toHaveProperty('column_types')
    expect(stored).not.toHaveProperty('column_names')
  })

  it('stores neither over an existing output dataset Galaxy sent neither for', async () => {
    const stored = await storedMetadataOfExistingRow(running)

    expect(stored).not.toHaveProperty('column_types')
    expect(stored).not.toHaveProperty('column_names')
  })
})

describe('a dataset download cut off mid-body (#238, R1 of the !255 first review)', () => {
  // The real upload, reading the stream through the Supabase double below,
  // instead of this file's stand-in, which never reads it.
  beforeEach(async () => {
    const { uploadStreamToStorage } = await vi.importActual<typeof import('../../../../../src/runtime/server/utils/grizzle/supabase')>(
      '../../../../../src/runtime/server/utils/grizzle/supabase',
    )
    mockStorageUpload.mockImplementation(uploadStreamToStorage)
  })

  /** The call limit and the analysis limit, scaled down as the reviewer's reproduction scaled them. */
  const callTimeoutMs = 50
  const analysisTimeoutMs = 300

  const terminalDataset = { ...mockGalaxyDataset, state: 'ok' as bt.DatasetState, name: 'terminal.txt' }

  /**
   * A Galaxy that describes the dataset, then answers its download's headers
   * at once and sends one chunk of the body, then nothing more, until the
   * request is aborted, which errors the body as a real fetch's abort does.
   * `display.signal` is the signal the download was sent with.
   */
  function stalledDownloadGalaxy(blendtypeConfig: Partial<{ callTimeoutMs: number }> = {}) {
    const display: { signal?: AbortSignal } = {}
    const fetchLayer = Layer.succeed(
      GalaxyFetch,
      (async (url: string, options?: { signal?: AbortSignal }) => {
        if (!url.endsWith('/display'))
          return terminalDataset
        const signal = options?.signal
        display.signal = signal
        return new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('first chunk'))
            signal?.addEventListener('abort', () => controller.error(signal.reason))
          },
        })
      }) as unknown as GalaxyFetch['Service'],
    )
    const layer = Layer.merge(fetchLayer, makeConfigLayer({ apiKey: 'test-key', url: 'https://galaxy.test', ...blendtypeConfig }))
    return { layer, display }
  }

  /**
   * An upload that reads its body as storage-js hands it to fetch: to its
   * end, answering an error, as storage-js does, when the body fails.
   * `read` settles with how the reading ended.
   */
  function readingUpload() {
    let settle!: (ending: 'read to its end' | 'failed') => void
    const read = new Promise<'read to its end' | 'failed'>(resolve => settle = resolve)
    const upload = async (_path: string, body: unknown) => {
      try {
        await new Response(body as ReadableStream<Uint8Array>).arrayBuffer()
        settle('read to its end')
        return { data: { id: 'storage-id', path: 'uuid/terminal.txt' }, error: null }
      }
      catch {
        settle('failed')
        return { data: null, error: { message: 'fetch failed' } }
      }
    }
    return { upload, read }
  }

  function supabaseUploadingWith(upload: ReturnType<typeof readingUpload>['upload']) {
    return createMockSupabase({
      upload,
      existingOutputResult: { data: null, error: null },
      historyResult: { data: { galaxy_id: mockHistoryGalaxyId }, error: null },
      datasetInsertResult: { data: { id: 8 }, error: null },
      outputInsertResult: { data: null, error: null },
    })
  }

  it('fails the dataset once Galaxy sends nothing for the call limit, as a timed-out call, and aborts the download under the upload', async () => {
    const galaxy = stalledDownloadGalaxy({ callTimeoutMs })
    const storage = readingUpload()
    const started = Date.now()

    // The analysis limit wraps the attempt, as `syncAnalysisEffect` wraps it.
    const exit = await Effect.runPromiseExit(
      syncOutputDatasetEffect('gdid', 1, 1, 42, 'owner-uuid-1', supabaseUploadingWith(storage.upload), galaxy.layer)
        .pipe(Effect.timeout(analysisTimeoutMs)),
    )

    const elapsedMs = Date.now() - started
    // The call limit cut the attempt off, not the analysis limit: the
    // failure is the dataset's own, and came well before 300 ms.
    expectFailureOf(exit, SyncOutputError, (error) => {
      expect(error.message).toContain('Failed to download dataset stream from Galaxy')
      expect(error.message).toContain('Galaxy sent no data within 50 ms')
      // The download's error is kept, with the timeout under it — not the
      // upload's own "fetch failed", which says nothing of why.
      expect(Cause.isTimeoutError((error.cause as { cause?: unknown } | undefined)?.cause)).toBe(true)
    })
    expect(elapsedMs).toBeLessThan(analysisTimeoutMs)
    expect(galaxy.display.signal?.aborted).toBe(true)
    await expect(storage.read).resolves.toBe('failed')
  })

  it('aborts the download, and the upload reading it stops, when the attempt is cut off mid-body', async () => {
    // No call limit: only the analysis limit ends this attempt, here a
    // short one, since nothing else could.
    const galaxy = stalledDownloadGalaxy()
    const storage = readingUpload()

    const exit = await Effect.runPromiseExit(
      syncOutputDatasetEffect('gdid', 1, 1, 42, 'owner-uuid-1', supabaseUploadingWith(storage.upload), galaxy.layer)
        .pipe(Effect.timeout(50)),
    )

    expectFailure(exit, (error) => {
      expect(error).toBeInstanceOf(Cause.TimeoutError)
    })
    expect(galaxy.display.signal?.aborted).toBe(true)
    // The upload the interruption left behind stops reading, so no body that
    // Galaxy finishes later can land in storage with no dataset row.
    await expect(storage.read).resolves.toBe('failed')
  })
})

describe('logStreamBytes', () => {
  it('logs a web stream read error', async () => {
    const logs: string[] = []
    const context = createLogCaptureContext(logs)
    const error = new Error('web read failed')
    const source = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.error(error)
      },
    })

    const wrapped = logStreamBytes(source, context, 'history-id', 'dataset-id') as ReadableStream<Uint8Array>

    await expect((async () => {
      const reader = wrapped.getReader()
      await reader.read()
    })()).rejects.toThrow('web read failed')

    const syncOutputLogs = logs.filter(log => log.includes('context="sync-output"'))
    expect(syncOutputLogs).toHaveLength(1)
    expect(syncOutputLogs[0]).toContain('[sync-output] stream error')
    expect(syncOutputLogs[0]).toContain('streamError="web read failed"')
  })

  it('logs a Node stream error and destroys the passthrough', async () => {
    const logs: string[] = []
    const context = createLogCaptureContext(logs)
    const error = new Error('node read failed')
    const source = new Readable({ read() {} })
    const wrapped = logStreamBytes(source, context, 'history-id', 'dataset-id') as Readable

    const received: Buffer[] = []
    const endPromise = new Promise<void>((resolve, reject) => {
      wrapped.on('data', chunk => received.push(chunk as Buffer))
      wrapped.on('error', (err) => {
        expect(err.message).toBe('node read failed')
        resolve()
      })
      wrapped.on('end', () => reject(new Error('expected error')))
    })

    wrapped.once('data', () => {
      process.nextTick(() => source.emit('error', error))
    })
    source.push(Buffer.from('hello'))

    await endPromise

    expect(Buffer.concat(received).toString()).toBe('hello')
    expect(wrapped.destroyed).toBe(true)

    const syncOutputLogs = logs.filter(log => log.includes('context="sync-output"'))
    expect(syncOutputLogs).toHaveLength(2)
    expect(syncOutputLogs[0]).toContain('[sync-output] stream chunk')
    expect(syncOutputLogs[0]).toContain('chunkBytes=5')
    expect(syncOutputLogs[0]).toContain('totalBytes=5')
    expect(syncOutputLogs[1]).toContain('[sync-output] stream error')
    expect(syncOutputLogs[1]).toContain('streamError="node read failed"')
  })
})
