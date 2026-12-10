import type { VueWrapper } from '@vue/test-utils'
import type { SummaryTableSource } from '../../app/types/summaryTable'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { mockNuxtImport, mountSuspended } from '@nuxt/test-utils/runtime'
import { log } from 'evlog/client'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import SummaryTable from '../../app/components/summary-table/SummaryTable.vue'
import { usePageEngine } from '../../app/composables/usePageEngine'
import { createNodeDuckDB } from '../nodeDuckDB'

/**
 * The search box of a summary table (#285), mounted over real files in a
 * real DuckDB (`test/nodeDuckDB.ts`). Storage is the only thing faked.
 *
 * `search.csv`: 8 rows of an integer `id` and three text columns, `system`,
 * `gene` and `note`. Thoeris is in row 1 and THOERIS II in row 2; `%` is in
 * rows 3 (`gab%A`) and 7 (`100%`), `_` in rows 4 (`zor_1`) and 8 (`a_b`), and
 * `\` in row 5 (`lmu\x`). Row 6 holds `Ga` then `bija`, which a search for
 * Gabija would find were the columns joined with nothing between them.
 *
 * `systems.parquet`: 250 rows, 50 of them of the system Gabija.
 *
 * `search_clash.csv` and `search_clash_upper.csv`: 2 rows of `id` and `name`
 * (Thoeris, Gabija) and a text column of the file's own named as the engine
 * names its search column, `__gaas_search`, or that name in upper case. Row 1
 * holds `x` in it, row 2 `y`.
 *
 * `search_separator.csv`: 2 rows of `id` and `name`. Row 1's name is `Wad`,
 * U+001F (the search column's separator), then `jet`; row 2's is Kiwa.
 *
 * `row_number_clash.parquet`: 4 rows of `id`, `name` (Thoeris, Gabija,
 * THOERIS II, Zorya) and a column of the file's own named `file_row_number`
 * (10 to 40), which hides the row number DuckDB reads Parquet rows by, so
 * the table has no row column.
 */

const STORAGE = 'http://storage.test/object/sign/analysis_files'
const fixtures = join(dirname(fileURLToPath(import.meta.url)), '../fixtures/summaryTable')

function fixture(name: string) {
  return join(fixtures, name)
}

function signedUrl(path: string) {
  return `${STORAGE}/${path}?token=t`
}

mockNuxtImport('useSupabaseClient', () => () => ({
  storage: {
    from: () => ({
      createSignedUrl: async (path: string) => ({ data: { signedUrl: signedUrl(path) }, error: null }),
      info: async (path: string) => ({ data: { size: readFileSync(fixture(path)).byteLength }, error: null }),
    }),
  },
}))

const realFetch = globalThis.fetch
vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
  if (!url.startsWith(STORAGE))
    return realFetch(input, init)
  const name = new URL(url).pathname.split('/').pop()!
  if (!existsSync(fixture(name)))
    return new Response(null, { status: 404, statusText: 'Not Found' })
  return new Response(readFileSync(fixture(name)))
})

// A virtualised table draws no row in a viewport 0 px high (see
// `SummaryTable.test.ts`).
vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
  if (this.dataset.slot === 'root')
    return 650
  if (this.dataset.slot === 'tr')
    return 65
  return 0
})

const layOut = Element.prototype.getBoundingClientRect
vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
  if (this.tagName.toLowerCase() === 'svg')
    return DOMRect.fromRect({ x: 0, y: 0, width: 200, height: 48 })
  return layOut.call(this)
})

beforeAll(async () => {
  usePageEngine({
    duckdb: await createNodeDuckDB({
      [signedUrl('systems.parquet')]: fixture('systems.parquet'),
      [signedUrl('row_number_clash.parquet')]: fixture('row_number_clash.parquet'),
    }),
  })
}, 30_000)

let wrapper: VueWrapper | undefined

