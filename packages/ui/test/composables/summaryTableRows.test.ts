import type { SummaryTableRows } from '../../app/composables/summaryTable/summaryTableRows'
import { clauseInterval, Selection } from '@uwdata/mosaic-core'
import { sql } from '@uwdata/mosaic-sql'
import { log } from 'evlog/client'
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

describe('a failed query', () => {
  it('reports and logs its error without the query string of a URL in it', async () => {
    const logged = vi.spyOn(log, 'error').mockImplementation(() => {})
    const selection = Selection.crossfilter()
    const rows = await connect(selection)

    // A failed range read names the signed URL it read.
    selection.update({
      source: {},
      value: 1,
      predicate: sql`error('Range request for https://db.example/object/sign/a.parquet?token=secret-jwt failed')`,
    } as never)

    await vi.waitFor(() => expect(rows.error.value).toBeDefined())
    expect(rows.error.value!.message).toContain('https://db.example/object/sign/a.parquet?[redacted]')
    expect(rows.error.value!.message).not.toContain('secret-jwt')
    expect(logged).toHaveBeenCalled()
    // Mosaic's own error line included.
    for (const [entry] of logged.mock.calls)
      expect(JSON.stringify(entry)).not.toContain('secret-jwt')
    expect(JSON.stringify(logged.mock.calls[0]![0])).toContain('[redacted]')
  })

  it('keeps the table\'s failed count once the rows arrive', async () => {
    vi.spyOn(log, 'error').mockImplementation(() => {})
    const { coordinator } = usePageEngine()
    const query = coordinator.query.bind(coordinator)
    // The table's whole count, read once: its first query fails, and the
    // filtered count, the same SQL, is left to succeed.
    let refused = false
    const spied = vi.spyOn(coordinator, 'query').mockImplementation(((sent: unknown, options?: Parameters<typeof coordinator.query>[1]) => {
      if (!refused && String(sent) === `SELECT count(*) AS "count" FROM "${TABLE}"`) {
        refused = true
        return Promise.reject(new Error('count refused')) as never
      }
      return query(sent as never, options)
    }) as typeof coordinator.query)

    connected = connectSummaryTableRows({ coordinator, table: TABLE, selection: Selection.crossfilter() })
    const rows = connected
    await vi.waitFor(() => {
      expect(rows.rows.value).toHaveLength(ROWS_PAGE_SIZE)
      expect(rows.total.value).toBe(1000)
    })
    spied.mockRestore()

    expect(refused).toBe(true)
    expect(rows.rowsInTable.value).toBeUndefined()
    expect(rows.error.value?.message).toBe('count refused')
  })

  it('reports a failed filtered count while the rows arrive', async () => {
    vi.spyOn(log, 'error').mockImplementation(() => {})
    const { coordinator } = usePageEngine()
    const query = coordinator.query.bind(coordinator)
    const selection = Selection.crossfilter()
    const rows = await connect(selection)
    const spied = vi.spyOn(coordinator, 'query').mockImplementation(((sent: unknown, options?: Parameters<typeof coordinator.query>[1]) => {
      if (/^SELECT count\(\*\) AS "count" FROM "numbers" WHERE/.test(String(sent)))
        return Promise.reject(new Error('filtered count refused')) as never
      return query(sent as never, options)
    }) as typeof coordinator.query)

    selection.update(clauseInterval('id', [501, 1000], { source: {} }))

    await vi.waitFor(() => expect(ids(rows)[0]).toBe(501))
    await vi.waitFor(() => expect(rows.error.value?.message).toMatch(/^filtered count refused/))
    spied.mockRestore()
  })

  it('logs nothing when the table goes while its whole count is still read', async () => {
    const logged = vi.spyOn(log, 'error').mockImplementation(() => {})
    // Earlier tests' calls are still on the spy.
    logged.mockClear()
    const { coordinator } = usePageEngine()
    await coordinator.exec('CREATE TABLE going AS SELECT range AS id FROM range(10)')
    const query = coordinator.query.bind(coordinator)
    let release!: () => void
    const held = new Promise<void>(resolve => (release = resolve))
    const spied = vi.spyOn(coordinator, 'query').mockImplementation(((sent: unknown, options?: Parameters<typeof coordinator.query>[1]) => {
      if (String(sent) === 'SELECT count(*) AS "count" FROM "going"')
        return held.then(() => query(sent as never, options)) as never
      return query(sent as never, options)
    }) as typeof coordinator.query)

    const rows = connectSummaryTableRows({ coordinator, table: 'going', selection: Selection.crossfilter() })
    await vi.waitFor(() => expect(rows.columns.value).toHaveLength(1))
    rows.destroy()
    await coordinator.exec('DROP TABLE going')
    release()
    await held
    await query('SELECT 1', { cache: false })
    spied.mockRestore()

    expect(rows.rowsInTable.value).toBeUndefined()
    expect(logged.mock.calls.map(([event]) => (event as { action?: string }).action)).not.toContain('summary_table:query_failed')
    logged.mockRestore()
  })

  it('reads the rows without the search column, which no column lists', async () => {
    const { coordinator } = usePageEngine()
    await coordinator.exec(`CREATE TABLE searched AS SELECT range + 1 AS id, 'row ' || range AS name, lower('row ' || range) AS search FROM range(3)`)
    connected = connectSummaryTableRows({ coordinator, table: 'searched', searchColumn: 'search', selection: Selection.crossfilter() })
    const rows = connected
    await vi.waitFor(() => expect(rows.rows.value).toHaveLength(3))

    expect(rows.columns.value.map(column => column.name)).toEqual(['id', 'name'])
    expect(rows.searchable.value).toBe(true)
    // Each row is fetched with its shown cells only, not its text a second time.
    expect(rows.rows.value.map(row => Object.keys(row))).toEqual([['id', 'name'], ['id', 'name'], ['id', 'name']])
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
