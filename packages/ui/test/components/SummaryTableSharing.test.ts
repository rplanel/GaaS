import type { FilterExpr } from '@uwdata/mosaic-sql'
import type { VueWrapper } from '@vue/test-utils'
import type { SummaryTableSource } from '../../app/types/summaryTable'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { mockNuxtImport, mountSuspended } from '@nuxt/test-utils/runtime'
import { clausePoint, MosaicClient, Selection } from '@uwdata/mosaic-core'
import { count, Query } from '@uwdata/mosaic-sql'
import { log } from 'evlog/client'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import SummaryTable from '../../app/components/summary-table/SummaryTable.vue'
import { usePageEngine } from '../../app/composables/usePageEngine'
import { createNodeDuckDB } from '../nodeDuckDB'

/**
 * A summary table sharing its filters with sibling plots (#288): Mosaic
 * clients of the page's own, over the page engine's Coordinator, the table
 * it loaded (whose name it emits) and the Selection the page hands it.
 * Mounted over real files in a real DuckDB (`test/nodeDuckDB.ts`); Storage
 * is the only thing faked.
 *
 * `columns.tsv`, read with its header row: 5 rows of `id` (1 to 5), `system`
 * (Thoeris, Gabija, Zorya, Thoeris, Wadjet), `hits` and `accession`.
 * `genomes.csv`: `system` and `genomes`, the genomes counted per system
 * (Thoeris 40, Gabija 25, Zorya 10, Wadjet 5), for a join. `systems.csv`:
 * 250 rows with a `system` column. `categories.csv`: 100 rows and no
 * `system` column.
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
  usePageEngine({ duckdb: await createNodeDuckDB({}) })
}, 30_000)

const SOURCE: SummaryTableSource = { bucket: 'analysis_files', path: 'columns.tsv', layout: { headerRow: 'first' } }

let wrapper: VueWrapper | undefined
const siblings: MosaicClient[] = []

afterEach(() => {
  for (const sibling of siblings.splice(0))
    usePageEngine().coordinator.disconnect(sibling)
  wrapper?.unmount()
  wrapper = undefined
})

/**
 * Mount a summary table over `source`, noting each table name it emits and
 * handing it on to `onTableName`.
 */
async function mountTable({ onTableName, ...props }: { source?: SummaryTableSource, selection?: Selection, ceiling?: number, onTableName?: (name: string | undefined) => void } = {}) {
  const names: (string | undefined)[] = []
  wrapper = await mountSuspended(SummaryTable, {
    props: {
      source: SOURCE,
      ...props,
      onTableName: (name: string | undefined) => {
        names.push(name)
        onTableName?.(name)
      },
    },
  })
  return { w: wrapper, names }
}

function rowCount(w: VueWrapper) {
  return w.find('p[aria-live="polite"]').text()
}

function bodyRows(w: VueWrapper) {
  return w.findAll('tbody tr')
    .map(tr => tr.findAll('td').map(td => td.text()))
    .filter(cells => cells.length > 1)
}

/**
 * Wait for the row count, the rows and every column summary: a table
 * unmounted before its summaries are drawn has them query a dropped table.
 */
async function untilLoaded(w: VueWrapper, expected: string) {
  await vi.waitFor(() => {
    expect(rowCount(w)).toBe(expected)
    expect(bodyRows(w).length).toBeGreaterThan(0)
    expect(w.findAll('thead th').every(th => th.find('figure').exists())).toBe(true)
  }, { timeout: 15_000 })
}

/** The column summary in the header of column `column`. */
function summaryOf(w: VueWrapper, column: string) {
  const index = w.findAll('thead th').map(th => th.find('span').text()).indexOf(column)
  expect(index).toBeGreaterThanOrEqual(0)
  return w.findAll('thead th')[index]!.find('figure')
}

/** The values a column of categories draws in its coloured layer, the rows the filters leave. */
function filteredValues(w: VueWrapper, column: string) {
  return summaryOf(w, column).findAll('[data-layer="filtered"] rect').filter(rect => Number(rect.attributes('width')) > 0).map(rect => rect.attributes('data-value'))
}

/** The segment of value `value` in the segmented bar of column `column`. */
function segment(w: VueWrapper, column: string, value: string) {
  return summaryOf(w, column).find(`[data-layer="total"] rect[data-value="${value}"]`)
}

/** The table name last emitted, once one is. */
async function loadedName(names: (string | undefined)[]) {
  await vi.waitFor(() => expect(names.at(-1)).toBeDefined(), { timeout: 15_000 })
  return names.at(-1)!
}

/**
 * A sibling plot as a page would write one: a Mosaic client of its own that
 * counts the rows of `table` its filter state `selection` leaves.
 */
class RowCounter extends MosaicClient {
  count: number | undefined
  constructor(readonly table: string, selection?: Selection) {
    super(selection)
  }

