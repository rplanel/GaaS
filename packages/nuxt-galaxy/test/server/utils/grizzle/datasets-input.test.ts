import type * as bt from 'blendtype'
import type { H3Event } from 'h3'
import type { Mock } from 'vitest'
import type { MockDrizzleChain } from '../../fixtures'
import { Effect, Layer } from 'effect'
import { describe, expect, it, vi } from 'vitest'
import {
  getAllAnalysisInputDatasets,
  getAnalysisInputDataset,
  GetAnalysisInputError,
  getOrCreateInputDatasetEffect,
  insertAnalysisInputEffect,
  InsertAnalysisInputError,
} from '../../../../src/runtime/server/utils/grizzle/datasets/input'
import {
  createMockDrizzle,
  createMockServerSupabaseClientLayer,
  createRoutedGalaxyLayer,
  expectFailure,
  mockDbAnalysisInput,
  mockDbDataset,
  mockDbHistory,
  mockDrizzleInsertRejects,
  mockDrizzleSelectRejects,
  mockGalaxyDataset,
} from '../../fixtures'

const mockUploadFileToStorage = vi.fn()

vi.mock('../../../../src/runtime/server/utils/grizzle/supabase', async () => ({
  ...await vi.importActual<typeof import('../../../../src/runtime/server/utils/grizzle/supabase')>('../../../../src/runtime/server/utils/grizzle/supabase'),
  uploadFileToStorage: (...args: unknown[]) => mockUploadFileToStorage(...args),
}))

describe('getAllAnalysisInputDatasets', () => {
  it('should return all input datasets for an analysis', async () => {
    const drizzle = createMockDrizzle()
    const inputs = [
      { analysis_inputs: mockDbAnalysisInput, datasets: mockDbDataset },
    ]
    drizzle.setResult(inputs)

    const result = await getAllAnalysisInputDatasets(1, 'owner-uuid-1').pipe(
      Effect.provide(drizzle.layer),
      Effect.runPromise,
    )

    expect(result).toEqual(inputs)
  })

  it('should return empty array when no inputs exist', async () => {
    const drizzle = createMockDrizzle()
    drizzle.setResult([])

    const result = await getAllAnalysisInputDatasets(1, 'owner-uuid-1').pipe(
      Effect.provide(drizzle.layer),
      Effect.runPromise,
    )

    expect(result).toEqual([])
  })

  it('should fail with GetAnalysisInputError on database error', async () => {
    const drizzle = createMockDrizzle()
    drizzle.mock.select.mockImplementation(mockDrizzleSelectRejects(['from', 'innerJoin', 'where'], new Error('DB error')))

    const exit = await getAllAnalysisInputDatasets(1, 'owner-uuid-1').pipe(
      Effect.provide(drizzle.layer),
      Effect.runPromiseExit,
    )

    expectFailure(exit, (error) => {
      expect(error).toBeInstanceOf(GetAnalysisInputError)
    })
  })
})

describe('getAnalysisInputDataset', () => {
  it('should return input dataset when found', async () => {
    const drizzle = createMockDrizzle()
    const joinResult = {
      datasets: mockDbDataset,
      analysis_inputs: mockDbAnalysisInput,
    }
    drizzle.setResult([joinResult])

    const result = await getAnalysisInputDataset('galaxy-dataset-1', 1, 'owner-uuid-1').pipe(
      Effect.provide(drizzle.layer),
      Effect.runPromise,
    )

    expect(result).toEqual(joinResult)
  })

  it('should return null when input dataset is not found', async () => {
    const drizzle = createMockDrizzle()
    drizzle.setResult([])

    const result = await getAnalysisInputDataset('nonexistent', 1, 'owner-uuid-1').pipe(
      Effect.provide(drizzle.layer),
      Effect.runPromise,
    )

    expect(result).toBeNull()
  })
})

describe('insertAnalysisInputEffect', () => {
  it('should insert an analysis input and return the result', async () => {
    const drizzle = createMockDrizzle()
    drizzle.setResult([mockDbAnalysisInput])

    const result = await insertAnalysisInputEffect(1, 1, 'ok').pipe(
      Effect.provide(drizzle.layer),
      Effect.runPromise,
    )

    expect(result).toEqual(mockDbAnalysisInput)
    expect(drizzle.mock.insert).toHaveBeenCalled()
  })

  it('should fail with InsertAnalysisInputError on database error', async () => {
    const drizzle = createMockDrizzle()
    drizzle.mock.insert.mockImplementation(mockDrizzleInsertRejects(['values', 'returning', 'onConflictDoNothing'], new Error('Insert failed')))

    const exit = await insertAnalysisInputEffect(1, 1, 'ok').pipe(
      Effect.provide(drizzle.layer),
      Effect.runPromiseExit,
    )

    expectFailure(exit, (error) => {
      expect(error).toBeInstanceOf(InsertAnalysisInputError)
    })
  })
})

describe('getOrCreateInputDatasetEffect: a dataset\'s column types and column names (#280)', () => {
  const okDataset = { ...mockGalaxyDataset, state: 'ok' as bt.DatasetState }

  /** The `galaxyMetadata` the new input dataset row was inserted with, as stored (JSON). */
  async function storedMetadataOfNewInput(dataset: bt.GalaxyDataset) {
    mockUploadFileToStorage.mockReturnValue(Effect.succeed({ id: 'storage-id', path: 'owner-uuid-1/uuid/input.txt' }))
    const drizzle = createMockDrizzle()
    drizzle.enqueueResult([]) // no input row yet
    drizzle.enqueueResult([mockDbHistory])
    drizzle.enqueueResult([mockDbDataset])
    drizzle.enqueueResult([mockDbAnalysisInput])
    const galaxy = createRoutedGalaxyLayer({
      'contents/gdid/display': new Blob(['a\tb\n']),
      'contents/gdid': dataset,
    })

    await getOrCreateInputDatasetEffect('gdid', 1, 1, {} as H3Event, 'owner-uuid-1').pipe(
      Effect.provide(Layer.mergeAll(drizzle.layer, galaxy, createMockServerSupabaseClientLayer().layer)),
      Effect.runPromise,
    )

    const datasetInsert = drizzle.mock.insert.mock.results[0]!.value as MockDrizzleChain
    const [row] = (datasetInsert.values as Mock).mock.calls[0]!
    return JSON.parse(JSON.stringify(row.galaxyMetadata))
  }

  it('stores the column types and column names Galaxy sent on a new input dataset', async () => {
    const stored = await storedMetadataOfNewInput({ ...okDataset, metadata_column_types: ['str', 'int'], metadata_column_names: ['gene', 'count'] })

    expect(stored.column_types).toEqual(['str', 'int'])
    expect(stored.column_names).toEqual(['gene', 'count'])
  })

  // Galaxy sends `[]` for a tabular dataset with nothing set; it is stored as
  // sent (R1 of the !279 first review).
  it('stores the empty column types and column names Galaxy sent on a new input dataset', async () => {
    const stored = await storedMetadataOfNewInput({ ...okDataset, metadata_column_types: [], metadata_column_names: [] })

    expect(stored.column_types).toEqual([])
    expect(stored.column_names).toEqual([])
  })

  it('stores neither on a new input dataset Galaxy sent neither for', async () => {
    const stored = await storedMetadataOfNewInput(okDataset)

    expect(stored).not.toHaveProperty('column_types')
    expect(stored).not.toHaveProperty('column_names')
  })
})