afterEach(() => {
  wrapper?.unmount()
  wrapper = undefined
})

async function mountTable(path: string, source: Partial<SummaryTableSource> = {}) {
  wrapper = await mountSuspended(SummaryTable, {
    props: { source: { bucket: 'analysis_files', path, ...source } },
  })
  return wrapper
}

function bodyRows(w: VueWrapper) {
  return w.findAll('tbody tr')
    .map(tr => tr.findAll('td').map(td => td.text()))
    .filter(cells => cells.length > 1)
}

/** The `id` of every row shown. */
function ids(w: VueWrapper) {
  return bodyRows(w).map(cells => cells[0])
}

function columnTitles(w: VueWrapper) {
  return w.findAll('thead th').map(th => th.find('span').text())
}

async function untilLoaded(w: VueWrapper, rowCount: string) {
  await vi.waitFor(() => {
    expect(w.text()).toContain(rowCount)
    expect(bodyRows(w).length).toBeGreaterThan(0)
  }, { timeout: 15_000 })
}

/** Wait until the row count reads `rowCount` and the rows shown are those of `expected` ids. */
async function untilRows(w: VueWrapper, rowCount: string, expected: string[]) {
  await vi.waitFor(() => {
    expect(w.text()).toContain(rowCount)
    expect(ids(w)).toEqual(expected)
  }, { timeout: 15_000 })
}

function searchBox(w: VueWrapper) {
  return w.find('input[aria-label="Search the rows"]')
}

async function search(w: VueWrapper, text: string) {
  await searchBox(w).setValue(text)
}

function summaryOf(w: VueWrapper, column: string) {
  const index = columnTitles(w).indexOf(column)
  expect(index).toBeGreaterThanOrEqual(0)
  return w.findAll('thead th')[index]!.find('figure')
}

/** The values a column of categories draws in its coloured layer, the rows the filters leave. */
function filteredValues(w: VueWrapper, column: string) {
  return summaryOf(w, column).findAll('[data-layer="filtered"] rect').filter(rect => Number(rect.attributes('width')) > 0).map(rect => rect.attributes('data-value'))
}

function barHeights(w: VueWrapper, column: string, layer: 'total' | 'filtered') {
  return summaryOf(w, column).find('svg').findAll(`[data-layer="${layer}"] rect`).map(rect => Number(rect.attributes('height')))
}

function sum(values: number[]) {
  return values.reduce((a, b) => a + b, 0)
}

