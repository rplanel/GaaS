import type { VueWrapper } from '@vue/test-utils'
import type { SummaryTableColumns, SummaryTableSource } from '../../app/types/summaryTable'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { mockNuxtImport, mountSuspended } from '@nuxt/test-utils/runtime'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import SummaryTable from '../../app/components/summary-table/SummaryTable.vue'
import { usePageEngine } from '../../app/composables/usePageEngine'
import { createNodeDuckDB } from '../nodeDuckDB'

/**
 * A column summary scrolled out of view sends no query when a filter
 * changes, and catches up when it comes back into view, saying it is
 * redrawing until then (#305). Mounted over a real file in a real DuckDB
 * (`test/nodeDuckDB.ts`); Storage is faked, and so is the
 * `IntersectionObserver` that tells the table which headers are in view,
 * since happy-dom lays nothing out.
 *
 * `columns.tsv`, read with its header row: 5 rows of `id` (1 to 5),
 * `system` (Thoeris, Gabija, Zorya, Thoeris, Wadjet), `hits` and
 * `accession` (NP_A to NP_E). Every column reads as text; `id` is
 * configured as numbers, so that it is summarised by a histogram.
 */

const STORAGE = 'http://storage.test/object/sign/analysis_files'
const fixtures = join(dirname(fileURLToPath(import.meta.url)), '../fixtures/summaryTable')

function fixture(name: string) {
  return join(fixtures, name)
}

