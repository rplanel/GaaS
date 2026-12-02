import { describe, expect, it } from 'vitest'
import { datasetStoragePath } from '../../../../src/runtime/server/utils/grizzle/storage-path'

describe('datasetStoragePath', () => {
  it('places a dataset under its history and dataset Galaxy ids, keeping its name last', () => {
    expect(datasetStoragePath('galaxy-history-1', 'galaxy-dataset-1', 'reads.fastq'))
      .toBe('galaxy-history-1/galaxy-dataset-1/reads.fastq')
  })
})
