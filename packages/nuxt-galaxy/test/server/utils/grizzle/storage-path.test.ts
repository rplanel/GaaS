import { describe, expect, it } from 'vitest'
import { datasetStoragePath } from '../../../../src/runtime/server/utils/grizzle/storage-path'

describe('datasetStoragePath', () => {
  it('places a dataset under its history row id and its Galaxy uuid, keeping its name last', () => {
    expect(datasetStoragePath(31, '0b1c6e2a-7f3d-4e59-9a8b-2c4d6e8f0a1b', 'reads.fastq'))
      .toBe('31/0b1c6e2a-7f3d-4e59-9a8b-2c4d6e8f0a1b/reads.fastq')
  })
})