mockNuxtImport('useSupabaseClient', () => () => ({
  storage: {
    from: () => ({
      createSignedUrl: async (path: string) => ({ data: { signedUrl: `${STORAGE}/${path}?token=t` }, error: null }),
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

/** The column whose header cell holds `element`, by the title it draws. */
function columnOf(element: Element) {
  return element.closest('th')?.querySelector('span')?.textContent ?? undefined
}

/**
 * An `IntersectionObserver` whose targets are in view until a test scrolls
 * their column out (`scroll`): as in a laid-out page, whatever is drawn in
 * a column's header is where the column is. Like a browser's, it reports a
 * target's state once when it starts observing it, and again each time that
 * state changes.
 */
class FakeIntersectionObserver {
  static current: FakeIntersectionObserver | undefined
  readonly observed = new Set<Element>()
  readonly outOfView = new Set<string>()

  constructor(readonly callback: IntersectionObserverCallback) {
    FakeIntersectionObserver.current = this
  }

  observe(target: Element) {
    this.observed.add(target)
    queueMicrotask(() => this.report(target))
  }

  unobserve(target: Element) {
    this.observed.delete(target)
  }

  disconnect() {
    this.observed.clear()
  }

  takeRecords() {
    return []
  }

  /** Scroll column `column` into view or out of it. */
  scroll(column: string, inView: boolean) {
    if (inView)
      this.outOfView.delete(column)
    else
      this.outOfView.add(column)
    for (const target of this.observed) {
      if (columnOf(target) === column)
        this.report(target)
    }
  }

  report(target: Element) {
    if (!this.observed.has(target))
      return
    const column = columnOf(target)
    const entry = { target, isIntersecting: column === undefined || !this.outOfView.has(column) } as IntersectionObserverEntry
    this.callback([entry], this as unknown as IntersectionObserver)
  }
}

beforeAll(async () => {
  usePageEngine({ duckdb: await createNodeDuckDB({}) })
}, 30_000)

const SOURCE: SummaryTableSource = { bucket: 'analysis_files', path: 'columns.tsv', layout: { headerRow: 'first' } }

let wrapper: VueWrapper | undefined
const spies: { mockRestore: () => void }[] = []

afterEach(() => {
  for (const spy of spies.splice(0))
    spy.mockRestore()
  wrapper?.unmount()
  wrapper = undefined
  FakeIntersectionObserver.current = undefined
  vi.unstubAllGlobals()
})

/** `id` as numbers, so that it is summarised by a histogram. */
const COLUMNS: SummaryTableColumns = { id: { kind: 'numbers' } }

async function mountTable({ source = SOURCE, columns = COLUMNS }: { source?: SummaryTableSource, columns?: SummaryTableColumns } = {}) {
  vi.stubGlobal('IntersectionObserver', FakeIntersectionObserver)
  wrapper = await mountSuspended(SummaryTable, { props: { source, columns } })
  return wrapper
}

function rowCount(w: VueWrapper) {
  return w.find('p[aria-live="polite"]').text()
}

/** Wait for the row count, the rows and every column summary. */
async function untilLoaded(w: VueWrapper, rows = '5 rows') {
  await vi.waitFor(() => {
    expect(rowCount(w)).toBe(rows)
    expect(w.findAll('thead th').every(th => th.find('figure').exists())).toBe(true)
  }, { timeout: 15_000 })
}

/** The header cell of column `column`. */
function headerOf(w: VueWrapper, column: string) {
  const th = w.findAll('thead th').find(th => th.find('span').text() === column)
  expect(th).toBeDefined()
  return th!
}

/** The column summary in the header of column `column`. */
function summaryOf(w: VueWrapper, column: string) {
  return headerOf(w, column).find('figure')
}

/** Scroll the header of column `column` into view or out of it. */
function scroll(w: VueWrapper, column: string, inView: boolean) {
  const observer = FakeIntersectionObserver.current!
  const th = headerOf(w, column).element
  expect([...observer.observed].some(element => th.contains(element)), `the header of ${column} is observed`).toBe(true)
  observer.scroll(column, inView)
}

/** The SQL of every query the page's coordinator is sent from now on. */
function watchQueries() {
  const { coordinator } = usePageEngine()
  const sent: string[] = []
  const query = coordinator.query.bind(coordinator)
  spies.push(vi.spyOn(coordinator, 'query').mockImplementation((sql, options) => {
    sent.push(String(sql))
    return query(sql, options)
  }))
  return sent
}

/** Whether `sql` is the filtered query of the summary of column `column`: a histogram's bins or a bar's segments. */
function isSummaryQuery(sql: string, column: string) {
  return sql.includes(`"${column}"`) && /AS "(?:bin|segment)"/.test(sql)
}

/** The values a column of categories draws in its coloured layer, the rows the filters leave. */
function filteredValues(w: VueWrapper, column: string) {
  return summaryOf(w, column).findAll('[data-layer="filtered"] rect').filter(rect => Number(rect.attributes('width')) > 0).map(rect => rect.attributes('data-value'))
}

/** The bins a histogram draws in its coloured layer, by position. */
function filteredBins(w: VueWrapper, column: string) {
  expect(summaryOf(w, column).attributes('data-summary')).toBe('histogram')
  return summaryOf(w, column).findAll('svg:not([data-segment]) [data-layer="filtered"] rect').flatMap((rect, index) => Number(rect.attributes('height')) > 0 ? [index] : [])
}

/** Whether every coloured layer of a column's summary is dimmed, as it is while redrawing (!312 R5). */
function dimmed(w: VueWrapper, column: string) {
  const layers = summaryOf(w, column).findAll('[data-layer="filtered"]')
  expect(layers.length).toBeGreaterThan(0)
  const dim = layers.map(layer => layer.classes('opacity-40'))
  expect(new Set(dim).size).toBe(1)
  return dim[0]
}

/** Drag across the histogram of `column` from `from` to `to` px. */
async function drag(w: VueWrapper, column: string, from: number, to: number) {
  const svg = summaryOf(w, column).find('svg').element
  for (const [type, x] of [['pointerdown', from], ['pointermove', (from + to) / 2], ['pointermove', to], ['pointerup', to]] as const) {
    svg.dispatchEvent(new PointerEvent(type, { clientX: x, bubbles: true, pointerId: 1 }))
    await nextTick()
  }
}

/** The classes of a histogram's coloured layer outside its brush, and of the one under it. */
function brushLayers(w: VueWrapper, column: string) {
  const svg = summaryOf(w, column).find('svg')
  return { outside: svg.find('[data-layer="filtered"]').classes(), under: svg.find('[data-layer="brushed"]').classes() }
}

/** Pick Thoeris in the `system` column, from the keyboard. */
async function pickThoeris(w: VueWrapper) {
  await summaryOf(w, 'system').find('[data-layer="total"] rect[data-value="Thoeris"]').trigger('keydown', { key: 'Enter' })
}

describe('a column summary out of view', { timeout: 60_000 }, () => {
  it.each([
    // Thoeris's rows are ids 1 and 4, accessions NP_A and NP_D.
    { column: 'accession', kind: 'summary of categories', before: ['NP_A', 'NP_B', 'NP_C', 'NP_D', 'NP_E'], after: ['NP_A', 'NP_D'], filtered: filteredValues },
    { column: 'id', kind: 'histogram', before: [0, 1, 2, 3, 4], after: [0, 3], filtered: filteredBins },
  ])('sends a $kind no query on a filter change, and back in view shows it is redrawing until it draws the current filter', async ({ column, before, after, filtered }) => {
    const w = await mountTable()
    await untilLoaded(w)
    // Drawn, a summary's coloured layer waits for its first query.
    await vi.waitFor(() => expect(filtered(w, column)).toEqual(before), { timeout: 15_000 })
    expect(dimmed(w, column)).toBe(false)
    scroll(w, column, false)

    const sent = watchQueries()
    await pickThoeris(w)
    await vi.waitFor(() => {
      expect(rowCount(w)).toBe('2 of 5 rows')
      // A summary in view follows the filter.
      expect(filteredValues(w, 'hits')).toEqual(['12', '7'])
    }, { timeout: 15_000 })
    expect(sent.filter(sql => isSummaryQuery(sql, column))).toEqual([])
    expect(filtered(w, column)).toEqual(before)
    // Its layer is of before the filter changed.
    expect(dimmed(w, column)).toBe(true)

    scroll(w, column, true)
    await w.vm.$nextTick()
    expect(summaryOf(w, column).attributes('aria-busy')).toBe('true')
    expect(summaryOf(w, column).text()).toContain('Redrawing')
    expect(dimmed(w, column)).toBe(true)
    await vi.waitFor(() => expect(summaryOf(w, column).attributes('aria-busy')).toBeUndefined(), { timeout: 15_000 })
    expect(filtered(w, column)).toEqual(after)
    expect(summaryOf(w, column).text()).not.toContain('Redrawing')
    expect(dimmed(w, column)).toBe(false)
    expect(sent.filter(sql => isSummaryQuery(sql, column))).toHaveLength(1)
  })

  // Under a brush the bars outside it are dimmed already (#300): redrawing
  // fades them further, and the bars under it as it fades any (!317 R1).
  it('shows a brushed histogram is redrawing, inside its brush and out', async () => {
    const w = await mountTable()
    await untilLoaded(w)
    await vi.waitFor(() => expect(filteredBins(w, 'id')).toEqual([0, 1, 2, 3, 4]), { timeout: 15_000 })
    // Ids 1 to 3, of 40 px each.
    await drag(w, 'id', 0, 115)
    await vi.waitFor(() => expect(rowCount(w)).toBe('3 of 5 rows'), { timeout: 15_000 })
    expect(brushLayers(w, 'id').outside).toContain('opacity-30')
    expect(brushLayers(w, 'id').outside).not.toContain('opacity-12')
    expect(brushLayers(w, 'id').under).not.toContain('opacity-40')
    scroll(w, 'id', false)

    // Thoeris's rows are ids 1 and 4: the brush leaves id 1.
    await pickThoeris(w)
    await vi.waitFor(() => expect(rowCount(w)).toBe('1 of 5 rows'), { timeout: 15_000 })
    scroll(w, 'id', true)
    await w.vm.$nextTick()
    expect(summaryOf(w, 'id').attributes('aria-busy')).toBe('true')
    expect(brushLayers(w, 'id').outside).toContain('opacity-12')
    expect(brushLayers(w, 'id').under).toContain('opacity-40')

    await vi.waitFor(() => expect(summaryOf(w, 'id').attributes('aria-busy')).toBeUndefined(), { timeout: 15_000 })
    expect(filteredBins(w, 'id')).toEqual([0, 3])
    expect(brushLayers(w, 'id').outside).toContain('opacity-30')
    expect(brushLayers(w, 'id').outside).not.toContain('opacity-12')
    expect(brushLayers(w, 'id').under).not.toContain('opacity-40')
  })

  it('keeps a summary out of view paused when the columns configuration makes it anew, of another kind', async () => {
    // `systems.csv`: 250 rows; `score` is a DOUBLE, summarised by a
    // histogram until it is configured as categories, which redraws its
    // header in place, the table not loaded again.
    const w = await mountTable({ source: { bucket: 'analysis_files', path: 'systems.csv' }, columns: {} })
    await untilLoaded(w, '250 rows')
    expect(summaryOf(w, 'score').attributes('data-summary')).toBe('histogram')
    scroll(w, 'score', false)
    await w.setProps({ columns: { score: { kind: 'categories' } } })
    await vi.waitFor(() => expect(summaryOf(w, 'score').attributes('data-summary')).toBe('categories'), { timeout: 15_000 })
    expect(rowCount(w)).toBe('250 rows')

    const sent = watchQueries()
    await summaryOf(w, 'system').find('[data-layer="total"] rect[data-segment="value"]').trigger('keydown', { key: 'Enter' })
    await vi.waitFor(() => expect(rowCount(w)).toMatch(/^\d+ of 250 rows$/), { timeout: 15_000 })
    await vi.waitFor(() => expect(summaryOf(w, 'complete').attributes('aria-busy')).toBeUndefined())
    expect(sent.filter(sql => isSummaryQuery(sql, 'score'))).toEqual([])
    expect(summaryOf(w, 'score').attributes('aria-busy')).toBe('true')

    scroll(w, 'score', true)
    await vi.waitFor(() => expect(summaryOf(w, 'score').attributes('aria-busy')).toBeUndefined(), { timeout: 15_000 })
    expect(sent.filter(sql => isSummaryQuery(sql, 'score'))).toHaveLength(1)
  })

  it('sends no query to a summary hidden, then shown again while out of view', async () => {
    const w = await mountTable()
    await untilLoaded(w)
    scroll(w, 'accession', false)
    await w.setProps({ columns: { ...COLUMNS, accession: { hidden: true } } })
    await vi.waitFor(() => expect(w.findAll('thead th').some(th => th.find('span').text() === 'accession')).toBe(false))

    const sent = watchQueries()
    await pickThoeris(w)
    await vi.waitFor(() => expect(filteredValues(w, 'hits')).toEqual(['12', '7']), { timeout: 15_000 })
    await w.setProps({ columns: COLUMNS })
    await vi.waitFor(() => expect(summaryOf(w, 'accession').exists()).toBe(true))
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(sent.filter(sql => isSummaryQuery(sql, 'accession'))).toEqual([])
    expect(summaryOf(w, 'accession').attributes('aria-busy')).toBe('true')

    scroll(w, 'accession', true)
    await vi.waitFor(() => expect(filteredValues(w, 'accession')).toEqual(['NP_A', 'NP_D']), { timeout: 15_000 })
    expect(summaryOf(w, 'accession').attributes('aria-busy')).toBeUndefined()
  })

  it('shows a summary that stayed in view as current, never redrawing', async () => {
    const w = await mountTable()
    await untilLoaded(w)
    await pickThoeris(w)
    await vi.waitFor(() => expect(filteredValues(w, 'accession')).toEqual(['NP_A', 'NP_D']), { timeout: 15_000 })
    expect(summaryOf(w, 'accession').attributes('aria-busy')).toBeUndefined()
  })
})