  override query(filter?: FilterExpr | null) {
    return Query.from(this.table).select({ n: count() }).where(filter ?? [])
  }

  override queryResult(data: unknown) {
    this.count = Number((data as { toArray: () => { n: unknown }[] }).toArray()[0]!.n)
    return this
  }
}

/** The tables Mosaic pre-aggregated into, in its own schema, read uncached. */
async function preaggregatedTables() {
  const result = await usePageEngine().coordinator.query(
    `SELECT table_name AS name FROM information_schema.tables WHERE table_schema = 'mosaic'`,
    { cache: false },
  )
  return result.toArray().map(row => String(row.name))
}

function connectSibling<T extends MosaicClient>(sibling: T): T {
  siblings.push(sibling)
  usePageEngine().coordinator.connect(sibling)
  return sibling
}

describe('a summary table sharing its filters with sibling plots', { timeout: 60_000 }, () => {
  it('narrows its rows to a filter a sibling sets, and the sibling follows a filter set in the table', async () => {
    const selection = Selection.crossfilter()
    const { w, names } = await mountTable({ selection })
    await untilLoaded(w, '5 rows')
    const sibling = connectSibling(new RowCounter(await loadedName(names), selection))
    await vi.waitFor(() => expect(sibling.count).toBe(5), { timeout: 15_000 })

    // The sibling sets a filter: the table's rows, its count and its column
    // summaries follow it.
    selection.update(clausePoint('system', 'Thoeris', { source: sibling }))
    await vi.waitFor(() => {
      expect(rowCount(w)).toBe('2 of 5 rows')
      expect(bodyRows(w).map(cells => cells[1])).toEqual(['Thoeris', 'Thoeris'])
      expect(filteredValues(w, 'accession')).toEqual(['NP_A', 'NP_D'])
    }, { timeout: 15_000 })
    // A sibling is not filtered by its own clause.
    expect(sibling.count).toBe(5)

    // The sibling drops its filter: the table shows every row again.
    selection.update(clausePoint('system', undefined, { source: sibling }))
    await vi.waitFor(() => expect(rowCount(w)).toBe('5 rows'), { timeout: 15_000 })

    // The table sets a filter, its search: the sibling's query follows it.
    await w.find('input[aria-label="Search the rows"]').setValue('np_a')
    await vi.waitFor(() => expect(rowCount(w)).toBe('1 of 5 rows'), { timeout: 15_000 })
    await vi.waitFor(() => expect(sibling.count).toBe(1), { timeout: 15_000 })
    await w.find('input[aria-label="Search the rows"]').setValue('')
    await vi.waitFor(() => expect(sibling.count).toBe(5), { timeout: 15_000 })

    // A category picked in a column summary reaches the sibling too.
    await segment(w, 'system', 'Gabija').trigger('keydown', { key: 'Enter' })
    await vi.waitFor(() => expect(rowCount(w)).toBe('1 of 5 rows'), { timeout: 15_000 })
    await vi.waitFor(() => expect(sibling.count).toBe(1), { timeout: 15_000 })
  })

  // A sibling's point filter is a pick like the table's own: the column
  // summaries redraw by plain queries, not pre-aggregates (#304, R4).
  it('redraws its column summaries without pre-aggregating for a sibling\'s point filter', async () => {
    const selection = Selection.crossfilter()
    const { w, names } = await mountTable({ selection })
    await untilLoaded(w, '5 rows')
    const sibling = connectSibling(new RowCounter(await loadedName(names), selection))
    await vi.waitFor(() => expect(sibling.count).toBe(5), { timeout: 15_000 })
    const before = await preaggregatedTables()

    selection.update(clausePoint('system', 'Thoeris', { source: sibling }))

    await vi.waitFor(() => {
      expect(rowCount(w)).toBe('2 of 5 rows')
      expect(filteredValues(w, 'accession')).toEqual(['NP_A', 'NP_D'])
    }, { timeout: 15_000 })
    expect(await preaggregatedTables()).toEqual(before)
  })

  // A sibling may activate a point filter on hover, as a preview: building
  // for it would cost one table per column summary at each hover (R5).
  it('pre-aggregates nothing for a sibling\'s point filter that is only activated', async () => {
    const selection = Selection.crossfilter()
    const { w, names } = await mountTable({ selection })
    await untilLoaded(w, '5 rows')
    const sibling = connectSibling(new RowCounter(await loadedName(names), selection))
    await vi.waitFor(() => expect(sibling.count).toBe(5), { timeout: 15_000 })
    const before = await preaggregatedTables()

    selection.activate(clausePoint('system', 'Thoeris', { source: sibling }))

    // Mosaic sends no query while a build runs, so this reads the schema
    // only once any build the activation started has ended.
    expect(await preaggregatedTables()).toEqual(before)
    expect(rowCount(w)).toBe('5 rows')
  })

  it('keeps its filters to itself when the page hands it no filter state', async () => {
    const { w, names } = await mountTable()
    await untilLoaded(w, '5 rows')
    // A sibling on a filter state of its own, not the table's.
    const own = Selection.crossfilter()
    const sibling = connectSibling(new RowCounter(await loadedName(names), own))
    await vi.waitFor(() => expect(sibling.count).toBe(5), { timeout: 15_000 })

    own.update(clausePoint('system', 'Thoeris', { source: {} }))
    await vi.waitFor(() => expect(sibling.count).toBe(2), { timeout: 15_000 })
    expect(rowCount(w)).toBe('5 rows')

    // The table still filters its own rows, and the sibling is not told.
    await w.find('input[aria-label="Search the rows"]').setValue('gabija')
    await vi.waitFor(() => expect(rowCount(w)).toBe('1 of 5 rows'), { timeout: 15_000 })
    expect(bodyRows(w).map(cells => cells[1])).toEqual(['Gabija'])
    expect(sibling.count).toBe(2)
  })

  it('emits the name of the table it loaded, the one its rows are read from, and none once it is dropped', async () => {
    const { w, names } = await mountTable()
    await untilLoaded(w, '5 rows')
    const name = await loadedName(names)
    expect(names).toEqual([name])

    const { coordinator } = usePageEngine()
    const read = await coordinator.query(`SELECT count(*)::INTEGER AS n, string_agg(system, ',' ORDER BY id) AS systems FROM ${name}`, { cache: false })
    const [answer] = read.toArray() as { n: number, systems: string }[]
    expect(answer!.n).toBe(5)
    expect(answer!.systems).toBe('Thoeris,Gabija,Zorya,Thoeris,Wadjet')

    // Another source loads under a new name; the old one is let go first.
    await w.setProps({ source: { bucket: 'analysis_files', path: 'systems.csv' } })
    await vi.waitFor(() => expect(names.length).toBe(3), { timeout: 15_000 })
    expect(names[1]).toBeUndefined()
    expect(names[2]).not.toBe(name)
    await untilLoaded(w, '250 rows')
    const reread = await coordinator.query(`SELECT count(*)::INTEGER AS n FROM ${names[2]}`, { cache: false })
    expect((reread.toArray() as { n: number }[])[0]!.n).toBe(250)

    w.unmount()
    wrapper = undefined
    expect(names.at(-1)).toBeUndefined()
    expect(names).toHaveLength(4)
  })

  it('emits the name only once the table can be queried: a sibling connected on the event queries it without error (R1)', async () => {
    const error = vi.spyOn(log, 'error')
    error.mockClear()
    const selection = Selection.crossfilter()
    let sibling: RowCounter | undefined
    const { w } = await mountTable({
      selection,
      onTableName: (name) => {
        if (name)
          sibling = connectSibling(new RowCounter(name, selection))
      },
    })
    await untilLoaded(w, '5 rows')
    await vi.waitFor(() => expect(sibling?.count).toBe(5), { timeout: 15_000 })
    expect(error.mock.calls.map(([event]) => (event as { action?: string }).action)).not.toContain('summary_table:mosaic_error')
  })

  it('emits nothing for a load overtaken by a new source, only the new table\'s name (R2)', async () => {
    const { w, names } = await mountTable()
    // At once: the first file is still loading.
    await w.setProps({ source: { bucket: 'analysis_files', path: 'systems.csv' } })
    await untilLoaded(w, '250 rows')
    expect(names).toHaveLength(1)
    expect(names[0]).toBeDefined()
  })

  it('emits nothing for a load that fails in the engine, and no undefined for it when the next source loads (R3)', async () => {
    const { w, names } = await mountTable({ source: { bucket: 'analysis_files', path: 'missing.parquet' } })
    await vi.waitFor(() => expect(w.text()).toContain('The table could not be loaded'), { timeout: 15_000 })
    expect(names).toEqual([])
    await w.setProps({ source: SOURCE })
    await untilLoaded(w, '5 rows')
    expect(names).toHaveLength(1)
    expect(names[0]).toBeDefined()
  })

  it('emits undefined, then a new name, when a columns change loads the file again (R5)', async () => {
    const { w, names } = await mountTable()
    await untilLoaded(w, '5 rows')
    const first = await loadedName(names)
    await w.setProps({ columns: { hits: { kind: 'numbers' } } })
    await vi.waitFor(() => expect(names).toHaveLength(3), { timeout: 15_000 })
    expect(names[1]).toBeUndefined()
    expect(names[2]).toBeDefined()
    expect(names[2]).not.toBe(first)
    await untilLoaded(w, '5 rows')
  })

  it('emits a name when a raised ceiling loads a refused file, and undefined, then a new name, when the ceiling changes again (R7)', async () => {
    // `columns.tsv` is above a 10-byte ceiling: refused, no name.
    const { w, names } = await mountTable({ ceiling: 10 })
    await vi.waitFor(() => expect(w.text()).toContain('This file is too large'), { timeout: 15_000 })
    expect(names).toEqual([])

    await w.setProps({ ceiling: 1_000_000 })
    await untilLoaded(w, '5 rows')
    const first = await loadedName(names)
    expect(names).toEqual([first])

    await w.setProps({ ceiling: 2_000_000 })
    await vi.waitFor(() => expect(names).toHaveLength(3), { timeout: 15_000 })
    expect(names[1]).toBeUndefined()
    expect(names[2]).toBeDefined()
    expect(names[2]).not.toBe(first)
    await untilLoaded(w, '5 rows')
  })

  it('follows a change of source as the docs say: the sibling\'s filters leave with it, and the new table loads unfiltered', async () => {
    const selection = Selection.crossfilter()
    const { coordinator } = usePageEngine()
    // The docs' `follow`: on `undefined`, remove the sibling's own filters,
    // then disconnect it; on a name, connect a new one.
    let sibling: RowCounter | undefined
    function follow(table: string | undefined) {
      if (sibling) {
        selection.reset(selection.clauses.filter(clause => clause.source === sibling))
        coordinator.disconnect(sibling)
      }
      sibling = table ? connectSibling(new RowCounter(table, selection)) : undefined
    }
    const { w } = await mountTable({ selection, onTableName: follow })
    await untilLoaded(w, '5 rows')
    await vi.waitFor(() => expect(sibling?.count).toBe(5), { timeout: 15_000 })
    selection.update(clausePoint('system', 'Thoeris', { source: sibling! }))
    await vi.waitFor(() => expect(rowCount(w)).toBe('2 of 5 rows'), { timeout: 15_000 })

    // A file with a `system` column: the old sibling's filter does not narrow it.
    const first = sibling
    await w.setProps({ source: { bucket: 'analysis_files', path: 'systems.csv' } })
    await untilLoaded(w, '250 rows')
    expect(sibling).not.toBe(first)
    await vi.waitFor(() => expect(sibling?.count).toBe(250), { timeout: 15_000 })
    expect(selection.clauses).toHaveLength(0)

    // The new sibling sets a filter, then the source changes to a file with
    // no `system` column: the filter would fail its load if it stayed.
    selection.update(clausePoint('system', 'Thoeris', { source: sibling! }))
    await vi.waitFor(() => expect(rowCount(w)).toMatch(/^\d+ of 250 rows$/), { timeout: 15_000 })
    await w.setProps({ source: { bucket: 'analysis_files', path: 'categories.csv' } })
    await vi.waitFor(() => expect(w.text()).toMatch(/100 rows|The table could not be loaded/), { timeout: 15_000 })
    expect(w.text()).not.toContain('The table could not be loaded')
    await untilLoaded(w, '100 rows')
    await vi.waitFor(() => expect(sibling?.count).toBe(100), { timeout: 15_000 })
    expect(selection.clauses).toHaveLength(0)
  })

  it('shares the page engine with a further source a sibling joins its table to', async () => {
    const selection = Selection.crossfilter()
    const { w, names } = await mountTable({ selection })
    await untilLoaded(w, '5 rows')
    const table = await loadedName(names)

    const engine = usePageEngine()
    const genomes = engine.newTableName()
    await engine.load(genomes, { url: signedUrl('genomes.csv'), format: 'csv' })
    try {
      // A sibling summing the genomes of the systems the filters leave: a
      // query that joins the table's rows to the further source.
      class GenomeSum extends MosaicClient {
        sum: number | undefined
        override query(filter?: FilterExpr | null) {
          const rows = Query.from(table).select('system').where(filter ?? [])
          return `SELECT sum(g.genomes)::INTEGER AS genomes FROM (${rows}) t JOIN ${genomes} g ON t.system = g.system`
        }

        override queryResult(data: unknown) {
          this.sum = Number((data as { toArray: () => { genomes: unknown }[] }).toArray()[0]!.genomes)
          return this
        }
      }
      const sibling = connectSibling(new GenomeSum(selection))
      // Thoeris twice (40 + 40), Gabija 25, Zorya 10, Wadjet 5.
      await vi.waitFor(() => expect(sibling.sum).toBe(120), { timeout: 15_000 })

      await w.find('input[aria-label="Search the rows"]').setValue('thoeris')
      await vi.waitFor(() => expect(rowCount(w)).toBe('2 of 5 rows'), { timeout: 15_000 })
      await vi.waitFor(() => expect(sibling.sum).toBe(80), { timeout: 15_000 })
    }
    finally {
      await engine.drop(genomes)
    }
  })
})
