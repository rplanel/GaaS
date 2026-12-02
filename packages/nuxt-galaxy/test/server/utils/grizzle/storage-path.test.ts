import { describe, expect, it } from 'vitest'
import { datasetStoragePath } from '../../../../src/runtime/server/utils/grizzle/storage-path'

describe('datasetStoragePath', () => {
  it('places a dataset under its history row id and its Galaxy id, keeping its name last', () => {
    expect(datasetStoragePath(31, 'galaxy-dataset-1', 'reads.fastq'))
      .toBe('31/galaxy-dataset-1/reads.fastq')
  })
})