describe('searching a summary table', { timeout: 30_000 }, () => {
  it('finds a whole word from part of it, ignoring case', async () => {
    const w = await mountTable('search.csv')
    await untilLoaded(w, '8 rows')

    await search(w, 'thoer')

    await untilRows(w, '2 of 8 rows', ['1', '2'])
  })

  it('matches % and _ as themselves, not as patterns', async () => {
    const w = await mountTable('search.csv')
    await untilLoaded(w, '8 rows')

    await search(w, '%')
    await untilRows(w, '2 of 8 rows', ['3', '7'])

    await search(w, '_')
    await untilRows(w, '2 of 8 rows', ['4', '8'])

    await search(w, '\\')
    await untilRows(w, '1 of 8 rows', ['5'])
  })

  it('finds no match spanning two columns, and searches only text columns', async () => {
    const w = await mountTable('search.csv')
    await untilLoaded(w, '8 rows')

    // Row 6's `Ga` and `bija` would read Gabija joined with nothing between.
    await search(w, 'gabija')
    await untilRows(w, '1 of 8 rows', ['3'])

    // Nor joined by any character a reader can type between them.
    for (const joined of ['ga bija', 'ga\tbija', 'ga,bija', 'ga;bija']) {
      await search(w, joined)
      await vi.waitFor(() => expect(w.text()).toContain('0 of 8 rows'), { timeout: 15_000 })
    }

    // Nor by the separator itself, pasted in: it is taken out of the search.
    await search(w, 'ga\u001Fbija')
    await untilRows(w, '1 of 8 rows', ['3'])

    // `5` is only in row 5's `id`, a column of numbers.
    await search(w, '5')
    await vi.waitFor(() => expect(w.text()).toContain('0 of 8 rows'), { timeout: 15_000 })
  })

  it('narrows every column summary\'s coloured layer and the row count', async () => {
    const w = await mountTable('search.csv')
    await untilLoaded(w, '8 rows')
    await vi.waitFor(() => expect(filteredValues(w, 'system')).toHaveLength(8), { timeout: 15_000 })

    await search(w, 'thoer')

    await untilRows(w, '2 of 8 rows', ['1', '2'])
    await vi.waitFor(() => {
      expect(filteredValues(w, 'system').sort()).toEqual(['THOERIS II', 'Thoeris'])
      expect(filteredValues(w, 'gene').sort()).toEqual(['ThsA', 'ThsB'])
      expect(sum(barHeights(w, 'id', 'filtered')) / sum(barHeights(w, 'id', 'total'))).toBeCloseTo(2 / 8, 2)
    }, { timeout: 15_000 })
  })

  it('filters once typing settles, not on every keystroke', async () => {
    const w = await mountTable('search.csv')
    await untilLoaded(w, '8 rows')
    // Every row count the reader is shown from here on, read every 5 ms.
    // Not through a MutationObserver: happy-dom holds its listener weakly,
    // so a garbage collection can silence it.
    const counts = new Set<string>()
    const count = w.find('p[aria-live="polite"]').element
    const sampling = setInterval(() => counts.add(count.textContent!.trim()), 5)

    // Keystrokes 20 ms apart, each well within the debounce of the last.
    // Every prefix of `thoeris ii` but itself finds both Thoeris rows.
    const typed = 'thoeris ii'
    let longestGap = 0
    let last = performance.now()
    for (let end = 1; end <= typed.length; end++) {
      await search(w, typed.slice(0, end))
      longestGap = Math.max(longestGap, performance.now() - last)
      last = performance.now()
      await new Promise(resolve => setTimeout(resolve, 20))
    }

    await untilRows(w, '1 of 8 rows', ['2'])
    clearInterval(sampling)
    // A gap past the debounce would filter on a prefix rightly: say so.
    expect(counts, `longest gap between keystrokes: ${Math.round(longestGap)} ms`).toEqual(new Set(['8 rows', '1 of 8 rows']))
  })

  it('empties the search box with "Clear filters"', async () => {
    const w = await mountTable('search.csv')
    await untilLoaded(w, '8 rows')
    await search(w, 'thoer')
    await untilRows(w, '2 of 8 rows', ['1', '2'])

    await w.findAll('button').find(button => button.text() === 'Clear filters')!.trigger('click')

    await vi.waitFor(() => {
      expect(w.text()).toContain('8 rows')
      expect(w.text()).not.toContain('of 8 rows')
    }, { timeout: 15_000 })
    expect((searchBox(w).element as HTMLInputElement).value).toBe('')
  })

  it('finds a cell holding the separator by the text a reader sees', async () => {
    const w = await mountTable('search_separator.csv')
    await untilLoaded(w, '2 rows')

    await search(w, 'wadjet')

    await untilRows(w, '1 of 2 rows', ['1'])
  })

  it('drops the search with the table it searched when the source changes', async () => {
    const logged = vi.spyOn(log, 'error')
    // The queries sent, to tell whether any still reads a table once its
    // source has changed. The engine's own drops go through `exec`, not here.
    const sent: string[] = []
    const { coordinator } = usePageEngine()
    const query = coordinator.query.bind(coordinator)
    const spied = vi.spyOn(coordinator, 'query').mockImplementation(((sql: unknown, options?: Parameters<typeof coordinator.query>[1]) => {
      sent.push(String(sql))
      return query(sql as never, options)
    }) as typeof coordinator.query)
    /** The loaded tables the queries sent so far read, forgetting those queries. */
    const tablesRead = () => new Set(sent.splice(0).flatMap(sql => sql.match(/summary_table_\d+/g) ?? []))

    const w = await mountTable('search.csv')
    await untilLoaded(w, '8 rows')
    await search(w, 'thoer')
    await untilRows(w, '2 of 8 rows', ['1', '2'])
    // Settled: Mosaic throttles a client's queries, so a summary can still
    // send one for the search after the rows show it.
    await vi.waitFor(() => expect(filteredValues(w, 'system').sort()).toEqual(['THOERIS II', 'Thoeris']), { timeout: 15_000 })

    // To a table with text columns: it opens unfiltered, the box empty.
    let before = tablesRead()
    await w.setProps({ source: { bucket: 'analysis_files', path: 'systems.parquet' } })
    await vi.waitFor(() => {
      expect(w.text()).toContain('250 rows')
      expect(w.text()).not.toContain('of 250 rows')
      expect(bodyRows(w).length).toBeGreaterThan(0)
    }, { timeout: 15_000 })
    expect((searchBox(w).element as HTMLInputElement).value).toBe('')
    expect([...tablesRead()].filter(table => before.has(table))).toEqual([])

    // Searched again, then to a table with no text column, which has no
    // search column for the old search to read.
    await search(w, 'gab')
    await vi.waitFor(() => expect(w.text()).toContain('50 of 250 rows'), { timeout: 15_000 })
    await vi.waitFor(() => expect(filteredValues(w, 'system')).toEqual(['Gabija']), { timeout: 15_000 })
    before = tablesRead()
    await w.setProps({ source: { bucket: 'analysis_files', path: 'search.csv', layout: { headerRow: 'first', types: ['integer', 'integer', 'integer', 'integer'] } } })
    await vi.waitFor(() => {
      expect(w.text()).toContain('8 rows')
      expect(w.text()).not.toContain('of 8 rows')
      expect(bodyRows(w).length).toBeGreaterThan(0)
    }, { timeout: 15_000 })
    expect(w.text()).not.toContain('could not be loaded')
    await coordinator.query('SELECT 1', { cache: false })
    expect([...tablesRead()].filter(table => before.has(table))).toEqual([])
    spied.mockRestore()
    expect(logged).not.toHaveBeenCalled()
    logged.mockRestore()
  })

  it('searches a Parquet file read in place', async () => {
    const w = await mountTable('systems.parquet')
    await untilLoaded(w, '250 rows')

    await search(w, 'GAB')

    await vi.waitFor(() => {
      expect(w.text()).toContain('50 of 250 rows')
      expect(bodyRows(w).every(cells => cells[1] === 'Gabija')).toBe(true)
    }, { timeout: 15_000 })
    // The search column is the table's own business: no column shows it.
    expect(columnTitles(w)).toEqual(['id', 'system', 'score', 'complete'])
  })

  it('searches the text columns of a file laid out as Galaxy types it', async () => {
    const w = await mountTable('search.csv', { layout: { headerRow: 'first', types: ['integer', 'text', 'text', 'text'] } })
    await untilLoaded(w, '8 rows')
    expect(columnTitles(w)).toEqual(['id', 'system', 'gene', 'note'])

    await search(w, 'thoer')

    await untilRows(w, '2 of 8 rows', ['1', '2'])
  })

  it('shows and searches a column of the file named as the search column', async () => {
    const w = await mountTable('search_clash.csv')
    await untilLoaded(w, '2 rows')
    expect(columnTitles(w)).toEqual(['id', 'name', '__gaas_search'])
    expect(bodyRows(w)[0]).toEqual(['1', 'Thoeris', 'x'])
    await vi.waitFor(() => expect(filteredValues(w, '__gaas_search').sort()).toEqual(['x', 'y']), { timeout: 15_000 })

    await search(w, 'thoer')
    await untilRows(w, '1 of 2 rows', ['1'])

    // The file's own column is searched as any other text column.
    await search(w, 'x')
    await untilRows(w, '1 of 2 rows', ['1'])
  })

  it('shows and searches a column of the file named as the search column in another case', async () => {
    const w = await mountTable('search_clash_upper.csv')
    await untilLoaded(w, '2 rows')
    expect(searchBox(w).exists()).toBe(true)
    expect(columnTitles(w)).toEqual(['id', 'name', '__GAAS_SEARCH'])

    await search(w, 'gabi')
    await untilRows(w, '1 of 2 rows', ['2'])

    await search(w, 'y')
    await untilRows(w, '1 of 2 rows', ['2'])
  })

  it('offers no search box over a table with no text column', async () => {
    const w = await mountTable('search.csv', { layout: { headerRow: 'first', types: ['integer', 'integer', 'integer', 'integer'] } })
    await untilLoaded(w, '8 rows')

    expect(searchBox(w).exists()).toBe(false)
  })
})

