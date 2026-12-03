import type * as bt from 'blendtype'
import { describe, expect, it } from 'vitest'
import { galaxyMetadataOf } from '../../../../../src/runtime/server/utils/grizzle/sync/datasetMetadata'
import { mockGalaxyDataset } from '../../../fixtures'

/** What the builder answers, as Postgres stores it: JSON drops an `undefined`. */
function stored(dataset: bt.GalaxyDataset) {
  return JSON.parse(JSON.stringify(galaxyMetadataOf(dataset)))
}

describe('galaxyMetadataOf', () => {
  it('copies each field Galaxy sent', () => {
    expect(stored({
      ...mockGalaxyDataset,
      extension: 'tabular',
      metadata_data_lines: 42,
      metadata_column_types: ['str', 'int'],
      metadata_column_names: ['gene', 'count'],
      misc_blurb: '42 lines',
      peek: '<table>…</table>',
    })).toStrictEqual({
      extension: 'tabular',
      data_lines: 42,
      column_types: ['str', 'int'],
      column_names: ['gene', 'count'],
      misc_blurb: '42 lines',
      peek: '<table>…</table>',
    })
  })

  // Galaxy sends `[]` for a tabular dataset with nothing set; it is stored as
  // sent (R1 of the !279 first review).
  it('stores the empty column types and column names Galaxy sent', () => {
    const metadata = stored({ ...mockGalaxyDataset, metadata_column_types: [], metadata_column_names: [] })

    expect(metadata.column_types).toStrictEqual([])
    expect(metadata.column_names).toStrictEqual([])
  })

  it('leaves out what Galaxy did not send', () => {
    expect(stored({ ...mockGalaxyDataset, extension: 'txt', metadata_data_lines: 7, misc_blurb: null, peek: null })).toStrictEqual({ extension: 'txt', data_lines: 7 })
  })

  // GalaxyDataset types the count as always sent; a dataset Galaxy has not
  // counted reads as no lines, as the output sync stored it before (R4 of
  // the !281 first review).
  it('stores no lines when Galaxy sends no line count', () => {
    const { metadata_data_lines: _lines, ...uncounted } = mockGalaxyDataset

    expect(stored(uncounted as bt.GalaxyDataset).data_lines).toBe(0)
  })

  it('leaves out an empty blurb and an empty peek', () => {
    const metadata = stored({ ...mockGalaxyDataset, misc_blurb: '', peek: '' })

    expect(metadata).not.toHaveProperty('misc_blurb')
    expect(metadata).not.toHaveProperty('peek')
  })
})
