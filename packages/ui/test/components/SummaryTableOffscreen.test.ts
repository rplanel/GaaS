import type { VueWrapper } from '@vue/test-utils'
import type { SummaryTableSource } from '../../app/types/summaryTable'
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
 * updating until then (#305). Mounted over a real file in a real DuckDB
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

/**
 * An `IntersectionObserver` whose targets are in view until a test scrolls
 * them out (`scroll`). Like a browser's, it reports a target's state once
 * when it starts observing it, and again each time that state changes.
 */
class FakeIntersectionObserver {
  static current: FakeIntersectionObserver | undefined
  readonly observed = new Set<Element>()
  readonly outOfView = new WeakSet<Element>()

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

  /** Scroll `target` into view or out of it. */
  scroll(target: Element, inView: boolean) {
    if (inView)
      this.outOfView.delete(target)
    else
      this.outOfView.add(target)
    this.report(target)
  }

  report(target: Element) {
    if (!this.observed.has(target))
      return
    const entry = { target, isIntersecting: !this.outOfView.has(target) } as IntersectionObserverEntry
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

async function mountTable() {
  vi.stubGlobal('IntersectionObserver', FakeIntersectionObserver)
  wrapper = await mountSuspended(SummaryTable, { props: { source: SOURCE, columns: { id: { kind: 'numbers' } } } })
  return wrapper
}

function rowCount(w: VueWrapper) {
  return w.find('p[aria-live="polite"]').text()
}

/** Wait for the row count, the rows and every column summary. */
async function untilLoaded(w: VueWrapper) {
  await vi.waitFor(() => {
    expect(rowCount(w)).toBe('5 rows')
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
  const target = [...observer.observed].find(element => th.contains(element))
  expect(target, `the header of ${column} is observed`).toBeDefined()
  observer.scroll(target!, inView)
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

/** Pick Thoeris in the `system` column, from the keyboard. */
async function pickThoeris(w: VueWrapper) {
  await summaryOf(w, 'system').find('[data-layer="total"] rect[data-value="Thoeris"]').trigger('keydown', { key: 'Enter' })
}

describe('a column summary out of view', { timeout: 60_000 }, () => {
  it.each([
    // Thoeris's rows are ids 1 and 4, accessions NP_A and NP_D.
    { column: 'accession', kind: 'summary of categories', before: ['NP_A', 'NP_B', 'NP_C', 'NP_D', 'NP_E'], after: ['NP_A', 'NP_D'], filtered: filteredValues },
    { column: 'id', kind: 'histogram', before: [0, 1, 2, 3, 4], after: [0, 3], filtered: filteredBins },
  ])('sends a $kind no query on a filter change, and back in view shows it is updating until it draws the current filter', async ({ column, before, after, filtered }) => {
    const w = await mountTable()
    await untilLoaded(w)
    expect(filtered(w, column)).toEqual(before)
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

    scroll(w, column, true)
    await w.vm.$nextTick()
    expect(summaryOf(w, column).attributes('aria-busy')).toBe('true')
    expect(summaryOf(w, column).text()).toContain('Updating')
    await vi.waitFor(() => expect(summaryOf(w, column).attributes('aria-busy')).toBeUndefined(), { timeout: 15_000 })
    expect(filtered(w, column)).toEqual(after)
    expect(summaryOf(w, column).text()).not.toContain('Updating')
    expect(sent.filter(sql => isSummaryQuery(sql, column))).toHaveLength(1)
  })

  it('shows a summary that stayed in view as current, never updating', async () => {
    const w = await mountTable()
    await untilLoaded(w)
    await pickThoeris(w)
    await vi.waitFor(() => expect(filteredValues(w, 'accession')).toEqual(['NP_A', 'NP_D']), { timeout: 15_000 })
    expect(summaryOf(w, 'accession').attributes('aria-busy')).toBeUndefined()
  })
})
