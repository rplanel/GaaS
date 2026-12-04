import type { SummaryTableRows } from '../../app/composables/summaryTable/summaryTableRows'
import { clauseInterval, Selection } from '@uwdata/mosaic-core'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { errorText } from '../../app/composables/summaryTable/errorText'
import { connectSummaryTableRows, ROWS_PAGE_SIZE } from '../../app/composables/summaryTable/summaryTableRows'
import { usePageEngine } from '../../app/composables/usePageEngine'
import { createNodeDuckDB } from '../nodeDuckDB'

/**
 * The rows of a summary table, over a real DuckDB, with a filter published
 * into the Selection the way a column summary will publish one (#282).
 */

const TABLE = 'numbers'

beforeAll(async () => {
  usePageEngine({ duckdb: await createNodeDuckDB({}) })
  await usePageEngine().coordinator.exec(`CREATE TABLE ${TABLE} AS SELECT range + 1 AS id FROM range(1000)`)
}, 30_000)

let connected: SummaryTableRows | undefined

afterEach(() => {
  connected?.destroy()
  connected = undefined
})

async function connect(selection = Selection.crossfilter()) {
  connected = connectSummaryTableRows({ coordinator: usePageEngine().coordinator, table: TABLE, selection })
  const rows = connected
  await vi.waitFor(() => {
    expect(rows.total.value).toBe(1000)
    expect(rows.rows.value).toHaveLength(ROWS_PAGE_SIZE)
  })
  return rows
}

const ids = (rows: SummaryTableRows) => rows.rows.value.map(row => Number(row.id))

describe('connectSummaryTableRows', { timeout: 30_000 }, () => {
  it('starts again from the first row when the filter changes', async () => {
    const selection = Selection.crossfilter()
    const rows = await connect(selection)
    rows.loadMore()
    await vi.waitFor(() => expect(rows.rows.value).toHaveLength(2 * ROWS_PAGE_SIZE))

    selection.update(clauseInterval('id', [501, 1000], { source: {} }))

    await vi.waitFor(() => expect(rows.total.value).toBe(500))
    await vi.waitFor(() => expect(ids(rows)[0]).toBe(501))
    expect(ids(rows)).toEqual(Array.from({ length: ROWS_PAGE_SIZE }, (_, i) => 501 + i))
  })

  it('fetches a page once however often the reader asks before it arrives', async () => {
    const rows = await connect()
    rows.loadMore()
    rows.loadMore()
    await vi.waitFor(() => expect(rows.rows.value).toHaveLength(2 * ROWS_PAGE_SIZE))
    // Long enough for a second query of the same page to land.
    await usePageEngine().coordinator.query('SELECT 1', { cache: false })
    await new Promise(resolve => setTimeout(resolve, 200))

    expect(ids(rows)).toEqual(Array.from({ length: 2 * ROWS_PAGE_SIZE }, (_, i) => i + 1))
  })
})

describe('errorText', () => {
  it('takes the query string off every URL in a message', () => {
    const cause = new Error('Range request for https://db.example/storage/v1/object/sign/b/a.parquet?token=eyJ.x.y failed with error: 400 and http://h/p?x=1&token=t')

    expect(errorText(cause)).toBe('Range request for https://db.example/storage/v1/object/sign/b/a.parquet?[redacted] failed with error: 400 and http://h/p?[redacted]')
  })

  it('keeps a message with no URL as it is', () => {
    expect(errorText('Download failed: 404 Not Found')).toBe('Download failed: 404 Not Found')
  })
})
