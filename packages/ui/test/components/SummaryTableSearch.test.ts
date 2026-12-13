import type { VueWrapper } from '@vue/test-utils'
import type { SummaryTableSource } from '../../app/types/summaryTable'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { mockNuxtImport, mountSuspended } from '@nuxt/test-utils/runtime'
import { clausePoint, Selection } from '@uwdata/mosaic-core'
import { log } from 'evlog/client'
import { afterEach, beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest'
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
 * `search_clash.csv`, which its tests write: 2 rows of `id` and `name`
 * (Thoeris, Gabija) and a text column of the file's own named as the engine
 * names the table's search column, or that name in upper case. Row 1 holds
 * `x` in it, row 2 `y`.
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

/** The files a test writes itself, by name: Storage serves them before any fixture. */
const written = new Map<string, string>()

function fileBytes(name: string) {
  const text = written.get(name)
  return text === undefined ? readFileSync(fixture(name)) : new TextEncoder().encode(text)
}

mockNuxtImport('useSupabaseClient', () => () => ({
  storage: {
    from: () => ({
      createSignedUrl: async (path: string) => ({ data: { signedUrl: signedUrl(path) }, error: null }),
      info: async (path: string) => ({ data: { size: fileBytes(path).byteLength }, error: null }),
    }),
  },
}))

const realFetch = globalThis.fetch
vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
  if (!url.startsWith(STORAGE))
    return realFetch(input, init)
  const name = new URL(url).pathname.split('/').pop()!
  if (!written.has(name) && !existsSync(fixture(name)))
    return new Response(null, { status: 404, statusText: 'Not Found' })
  return new Response(fileBytes(name))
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
  written.clear()
})

/**
 * The name of the table the summary table mounted next loads, which the
 * engine names its search and row columns after: the engine's next name.
 */
function nextTableName() {
  return `summary_table_${Number(usePageEngine().newTableName().match(/\d+$/)![0]) + 1}`
}