/**
 * The tables of a search's hits (`PageEngine.derive`): one column, the
 * table's row column. Read uncached, as Mosaic caches an answer by its SQL.
 */
async function hitTables() {
  const result = await usePageEngine().coordinator.query(`
    SELECT table_name AS name FROM information_schema.columns
    WHERE table_name LIKE 'derived_table_%'
    GROUP BY table_name
    HAVING count(*) = 1 AND bool_and(column_name LIKE '__gaas_row%')`, { cache: false })
  return result.toArray().map(row => String(row.name)).sort()
}

/** Record the SQL of every query the coordinator is sent, until `stop()`. */
function recordQueries() {
  const sent: string[] = []
  const { coordinator } = usePageEngine()
  const query = coordinator.query.bind(coordinator)
  const spied = vi.spyOn(coordinator, 'query').mockImplementation(((sql: unknown, options?: Parameters<typeof coordinator.query>[1]) => {
    sent.push(String(sql))
    return query(sql as never, options)
  }) as typeof coordinator.query)
  return { sent, stop: () => spied.mockRestore() }
}

describe('a search reads its hits once (#303)', { timeout: 30_000 }, () => {
  it('filters the rows and every column summary by the hits, not by the search column', async () => {
    const w = await mountTable('search.csv')
    await untilLoaded(w, '8 rows')
    await vi.waitFor(() => expect(filteredValues(w, 'system')).toHaveLength(8), { timeout: 15_000 })
    const queries = recordQueries()

    await search(w, 'thoer')

    await untilRows(w, '2 of 8 rows', ['1', '2'])
    await vi.waitFor(() => expect(filteredValues(w, 'system').sort()).toEqual(['THOERIS II', 'Thoeris']), { timeout: 15_000 })
    queries.stop()
    const [hits] = await hitTables()
    expect(hits).toBeDefined()
    // Every query the search sent reads its hits, and none scans the text.
    const filtered = queries.sent.filter(sql => /\bWHERE\b/i.test(sql))
    expect(filtered.length).toBeGreaterThan(0)
    expect(filtered.filter(sql => !sql.includes(hits!))).toEqual([])
    expect(queries.sent.filter(sql => sql.includes('contains('))).toEqual([])
  })

  it('drops a search\'s hits when "Clear filters" empties the box', async () => {
    const w = await mountTable('search.csv')
    await untilLoaded(w, '8 rows')
    await search(w, 'thoer')
    await untilRows(w, '2 of 8 rows', ['1', '2'])
    expect(await hitTables()).toHaveLength(1)

    await w.findAll('button').find(button => button.text() === 'Clear filters')!.trigger('click')

    await untilRows(w, '8 rows', ['1', '2', '3', '4', '5', '6', '7', '8'])
    await vi.waitFor(async () => expect(await hitTables()).toEqual([]), { timeout: 15_000 })
  })

  it('drops a search\'s hits with the table when the table loads again', async () => {
    const w = await mountTable('search.csv')
    await untilLoaded(w, '8 rows')
    await search(w, 'thoer')
    await untilRows(w, '2 of 8 rows', ['1', '2'])
    expect(await hitTables()).toHaveLength(1)

    // A new source loads the table again, under a new name.
    await w.setProps({ source: { bucket: 'analysis_files', path: 'systems.parquet' } })

    await vi.waitFor(() => {
      expect(w.text()).toContain('250 rows')
      expect(w.text()).not.toContain('of 250 rows')
    }, { timeout: 15_000 })
    await vi.waitFor(async () => expect(await hitTables()).toEqual([]), { timeout: 15_000 })
  })

  it('drops a search\'s hits when its text is replaced or cleared, and when the table is dropped', async () => {
    const w = await mountTable('search.csv')
    await untilLoaded(w, '8 rows')
    expect(await hitTables()).toEqual([])

    await search(w, 'thoer')
    await untilRows(w, '2 of 8 rows', ['1', '2'])
    const first = await hitTables()
    expect(first).toHaveLength(1)

    await search(w, 'zor')
    await untilRows(w, '1 of 8 rows', ['4'])
    await vi.waitFor(async () => {
      const second = await hitTables()
      expect(second).toHaveLength(1)
      expect(second).not.toEqual(first)
    }, { timeout: 15_000 })

    await search(w, '')
    await untilRows(w, '8 rows', ['1', '2', '3', '4', '5', '6', '7', '8'])
    await vi.waitFor(async () => expect(await hitTables()).toEqual([]), { timeout: 15_000 })

    await search(w, 'kiwa')
    await untilRows(w, '1 of 8 rows', ['7'])
    expect(await hitTables()).toHaveLength(1)
    w.unmount()
    wrapper = undefined
    await vi.waitFor(async () => expect(await hitTables()).toEqual([]), { timeout: 15_000 })
  })

  it('shows a text\'s own rows each time it comes back, never another text\'s', async () => {
    const w = await mountTable('search.csv')
    await untilLoaded(w, '8 rows')

    await search(w, 'thoer')
    await untilRows(w, '2 of 8 rows', ['1', '2'])
    await search(w, 'zor')
    await untilRows(w, '1 of 8 rows', ['4'])
    await search(w, 'thoer')
    await untilRows(w, '2 of 8 rows', ['1', '2'])
    await search(w, 'nothing matches this')
    await vi.waitFor(() => expect(w.text()).toContain('0 of 8 rows'), { timeout: 15_000 })
    await search(w, 'zor')
    await untilRows(w, '1 of 8 rows', ['4'])
  })

  it('never shows a text replaced while its hits are still read, nor keeps its hits', async () => {
    const logged = vi.spyOn(log, 'error')
    const { coordinator } = usePageEngine()
    const exec = coordinator.exec.bind(coordinator)
    // Hold the reading of the first text's hits until the second is typed.
    let release!: () => void
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    let holding = false
    const spied = vi.spyOn(coordinator, 'exec').mockImplementation(((query: Parameters<typeof coordinator.exec>[0], options?: Parameters<typeof coordinator.exec>[1]) => {
      if (String(query).includes('thoer')) {
        holding = true
        return held.then(() => exec(query, options))
      }
      return exec(query, options)
    }) as typeof coordinator.exec)
    const w = await mountTable('search.csv')
    await untilLoaded(w, '8 rows')
    const counts = new Set<string>()
    const count = w.find('p[aria-live="polite"]').element
    const sampling = setInterval(() => counts.add(count.textContent!.trim()), 5)

    await search(w, 'thoer')
    await vi.waitFor(() => expect(holding).toBe(true), { timeout: 15_000 })
    await search(w, 'zor')
    // Past the debounce: the second text is published once the first's
    // hits are read, which the engine does in turn.
    await new Promise(resolve => setTimeout(resolve, 400))
    release()

    await untilRows(w, '1 of 8 rows', ['4'])
    await vi.waitFor(async () => expect(await hitTables()).toHaveLength(1), { timeout: 15_000 })
    clearInterval(sampling)
    spied.mockRestore()
    expect(counts).toEqual(new Set(['8 rows', '1 of 8 rows']))
    expect(logged).not.toHaveBeenCalled()
    logged.mockRestore()
  })

  it('keeps the search it filters by when another text\'s hits cannot be read, and an emptied box clears it', async () => {
    const logged = vi.spyOn(log, 'error').mockImplementation(() => undefined as never)
    const { coordinator } = usePageEngine()
    const exec = coordinator.exec.bind(coordinator)
    const spied = vi.spyOn(coordinator, 'exec').mockImplementation(((query: Parameters<typeof coordinator.exec>[0], options?: Parameters<typeof coordinator.exec>[1]) =>
      String(query).includes('zor') ? Promise.reject(new Error('out of memory')) : exec(query, options)) as typeof coordinator.exec)
    const w = await mountTable('search.csv')
    await untilLoaded(w, '8 rows')
    await search(w, 'thoer')
    await untilRows(w, '2 of 8 rows', ['1', '2'])

    await search(w, 'zor')
    await vi.waitFor(() => expect(logged).toHaveBeenCalledWith(expect.objectContaining({ action: 'summary_table:search_failed', error: 'out of memory' })), { timeout: 15_000 })
    expect(ids(w)).toEqual(['1', '2'])

    await search(w, '')
    await untilRows(w, '8 rows', ['1', '2', '3', '4', '5', '6', '7', '8'])
    await vi.waitFor(async () => expect(await hitTables()).toEqual([]), { timeout: 15_000 })
    spied.mockRestore()
    logged.mockRestore()
  })

  it('searches the search column itself over a Parquet file that has no row column', async () => {
    const w = await mountTable('row_number_clash.parquet')
    await untilLoaded(w, '4 rows')
    expect(columnTitles(w)).toEqual(['id', 'name', 'file_row_number'])

    await search(w, 'thoer')

    await untilRows(w, '2 of 4 rows', ['1', '3'])
    expect(await hitTables()).toEqual([])
    await search(w, '')
    await untilRows(w, '4 rows', ['1', '2', '3', '4'])
  })

  it('searches a Parquet file read in place by its hits', async () => {
    const w = await mountTable('systems.parquet')
    await untilLoaded(w, '250 rows')
    await vi.waitFor(() => expect(filteredValues(w, 'system').length).toBeGreaterThan(1), { timeout: 15_000 })
    const queries = recordQueries()

    await search(w, 'gab')

    await vi.waitFor(() => {
      expect(w.text()).toContain('50 of 250 rows')
      expect(filteredValues(w, 'system')).toEqual(['Gabija'])
    }, { timeout: 15_000 })
    queries.stop()
    const [hits] = await hitTables()
    expect(hits).toBeDefined()
    const filtered = queries.sent.filter(sql => /\bWHERE\b/i.test(sql))
    expect(filtered.length).toBeGreaterThan(0)
    expect(filtered.filter(sql => !sql.includes(hits!))).toEqual([])
    expect(queries.sent.filter(sql => sql.includes('contains('))).toEqual([])

    await search(w, 'nothing matches this')
    await vi.waitFor(() => expect(w.text()).toContain('0 of 250 rows'), { timeout: 15_000 })
    await search(w, '')
    await vi.waitFor(() => {
      expect(w.text()).toContain('250 rows')
      expect(w.text()).not.toContain('of 250 rows')
    }, { timeout: 15_000 })
    await vi.waitFor(async () => expect(await hitTables()).toEqual([]), { timeout: 15_000 })
  })
})
