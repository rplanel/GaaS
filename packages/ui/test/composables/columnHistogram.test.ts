import type { ColumnHistogram } from '../../app/composables/summaryTable/columnHistogram'
import { Selection } from '@uwdata/mosaic-core'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { connectColumnHistogram } from '../../app/composables/summaryTable/columnHistogram'
import { isNumbersType } from '../../app/composables/summaryTable/columnTypes'
import { usePageEngine } from '../../app/composables/usePageEngine'
import { createNodeDuckDB } from '../nodeDuckDB'

/**
 * Which columns get a summary, by the type names DuckDB itself gives them:
 * a Parquet file can hold any of DuckDB's numeric types, and the fixtures
 * of the summary table hold only BIGINT and DOUBLE.
 */

const TABLE = 'typed'

const NUMBERS = {
  tiny: 'TINYINT',
  small: 'SMALLINT',
  int: 'INTEGER',
  big: 'BIGINT',
  huge: 'HUGEINT',
  utiny: 'UTINYINT',
  ubig: 'UBIGINT',
  float: 'FLOAT',
  double: 'DOUBLE',
  decimal: 'DECIMAL(10,2)',
}
const OTHERS = {
  text: 'VARCHAR',
  flag: 'BOOLEAN',
  day: 'DATE',
  moment: 'TIMESTAMP',
  list: 'INTEGER[]',
}

beforeAll(async () => {
  usePageEngine({ duckdb: await createNodeDuckDB({}) })
  const columns = Object.entries({ ...NUMBERS, ...OTHERS }).map(([name, type]) => `${name} ${type}`)
  await usePageEngine().coordinator.exec([
    `CREATE TABLE ${TABLE} (${columns.join(', ')})`,
    `INSERT INTO ${TABLE} (big, decimal) SELECT range, range / 4 FROM range(1, 9)`,
  ])
}, 30_000)

let connected: ColumnHistogram | undefined

afterEach(() => {
  connected?.destroy()
  connected = undefined
})

describe('isNumbersType', () => {
  it('summarises every numeric type DuckDB names, and no other', async () => {
    const described = await usePageEngine().coordinator.query(`DESCRIBE ${TABLE}`, { cache: false })
    const types = Object.fromEntries(described.toArray().map(row => [String(row.column_name), String(row.column_type)]))

    for (const name of Object.keys(NUMBERS))
      expect([types[name], isNumbersType(types[name]!)]).toEqual([types[name], true])
    for (const name of Object.keys(OTHERS))
      expect([types[name], isNumbersType(types[name]!)]).toEqual([types[name], false])
  })
})

describe('connectColumnHistogram', { timeout: 30_000 }, () => {
  it('bins a column of decimals', async () => {
    const histogram = connectColumnHistogram({
      coordinator: usePageEngine().coordinator,
      table: TABLE,
      column: 'decimal',
      type: 'DECIMAL(10,2)',
      selection: Selection.crossfilter(),
    })
    connected = histogram

    await vi.waitFor(() => expect(histogram.bins.value).toBeDefined())
    expect(histogram.bins.value).toMatchObject({ min: 0.25, max: 2, integers: false })
    expect(histogram.total.value.reduce((a, b) => a + b, 0)).toBe(8)
    expect(histogram.error.value).toBeUndefined()
  })
})