async function mountTable(path: string, source: Partial<SummaryTableSource> = {}, selection?: Selection) {
  wrapper = await mountSuspended(SummaryTable, {
    props: { source: { bucket: 'analysis_files', path, ...source }, selection },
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
    // Read once more: when the last count lands with both timers overdue,
    // the wait's can run first and end the test before the sampler's.
    counts.add(count.textContent!.trim())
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

  it('shows and searches a column of the file named as the table\'s search column', async () => {
    const table = nextTableName()
    const searchColumn = `__gaas_search_${table}`
    written.set('search_clash.csv', `id,name,${searchColumn}\n1,Thoeris,x\n2,Gabija,y\n`)
    const w = await mountTable('search_clash.csv')
    await untilLoaded(w, '2 rows')
    expect(w.emitted('tableName')?.at(-1)).toEqual([table])
    expect(columnTitles(w)).toEqual(['id', 'name', searchColumn])
    expect(bodyRows(w)[0]).toEqual(['1', 'Thoeris', 'x'])
    await vi.waitFor(() => expect(filteredValues(w, searchColumn).sort()).toEqual(['x', 'y']), { timeout: 15_000 })

    await search(w, 'thoer')
    await untilRows(w, '1 of 2 rows', ['1'])

    // The file's own column is searched as any other text column.
    await search(w, 'x')
    await untilRows(w, '1 of 2 rows', ['1'])
  })

  it('shows and searches a column of the file named as the table\'s search column in another case', async () => {
    const table = nextTableName()
    const searchColumn = `__gaas_search_${table}`.toUpperCase()
    written.set('search_clash.csv', `id,name,${searchColumn}\n1,Thoeris,x\n2,Gabija,y\n`)
    const w = await mountTable('search_clash.csv')
    await untilLoaded(w, '2 rows')
    expect(w.emitted('tableName')?.at(-1)).toEqual([table])
    expect(searchBox(w).exists()).toBe(true)
    expect(columnTitles(w)).toEqual(['id', 'name', searchColumn])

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

/**
 * Wait until every column summary has drawn, then until DuckDB has answered
 * every query sent before: a summary's first query, which is no search's,
 * is not recorded after it (R8).
 */
async function untilEverySummaryDrawn(w: VueWrapper) {
  await vi.waitFor(() => {
    for (const column of columnTitles(w))
      expect(summaryOf(w, column).findAll('[data-layer="total"] rect').length, column).toBeGreaterThan(0)
  }, { timeout: 15_000 })
  await usePageEngine().coordinator.query('SELECT 1', { cache: false })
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

/** Why a read of hits fails in `spyHitsReads`: it names a signed URL, token included. */
const READ_FAILURE = `IO Error: Could not read ${signedUrl('search.csv').replace('token=t', 'token=secret')}`
/** `READ_FAILURE` as the reader is shown it and the log has it. */
const READ_FAILURE_SHOWN = `IO Error: Could not read ${STORAGE}/search.csv?[redacted]`

/**
 * Spy on the reads of hits (`coordinator.exec`) until the test ends: a read
 * of a text in `fail` is rejected with `READ_FAILURE`, the first read only of
 * a text in `failOnce`, and one of a text in `hold` waits in `held` until
 * released, then fails if its text is in `fail` too. `release` answers once
 * the read is done. A read is told by its search (`searchPredicate`), not by
 * the text alone: a pre-aggregate's SQL can hold a cell such as `gab%A`.
 */
function spyHitsReads({ fail = [], failOnce = [], hold = [] }: { fail?: string[], failOnce?: string[], hold?: string[] }) {
  const { coordinator } = usePageEngine()
  const exec = coordinator.exec.bind(coordinator)
  const held: { release: () => Promise<void> }[] = []
  const failedOnce = new Set<string>()
  const spied = vi.spyOn(coordinator, 'exec').mockImplementation(((query: Parameters<typeof coordinator.exec>[0], options?: Parameters<typeof coordinator.exec>[1]) => {
    const sql = String(query)
    const reads = (text: string) => sql.includes(`lower('${text}')`)
    const failing = fail.some(reads)
    const once = failOnce.find(text => reads(text) && !failedOnce.has(text))
    if (once !== undefined) {
      failedOnce.add(once)
      return Promise.reject(new Error(READ_FAILURE))
    }
    if (hold.some(reads)) {
      let release!: () => void
      const done = new Promise<void>((resolve) => {
        release = resolve
      }).then(() => failing ? Promise.reject(new Error(READ_FAILURE)) : exec(query, options))
      held.push({ release: () => {
        release()
        return done.then(() => undefined, () => undefined)
      } })
      return done
    }
    if (failing)
      return Promise.reject(new Error(READ_FAILURE))
    return exec(query, options)
  }) as typeof coordinator.exec)
  // Restored even when the test fails: a spy left on would wrap itself next.
  onTestFinished(() => spied.mockRestore())
  return { held }
}

/** Silence and record `log.error` until the test ends. */
function spyErrorLog() {
  const logged = vi.spyOn(log, 'error').mockImplementation(() => undefined as never)
  onTestFinished(() => logged.mockRestore())
  return logged
}

/** What the table says of a search that did not filter, if it says anything. */
function searchFailure(w: VueWrapper) {
  const said = w.find('p[role="alert"]')
  return said.exists() ? said.text() : undefined
}

async function clearFilters(w: VueWrapper) {
  await w.findAll('button').find(button => button.text() === 'Clear filters')!.trigger('click')
}

const ALL_ROWS = ['1', '2', '3', '4', '5', '6', '7', '8']

describe('a search reads its hits once (#303)', { timeout: 30_000 }, () => {
  it('filters the rows and every column summary by the hits, not by the search column', async () => {
    const w = await mountTable('search.csv')
    await untilLoaded(w, '8 rows')
    await vi.waitFor(() => expect(filteredValues(w, 'system')).toHaveLength(8), { timeout: 15_000 })
    await untilEverySummaryDrawn(w)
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

  it('tells the reader a text did not filter and why, never with a signed URL\'s token, and which search still does', async () => {
    const logged = spyErrorLog()
    spyHitsReads({ fail: ['zor'] })
    const w = await mountTable('search.csv')
    await untilLoaded(w, '8 rows')

    // No search filters yet.
    await search(w, 'zor')
    await vi.waitFor(() => expect(searchFailure(w)).toBe(`Not filtered: searching for “zor” failed (${READ_FAILURE_SHOWN}).`), { timeout: 15_000 })
    expect(ids(w)).toEqual(ALL_ROWS)
    expect(w.text()).not.toContain('of 8 rows')
    // The box points at what it says.
    expect(searchBox(w).attributes('aria-describedby')).toBe(w.find('p[role="alert"]').attributes('id'))

    // A later search that filters takes it away.
    await search(w, 'thoer')
    await untilRows(w, '2 of 8 rows', ['1', '2'])
    expect(searchFailure(w)).toBeUndefined()
    expect(searchBox(w).attributes('aria-describedby')).toBeUndefined()

    await search(w, 'zor')
    await vi.waitFor(() => expect(searchFailure(w)).toBe(`Not filtered: searching for “zor” failed (${READ_FAILURE_SHOWN}). Still filtered by “thoer”.`), { timeout: 15_000 })
    expect(ids(w)).toEqual(['1', '2'])

    // The box back on the search that filters: nothing is left to say.
    await search(w, 'thoer')
    await vi.waitFor(() => expect(searchFailure(w)).toBeUndefined(), { timeout: 15_000 })
    expect(ids(w)).toEqual(['1', '2'])

    expect(logged).toHaveBeenCalledWith(expect.objectContaining({ action: 'summary_table:search_failed', error: READ_FAILURE_SHOWN }))
    expect([w.html(), JSON.stringify(logged.mock.calls)].join('\n')).not.toContain('secret')
  })

  it('stops saying a text did not filter once the box is emptied, the filters are cleared or the table loads again', async () => {
    spyErrorLog()
    spyHitsReads({ fail: ['zor'] })
    const selection = Selection.crossfilter()
    const w = await mountTable('search.csv', {}, selection)
    await untilLoaded(w, '8 rows')
    const failed = () => vi.waitFor(() => expect(searchFailure(w)).toMatch(/^Not filtered: searching for “zor” failed/), { timeout: 15_000 })

    await search(w, 'thoer')
    await untilRows(w, '2 of 8 rows', ['1', '2'])
    await search(w, 'zor')
    await failed()
    await search(w, '')
    await untilRows(w, '8 rows', ALL_ROWS)
    expect(searchFailure(w)).toBeUndefined()

    // "Clear filters", which the search that still filters offers.
    await search(w, 'thoer')
    await untilRows(w, '2 of 8 rows', ['1', '2'])
    await search(w, 'zor')
    await failed()
    await clearFilters(w)
    await untilRows(w, '8 rows', ALL_ROWS)
    expect(searchFailure(w)).toBeUndefined()
    expect((searchBox(w).element as HTMLInputElement).value).toBe('')

    // The page clearing the filters it shares, when no search filters.
    await search(w, 'zor')
    await failed()
    selection.reset()
    await vi.waitFor(() => expect(searchFailure(w)).toBeUndefined(), { timeout: 15_000 })
    expect((searchBox(w).element as HTMLInputElement).value).toBe('')

    await search(w, 'zor')
    await failed()
    await w.setProps({ source: { bucket: 'analysis_files', path: 'systems.parquet' } })
    await untilLoaded(w, '250 rows')
    expect(searchFailure(w)).toBeUndefined()
    // Drawn before the table is dropped, so that no summary queries it after
    // (#306).
    await vi.waitFor(() => expect(filteredValues(w, 'system').length).toBeGreaterThan(1), { timeout: 15_000 })
  })

  it('cancels a search not filtering yet when the filters are cleared, while typing settles or its hits are read, and only then', async () => {
    const reads = spyHitsReads({ hold: ['thoer', 'gab'] })
    const selection = Selection.crossfilter()
    const w = await mountTable('search.csv', {}, selection)
    await untilLoaded(w, '8 rows')
    const boxText = () => (searchBox(w).element as HTMLInputElement).value
    const counts = new Set<string>()
    const count = w.find('p[aria-live="polite"]').element
    const sampling = setInterval(() => counts.add(count.textContent!.trim()), 5)
    // Another filter, which "Clear filters" is offered for: row 1 is Thoeris.
    const sibling = {}
    selection.update(clausePoint('system', 'Thoeris', { source: sibling }))
    await untilRows(w, '1 of 8 rows', ['1'])

    // "Clear filters" while the first text's hits are read.
    await search(w, 'thoer')
    await vi.waitFor(() => expect(reads.held).toHaveLength(1), { timeout: 15_000 })
    await clearFilters(w)
    await reads.held[0]!.release()
    await new Promise(resolve => setTimeout(resolve, 300))
    expect(boxText()).toBe('')
    expect(selection.clauses).toEqual([])
    await untilRows(w, '8 rows', ALL_ROWS)
    await vi.waitFor(async () => expect(await hitTables()).toEqual([]), { timeout: 15_000 })

    // The page clearing every filter while typing settles, before any read.
    await search(w, 'zor')
    selection.reset()
    await new Promise(resolve => setTimeout(resolve, 400))
    expect(boxText()).toBe('')
    expect(selection.clauses).toEqual([])
    clearInterval(sampling)
    // Neither search ever filtered the rows.
    expect(counts).toEqual(new Set(['8 rows', '1 of 8 rows']))
    expect(ids(w)).toEqual(ALL_ROWS)
    expect(await hitTables()).toEqual([])

    // Taking out another filter alone leaves the search on its way.
    selection.update(clausePoint('system', 'Thoeris', { source: sibling }))
    await untilRows(w, '1 of 8 rows', ['1'])
    await search(w, 'thoer')
    await vi.waitFor(() => expect(reads.held).toHaveLength(2), { timeout: 15_000 })
    selection.reset(selection.clauses.filter(clause => clause.source === sibling))
    await reads.held[1]!.release()
    await untilRows(w, '2 of 8 rows', ['1', '2'])
    expect(boxText()).toBe('thoer')

    // Clearing the filters while a later text's hits are read, one search
    // filtering already.
    await search(w, 'gab')
    await vi.waitFor(() => expect(reads.held).toHaveLength(3), { timeout: 15_000 })
    selection.reset()
    await reads.held[2]!.release()
    await new Promise(resolve => setTimeout(resolve, 300))
    expect(boxText()).toBe('')
    expect(selection.clauses).toEqual([])
    await untilRows(w, '8 rows', ALL_ROWS)
    await vi.waitFor(async () => expect(await hitTables()).toEqual([]), { timeout: 15_000 })

    // The page's filter state outlives the table, which stops listening.
    w.unmount()
    wrapper = undefined
    expect(selection._relay.size).toBe(0)
  })

  it('reads a text\'s hits again when the box asks for it again after they could not be read (R4)', async () => {
    spyErrorLog()
    spyHitsReads({ failOnce: ['zor'] })
    const w = await mountTable('search.csv')
    await untilLoaded(w, '8 rows')
    await search(w, 'thoer')
    await untilRows(w, '2 of 8 rows', ['1', '2'])
    await search(w, 'zor')
    await vi.waitFor(() => expect(searchFailure(w)).toContain('searching for “zor” failed'), { timeout: 15_000 })

    // Retyped within the debounce: the box asks for the same text again.
    await search(w, 'zo')
    await search(w, 'zor')

    await untilRows(w, '1 of 8 rows', ['4'])
    expect(searchFailure(w)).toBeUndefined()
  })

  it('leaves the next text to filter, and an emptied box to clear it, when a replaced text\'s hits fail (R5)', async () => {
    spyErrorLog()
    const reads = spyHitsReads({ fail: ['zor'], hold: ['zor'] })
    const w = await mountTable('search.csv')
    await untilLoaded(w, '8 rows')
    await search(w, 'zor')
    await vi.waitFor(() => expect(reads.held).toHaveLength(1), { timeout: 15_000 })
    await search(w, 'kiwa')
    // Past the debounce: Kiwa's hits are read once Zorya's have failed.
    await new Promise(resolve => setTimeout(resolve, 400))
    await reads.held[0]!.release()
    await untilRows(w, '1 of 8 rows', ['7'])
    // The failed text was replaced before it failed: nothing to tell.
    expect(searchFailure(w)).toBeUndefined()

    await search(w, '')
    await untilRows(w, '8 rows', ALL_ROWS)
    await vi.waitFor(async () => expect(await hitTables()).toEqual([]), { timeout: 15_000 })
  })

  it('fails another table on the same filter state rather than filter it by the hits\' row numbers', async () => {
    const logged = vi.spyOn(log, 'error').mockImplementation(() => {})
    onTestFinished(() => logged.mockRestore())
    const selection = Selection.crossfilter()
    const w = await mountTable('search.csv', {}, selection)
    const other = await mountSuspended(SummaryTable, {
      props: { source: { bucket: 'analysis_files', path: 'flags.csv' }, selection },
    })
    onTestFinished(() => other.unmount())
    await untilLoaded(w, '8 rows')
    await untilLoaded(other, '3 rows')

    // Rows 1 and 2 of `search.csv`: the rows numbered 0 and 1, which
    // `flags.csv` has too.
    await search(w, 'thoer')

    await untilRows(w, '2 of 8 rows', ['1', '2'])
    // The table is loaded: it says its rows could not be filtered, and offers
    // to clear the filters, not to load it again.
    await vi.waitFor(() => expect(other.text()).toContain('The rows could not be filtered'), { timeout: 15_000 })
    expect(other.text()).toMatch(/__gaas_row_summary_table_\d+/)
    expect(other.text()).not.toContain('of 3 rows')
    expect(other.text()).not.toContain('could not be loaded')
    expect(other.findAll('button').map(button => button.text())).toEqual(['Clear filters'])

    // From the click until its rows are read again, the table never says
    // it could not be loaded, nor offers to load it again.
    const said = new Set<string>()
    const sampling = setInterval(() => said.add(other.find('[data-slot="title"]').exists() ? other.find('[data-slot="title"]').text() : ''), 1)
    onTestFinished(() => clearInterval(sampling))
    await clearFilters(other)
    said.add(other.find('[data-slot="title"]').exists() ? other.find('[data-slot="title"]').text() : '')
    await untilRows(other, '3 rows', ['1', '2', '3'])
    clearInterval(sampling)
    expect([...said].filter(title => title !== '' && title !== 'The rows could not be filtered')).toEqual([])
    await untilRows(w, '8 rows', ALL_ROWS)
    expect((searchBox(w).element as HTMLInputElement).value).toBe('')
    expect(other.text()).not.toContain('could not be')
  })

  it('fails another Parquet table on the same filter state too, rather than filter it by the hits\' row numbers', async () => {
    const logged = vi.spyOn(log, 'error').mockImplementation(() => {})
    onTestFinished(() => logged.mockRestore())
    const selection = Selection.crossfilter()
    const w = await mountTable('systems.parquet', {}, selection)
    const other = await mountSuspended(SummaryTable, {
      props: { source: { bucket: 'analysis_files', path: 'systems.parquet' }, selection },
    })
    onTestFinished(() => other.unmount())
    await untilLoaded(w, '250 rows')
    await untilLoaded(other, '250 rows')

    await search(w, 'gab')

    await vi.waitFor(() => expect(w.text()).toContain('50 of 250 rows'), { timeout: 15_000 })
    await vi.waitFor(() => expect(other.text()).toMatch(/__gaas_row_summary_table_\d+/), { timeout: 15_000 })
    expect(other.text()).not.toContain('of 250 rows')
  })

  it('fails another table on the same filter state when the table searched has no row column, rather than search it for the same text', async () => {
    const logged = vi.spyOn(log, 'error').mockImplementation(() => {})
    onTestFinished(() => logged.mockRestore())
    const selection = Selection.crossfilter()
    const w = await mountTable('row_number_clash.parquet', {}, selection)
    const other = await mountSuspended(SummaryTable, {
      props: { source: { bucket: 'analysis_files', path: 'search.csv' }, selection },
    })
    onTestFinished(() => other.unmount())
    await untilLoaded(w, '4 rows')
    await untilLoaded(other, '8 rows')

    // `search.csv` holds the text too, in its rows 1 and 2.
    await search(w, 'thoer')

    await untilRows(w, '2 of 4 rows', ['1', '3'])
    await vi.waitFor(() => expect(other.text()).toMatch(/__gaas_search_summary_table_\d+/), { timeout: 15_000 })
    expect(other.text()).not.toContain('of 8 rows')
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
    await untilEverySummaryDrawn(w)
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

/** The buttons a table that shows no row offers its reader. */
function buttonsOf(w: VueWrapper) {
  return w.findAll('button').map(button => button.text())
}

describe('a loaded table whose rows cannot be read', { timeout: 30_000 }, () => {
  it('says it could not be loaded, and offers to load it again, when no filter narrows its rows', async () => {
    const logged = vi.spyOn(log, 'error').mockImplementation(() => {})
    onTestFinished(() => logged.mockRestore())
    const w = await mountTable('search.csv')
    await untilLoaded(w, '8 rows')
    const table = String(w.emitted('tableName')!.at(-1)![0])

    // The table is gone from under its rows: the next page of them, a sort
    // here, cannot be read.
    await usePageEngine().coordinator.exec(`DROP TABLE ${table}`)
    await w.findAll('thead th')[0]!.find('button[data-sort]').trigger('click')

    await vi.waitFor(() => expect(w.text()).toContain('The table could not be loaded'), { timeout: 15_000 })
    expect(buttonsOf(w)).toEqual(['Retry'])

    await w.find('button').trigger('click')
    await untilRows(w, '8 rows', ALL_ROWS)
  })

  it('blames no filter for a failed count of the whole table, which reads none', async () => {
    const logged = vi.spyOn(log, 'error').mockImplementation(() => {})
    onTestFinished(() => logged.mockRestore())
    // A sibling's filter stands in the filter state the table is given.
    const selection = Selection.crossfilter()
    selection.update(clausePoint('system', 'Thoeris', { source: {} }))
    const { coordinator } = usePageEngine()
    const query = coordinator.query.bind(coordinator)
    const spied = vi.spyOn(coordinator, 'query').mockImplementation(((sql: unknown, options?: Parameters<typeof coordinator.query>[1]) => {
      // The count of the whole table is the one count with no WHERE.
      if (/^SELECT count\(\*\) AS "count" FROM "summary_table_\d+"$/.test(String(sql).trim()))
        return Promise.reject(new Error('The count could not be read'))
      return query(sql as never, options)
    }) as typeof coordinator.query)
    onTestFinished(() => spied.mockRestore())

    const w = await mountTable('search.csv', {}, selection)

    await vi.waitFor(() => expect(w.text()).toContain('The count could not be read'), { timeout: 15_000 })
    expect(w.text()).toContain('The table could not be loaded')
    expect(buttonsOf(w)).toEqual(['Retry'])
    // The sibling's filter is left as it is.
    expect(selection.clauses).toHaveLength(1)
  })
})
