import type { VueWrapper } from '@vue/test-utils'
import type { SummaryTableFormat } from '../../app/types/summaryTable'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { mockNuxtImport, mountSuspended } from '@nuxt/test-utils/runtime'
import { Selection } from '@uwdata/mosaic-core'
import { sql } from '@uwdata/mosaic-sql'
import { log } from 'evlog/client'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { defineComponent, h, nextTick, ref } from 'vue'
import SummaryTable from '../../app/components/summary-table/SummaryTable.vue'
import SummaryTableHistogram from '../../app/components/summary-table/SummaryTableHistogram.vue'
import { connectColumnHistogram } from '../../app/composables/summaryTable/columnHistogram'
import { usePageEngine } from '../../app/composables/usePageEngine'
import { createNodeDuckDB } from '../nodeDuckDB'

/**
 * The summary table mounted the way a results view mounts it, over real
 * files in a real DuckDB (DuckDB-WASM's Node build, `test/nodeDuckDB.ts`).
 * Storage is the only thing faked: a signed URL points at a fixture.
 */

const STORAGE = 'http://storage.test/object/sign/analysis_files'

// Joined, not resolved with `new URL()`: under happy-dom that gives an
// http: URL.
const fixtures = join(dirname(fileURLToPath(import.meta.url)), '../fixtures/summaryTable')

function fixture(name: string) {
  return join(fixtures, name)
}

/** The URL the fake Storage signs for a path. */
function signedUrl(path: string) {
  return `${STORAGE}/${path}?token=t`
}

const signed: string[] = []
/** While set, signing waits for it: a test holds a source mid-load with it. */
let signingHeld: Promise<void> | undefined
/** While set, Storage refuses to sign, with this message. */
let signingRefusal: string | undefined

mockNuxtImport('useSupabaseClient', () => () => ({
  storage: {
    from: (bucket: string) => ({
      createSignedUrl: async (path: string) => {
        signed.push(`${bucket}/${path}`)
        await signingHeld
        if (signingRefusal)
          return { data: null, error: new Error(signingRefusal) }
        return { data: { signedUrl: signedUrl(path) }, error: null }
      },
      // A CSV or TSV source's size is checked against the ceiling (#284);
      // a missing fixture is small, so its download is what fails.
      info: async (path: string) => ({
        data: { size: existsSync(fixture(path)) ? readFileSync(fixture(path)).byteLength : 0 },
        error: null,
      }),
    }),
  },
}))

/** Downloads of the fixtures: a CSV or TSV source is fetched whole. */
const downloads: string[] = []
/** While set, a download waits for it once started. */
let downloadHeld: Promise<void> | undefined
const realFetch = globalThis.fetch
vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
  if (!url.startsWith(STORAGE))
    return realFetch(input, init)
  downloads.push(url)
  await downloadHeld
  const name = new URL(url).pathname.split('/').pop()!
  if (!existsSync(fixture(name)))
    return new Response(null, { status: 404, statusText: 'Not Found' })
  return new Response(readFileSync(fixture(name)))
})

/**
 * happy-dom lays nothing out, and a virtualised table draws no row in a
 * viewport 0 px high. Give the table's scroll root and its rows the heights a
 * browser would: ten rows of 65 px (`UTable`'s estimate) are visible.
 */
const ROW_HEIGHT = 65
vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
  if (this.dataset.slot === 'root')
    return 10 * ROW_HEIGHT
  if (this.dataset.slot === 'tr')
    return ROW_HEIGHT
  return 0
})

/**
 * A histogram is drawn in a 200-unit-wide SVG. Lay each one out 200 px wide
 * from the left edge, so a pointer's `clientX` is its position in the chart.
 */
const HISTOGRAM_WIDTH = 200
const layOut = Element.prototype.getBoundingClientRect
vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
  if (this.tagName.toLowerCase() === 'svg')
    return DOMRect.fromRect({ x: 0, y: 0, width: HISTOGRAM_WIDTH, height: 48 })
  return layOut.call(this)
})

beforeAll(async () => {
  // Parquet is registered by URL and read in place: the Node worker answers
  // the signed URL from the local file.
  const duckdb = await createNodeDuckDB({
    [signedUrl('systems.parquet')]: fixture('systems.parquet'),
    // A Galaxy dataset's path carries no format: the source declares it.
    [signedUrl('dataset_42.dat')]: fixture('systems.parquet'),
  })
  usePageEngine({ duckdb })
}, 30_000)

let wrapper: VueWrapper | undefined

afterEach(() => {
  wrapper?.unmount()
  wrapper = undefined
  signed.length = 0
  downloads.length = 0
  signingRefusal = undefined
})

async function mountTable(path: string, format?: SummaryTableFormat) {
  wrapper = await mountSuspended(SummaryTable, {
    props: { source: { bucket: 'analysis_files', path, format } },
  })
  return wrapper
}

/**
 * The summary tables and views now in the page's DuckDB. Read uncached:
 * Mosaic caches a query's answer by its SQL text, so a cached read keeps
 * answering what the catalogue held when it was first asked.
 */
async function loadedTables() {
  const result = await usePageEngine().coordinator.query(
    `SELECT table_name AS name, table_type AS type FROM information_schema.tables WHERE table_name LIKE 'summary_table_%'`,
    { cache: false },
  )
  return result.toArray().map(row => ({ name: String(row.name), type: String(row.type) }))
}

/** The tables Mosaic pre-aggregated into, in its own schema, read uncached as above. */
async function preaggregatedTables() {
  const result = await usePageEngine().coordinator.query(
    `SELECT table_name AS name FROM information_schema.tables WHERE table_schema = 'mosaic'`,
    { cache: false },
  )
  return result.toArray().map(row => String(row.name))
}

/** The tables derived from loaded ones (`PageEngine.derive`), read uncached as above. */
async function derivedTables() {
  const result = await usePageEngine().coordinator.query(
    `SELECT table_name AS name FROM information_schema.tables WHERE table_name LIKE 'derived_table_%'`,
    { cache: false },
  )
  return result.toArray().map(row => String(row.name))
}

/**
 * Wait until a brush of `id` over 100 to 150 px has redrawn the rows' count
 * and `score`'s coloured layer, each answered from Mosaic's pre-aggregates.
 */
async function untilBrushed(w: VueWrapper) {
  await untilLoaded(w, '65 of 250 rows')
  const scoreTotal = sum(barHeights(w, 'score', 'total'))
  await vi.waitFor(() => expect(sum(barHeights(w, 'score', 'filtered')) / scoreTotal).toBeCloseTo(65 / 250, 1), { timeout: 10_000 })
}

/** The text of every cell of the rendered body rows. */
function bodyRows(w: VueWrapper) {
  return w.findAll('tbody tr')
    .map(tr => tr.findAll('td').map(td => td.text()))
    .filter(cells => cells.length > 1)
}

/** The title of every column, as its header shows it. */
function columnTitles(w: VueWrapper) {
  return w.findAll('thead th').map(th => th.find('span').text())
}

/** The column summary in the header of `column`, if it has one. */
function summaryOf(w: VueWrapper, column: string) {
  const index = columnTitles(w).indexOf(column)
  expect(index).toBeGreaterThanOrEqual(0)
  return w.findAll('thead th')[index]!.find('figure')
}

/**
 * The height of each bar of one layer of a histogram: its column's total, or
 * the rows the filters leave, or those under a brush. Its bins only: the ∅ bar is drawn apart (#283).
 */
function barHeights(w: VueWrapper, column: string, layer: 'total' | 'filtered' | 'brushed') {
  return summaryOf(w, column).find('svg').findAll(`[data-layer="${layer}"] rect`).map(rect => Number(rect.attributes('height')))
}

function sum(values: number[]) {
  return values.reduce((a, b) => a + b, 0)
}

/** Send a pointer event to the histogram of `column`, `x` px from its left edge. */
async function point(w: VueWrapper, column: string, type: 'pointerenter' | 'pointerdown' | 'pointermove' | 'pointerup' | 'pointerleave', x: number) {
  summaryOf(w, column).find('svg').element.dispatchEvent(new PointerEvent(type, { clientX: x, bubbles: true, pointerId: 1 }))
  await nextTick()
}

/** Drag across the histogram of `column` from `from` to `to` px. */
async function drag(w: VueWrapper, column: string, from: number, to: number) {
  await point(w, column, 'pointerdown', from)
  await point(w, column, 'pointermove', (from + to) / 2)
  await point(w, column, 'pointermove', to)
  await point(w, column, 'pointerup', to)
}

/** Wait until the histograms have drawn both their layers. */
async function untilSummarised(w: VueWrapper) {
  await vi.waitFor(() => {
    expect(barHeights(w, 'id', 'total').length).toBeGreaterThan(0)
    expect(barHeights(w, 'score', 'filtered').length).toBeGreaterThan(0)
  }, { timeout: 15_000 })
}

async function untilLoaded(w: VueWrapper, rowCount = '250 rows') {
  await vi.waitFor(() => {
    expect(w.text()).toContain(rowCount)
    expect(bodyRows(w).length).toBeGreaterThan(0)
  }, { timeout: 15_000 })
}

// Each test boots a table in a real DuckDB, which takes a few seconds.
describe('summaryTable', { timeout: 30_000 }, () => {
  it('shows a CSV file\'s row count and first rows', async () => {
    const w = await mountTable('systems.csv')
    await untilLoaded(w)

    expect(columnTitles(w)).toEqual(['id', 'system', 'score', 'complete'])
    expect(bodyRows(w).slice(0, 3)).toEqual([
      ['1', 'Gabija', '7.3', 'false'],
      ['2', 'Zorya', '14.6', 'false'],
      ['3', 'Lamassu', '21.9', 'true'],
    ])
    expect(signed).toEqual(['analysis_files/systems.csv'])
    expect(downloads).toEqual([signedUrl('systems.csv')])
  })
  it('splits a TSV file on tabs', async () => {
    const w = await mountTable('systems.tsv')
    await untilLoaded(w)

    expect(columnTitles(w)).toEqual(['id', 'system', 'score', 'complete'])
    expect(bodyRows(w)[0]).toEqual(['1', 'Gabija', '7.3', 'false'])
    expect(downloads).toEqual([signedUrl('systems.tsv')])
  })

  it('reads a Parquet file in place, without downloading it', async () => {
    const w = await mountTable('systems.parquet')
    await untilLoaded(w)

    expect(columnTitles(w)).toEqual(['id', 'system', 'score', 'complete'])
    expect(bodyRows(w).slice(0, 3)).toEqual([
      ['1', 'Gabija', '7.3', 'false'],
      ['2', 'Zorya', '14.6', 'false'],
      ['3', 'Lamassu', '21.9', 'true'],
    ])
    expect(signed).toEqual(['analysis_files/systems.parquet'])
    expect(downloads).toEqual([])
    // Attached as a view over the file, not copied into a table.
    expect((await loadedTables()).map(table => table.type)).toEqual(['VIEW'])
  })

  it('reads a source in the format it declares', async () => {
    const w = await mountTable('dataset_42.dat', 'parquet')
    await untilLoaded(w)

    expect(bodyRows(w)[0]).toEqual(['1', 'Gabija', '7.3', 'false'])
  })

  it('shows the new file when the source changes while the first still loads', async () => {
    let release!: () => void
    signingHeld = new Promise(resolve => (release = resolve))
    const w = await mountTable('systems.csv')
    await w.setProps({ source: { bucket: 'analysis_files', path: 'systems.parquet' } })
    signingHeld = undefined
    release()
    await untilLoaded(w)

    expect(w.text()).not.toContain('could not be loaded')
    expect(signed).toEqual(['analysis_files/systems.csv', 'analysis_files/systems.parquet'])
    // The CSV, overtaken once signed, is never downloaded.
    expect(downloads).toEqual([])
    expect(bodyRows(w)[0]).toEqual(['1', 'Gabija', '7.3', 'false'])
  })

  it('leaves a file overtaken mid-download unconnected', async () => {
    const logged = vi.spyOn(log, 'error')
    let release!: () => void
    downloadHeld = new Promise(resolve => (release = resolve))
    const w = await mountTable('systems.csv')
    await vi.waitFor(() => expect(downloads).toEqual([signedUrl('systems.csv')]))
    await w.setProps({ source: { bucket: 'analysis_files', path: 'others.csv' } })
    downloadHeld = undefined
    release()
    await untilLoaded(w, '3 rows')

    expect(bodyRows(w)[0]).toEqual(['1', 'Wadjet', '1.5', 'true'])
    // Nothing queries the overtaken file's table, dropped once loaded: a
    // query left connected to it fails, and the failure is logged.
    await untilSummarised(w)
    await drag(w, 'id', 0, 100)
    await untilLoaded(w, '2 of 3 rows')
    await usePageEngine().coordinator.query('SELECT 1', { cache: false })
    expect(logged).not.toHaveBeenCalled()
    logged.mockRestore()
  })

  it('shows the new file\'s rows when a loaded table changes source', async () => {
    const w = await mountTable('systems.csv')
    await untilLoaded(w)
    await w.setProps({ source: { bucket: 'analysis_files', path: 'others.csv' } })
    await untilLoaded(w, '3 rows')

    expect(bodyRows(w)).toEqual([
      ['1', 'Wadjet', '1.5', 'true'],
      ['2', 'Druantia', '2.5', 'false'],
      ['3', 'Shedu', '3.5', 'true'],
    ])
  })

  it('drops a brushed range with the file it was drawn on', async () => {
    const w = await mountTable('systems.csv')
    await untilLoaded(w)
    await untilSummarised(w)
    await drag(w, 'id', 100, 150)
    await untilLoaded(w, '65 of 250 rows')

    await w.setProps({ source: { bucket: 'analysis_files', path: 'others.csv' } })

    await vi.waitFor(() => expect(bodyRows(w)).toHaveLength(3), { timeout: 15_000 })
    expect(w.text()).toContain('3 rows')
    expect(w.text()).not.toContain('of 3 rows')
  })

  it('loads a new source under a new table name', async () => {
    const w = await mountTable('systems.csv')
    await untilLoaded(w)
    const [first] = await loadedTables()

    await w.setProps({ source: { bucket: 'analysis_files', path: 'others.csv' } })
    await untilLoaded(w, '3 rows')

    // Nothing Mosaic pre-aggregated or cached for the first file, by SQL
    // naming its table, can answer for the second.
    await vi.waitFor(async () => expect(await loadedTables()).toHaveLength(1))
    const [second] = await loadedTables()
    expect(second!.name).not.toBe(first!.name)
  })

  it('logs nothing when the source changes while its summaries are still read', async () => {
    const logged = vi.spyOn(log, 'error')
    const w = await mountTable('systems.csv')
    // The columns are known, so the histograms are reading their range.
    await vi.waitFor(() => expect(columnTitles(w)).toContain('id'), { timeout: 15_000 })

    await w.setProps({ source: { bucket: 'analysis_files', path: 'others.csv' } })
    await untilLoaded(w, '3 rows')
    await untilSummarised(w)
    await usePageEngine().coordinator.query('SELECT 1', { cache: false })

    expect(logged).not.toHaveBeenCalled()
    logged.mockRestore()
  })

  it('does not load again when its parent renders the same source afresh', async () => {
    const tick = ref(0)
    const Parent = defineComponent(() => () => h('div', [
      h('span', tick.value),
      h(SummaryTable, { source: { bucket: 'analysis_files', path: 'systems.csv' } }),
    ]))
    wrapper = await mountSuspended(Parent)
    await untilLoaded(wrapper)
    tick.value++
    await nextTick()
    await nextTick()

    expect(signed).toEqual(['analysis_files/systems.csv'])
    expect(downloads).toEqual([signedUrl('systems.csv')])
    expect(wrapper.text()).toContain('250 rows')
  })

  it('drops its table when it unmounts', async () => {
    const w = await mountTable('systems.csv')
    await untilLoaded(w)
    expect(await loadedTables()).toHaveLength(1)
    // A brush on id has Mosaic pre-aggregate, into tables of its own, what
    // it redraws. How many is Mosaic's business: the test asks only that
    // some exist, then that none are left (#278 allows this much).
    await untilSummarised(w)
    await point(w, 'id', 'pointerenter', 100)
    await drag(w, 'id', 100, 150)
    await untilBrushed(w)
    expect(await preaggregatedTables()).not.toEqual([])
    w.unmount()
    wrapper = undefined

    // Dropped after the queries the unmount sets off.
    await vi.waitFor(async () => expect(await preaggregatedTables()).toEqual([]), { timeout: 10_000 })

    await vi.waitFor(async () => expect(await loadedTables()).toEqual([]))
  })

  it('drops the values its category summaries read with its table', async () => {
    const w = await mountTable('systems.csv')
    await untilLoaded(w)
    // `system` and `complete` each read their values into a table of their own.
    await vi.waitFor(async () => expect(await derivedTables()).toHaveLength(2), { timeout: 10_000 })
    await vi.waitFor(() => expect(summaryOf(w, 'system').find('[data-layer="total"] rect').exists()).toBe(true), { timeout: 10_000 })

    w.unmount()
    wrapper = undefined

    await vi.waitFor(async () => expect(await derivedTables()).toEqual([]), { timeout: 10_000 })
  })

  it('says why when Storage refuses to sign, without the URL\'s token', async () => {
    const logged = vi.spyOn(log, 'error').mockImplementation(() => {})
    signingRefusal = 'Cannot reach http://storage.test/object/sign/x?token=secret-jwt'
    const w = await mountTable('systems.csv')

    await vi.waitFor(() => expect(w.text()).toContain('The table could not be loaded'))
    expect(w.text()).toContain('Cannot reach http://storage.test/object/sign/x?[redacted]')
    expect(w.text()).not.toContain('secret-jwt')
    expect(logged).toHaveBeenCalledOnce()
    expect(logged.mock.calls[0]![0]).toMatchObject({
      action: 'summary_table:load_failed',
      error: 'Cannot reach http://storage.test/object/sign/x?[redacted]',
    })
    logged.mockRestore()
  })

  it('shows the new file when an overtaken load fails', async () => {
    let release!: () => void
    downloadHeld = new Promise(resolve => (release = resolve))
    const w = await mountTable('missing.csv')
    await vi.waitFor(() => expect(downloads).toEqual([signedUrl('missing.csv')]))
    await w.setProps({ source: { bucket: 'analysis_files', path: 'others.csv' } })
    downloadHeld = undefined
    release()
    await untilLoaded(w, '3 rows')

    expect(w.text()).not.toContain('could not be loaded')
  })

  it('says why when the download fails', async () => {
    const w = await mountTable('missing.csv')

    await vi.waitFor(() => expect(w.text()).toContain('The table could not be loaded'))
    expect(w.text()).toContain('Download failed: 404 Not Found')
  })

  it('fetches further rows as the reader scrolls', async () => {
    const w = await mountTable('systems.csv')
    await untilLoaded(w)
    const ids = () => bodyRows(w).map(cells => Number(cells[0]))

    expect(ids()).toContain(1)
    expect(Math.max(...ids())).toBeLessThanOrEqual(100)

    // Scroll to the last rows of the first page: the second page follows.
    await scrollToRow(w, 95)
    await vi.waitFor(() => expect(ids()).toContain(105), { timeout: 10_000 })

    // And to the end of the second: the last 50 rows follow.
    await scrollToRow(w, 195)
    await vi.waitFor(() => expect(ids()).toContain(205), { timeout: 10_000 })
    await scrollToRow(w, 240)
    await vi.waitFor(() => expect(ids()).toContain(250), { timeout: 10_000 })
    expect(new Set(ids()).size).toBe(ids().length)
  })

  it('shows the first row the filters leave when they change, wherever the reader had scrolled to', async () => {
    const w = await mountTable('systems.csv')
    await untilLoaded(w)
    await untilSummarised(w)
    const ids = () => bodyRows(w).map(cells => Number(cells[0]))
    await scrollToRow(w, 95)
    await vi.waitFor(() => expect(ids()).toContain(105), { timeout: 10_000 })
    await scrollToRow(w, 150)
    const root = w.find('table').element.closest<HTMLElement>('[data-slot="root"]')!
    expect(root.scrollTop).toBe(150 * ROW_HEIGHT)

    // Ids 127 to 191: left scrolled to row 150, the view would show the
    // last of the 65 rows, and fetch every page on its way there.
    await drag(w, 'id', 100, 150)
    await untilLoaded(w, '65 of 250 rows')
    expect(root.scrollTop).toBe(0)
    root.dispatchEvent(new Event('scroll'))
    await vi.waitFor(() => expect(ids()[0]).toBe(127), { timeout: 10_000 })
  })
})

/** Scroll the table's own scroll root so that row `index` (from 0) is at the top. */
async function scrollToRow(w: VueWrapper, index: number) {
  // The table's root, not the search box's, which is a `root` slot too.
  const root = w.find('table').element.closest<HTMLElement>('[data-slot="root"]')!
  root.scrollTop = index * ROW_HEIGHT
  root.dispatchEvent(new Event('scroll'))
  await nextTick()
}

// `id` runs from 1 to 250: 18 bins of 14 ids span 1 to 253, so a pixel of the
// 200 px chart is 1.26 ids, and x px is id 1 + 1.26x (x = 100 is id 127, 150 is
// 190). A brush filters by whole pixels, the resolution Mosaic pre-aggregates
// at: brushing ids 127 to 190 keeps 127 to 191, since 191 falls in 190's pixel
// (150). `score` runs from 0.1 to 99.4 and is not ordered by id.
describe('column summaries', { timeout: 30_000 }, () => {
  it('draws a histogram captioned with its range over each column of numbers, and none over categories', async () => {
    const w = await mountTable('systems.csv')
    await untilLoaded(w)
    await untilSummarised(w)

    expect(summaryOf(w, 'id').find('figcaption').text()).toBe('1 to 250')
    expect(summaryOf(w, 'score').find('figcaption').text()).toBe('0.1 to 99.4')
    expect(summaryOf(w, 'id').attributes('data-summary')).toBe('histogram')
    // Text and booleans are categories (#283).
    await vi.waitFor(() => {
      expect(summaryOf(w, 'system').attributes('data-summary')).toBe('categories')
      expect(summaryOf(w, 'complete').attributes('data-summary')).toBe('categories')
    }, { timeout: 10_000 })
    // Unfiltered, the coloured layer covers the grey total exactly.
    expect(barHeights(w, 'score', 'filtered')).toEqual(barHeights(w, 'score', 'total'))
  })

  it('narrows the other columns\' coloured layer to a brushed range, never its own', async () => {
    const w = await mountTable('systems.csv')
    await untilLoaded(w)
    await untilSummarised(w)
    const idTotal = barHeights(w, 'id', 'total')
    const scoreTotal = barHeights(w, 'score', 'total')

    await drag(w, 'id', 100, 150)
    await untilLoaded(w, '65 of 250 rows')

    // 65 of 250 rows are left, so the coloured layer holds about a quarter of
    // the total. Waited for: the drag passed through a narrower range first.
    await vi.waitFor(() => expect(sum(barHeights(w, 'score', 'filtered')) / sum(scoreTotal)).toBeCloseTo(65 / 250, 1), { timeout: 10_000 })
    expect(barHeights(w, 'score', 'total')).toEqual(scoreTotal)
    expect(barHeights(w, 'id', 'total')).toEqual(idTotal)
    expect(barHeights(w, 'id', 'filtered')).toEqual(idTotal)
  })

  // A column's own filter never narrows its own bars, so a brush over them in
  // their colour would not show (#300): the bars outside it are dimmed, and
  // those under it are drawn again in full, clipped to it.
  it('shows a brushed range on its own bars by dimming the bars outside it', async () => {
    const w = await mountTable('systems.csv')
    await untilLoaded(w)
    await untilSummarised(w)
    const svgOf = (column: string) => summaryOf(w, column).find('svg')
    const clipOf = (column: string) => svgOf(column).find('[data-layer="brushed"]').attributes('clip-path')!.match(/^url\(#(.+)\)$/)![1]!
    expect(svgOf('id').find('[data-layer="filtered"]').classes()).not.toContain('opacity-30')
    expect(svgOf('id').find('[data-layer="brushed"]').exists()).toBe(false)

    // A brush on score first, so that id's coloured layer is narrower than
    // its total: the bars under id's brush are the rows the filters leave.
    await drag(w, 'score', 0, 100)
    await vi.waitFor(() => expect(barHeights(w, 'id', 'filtered')).not.toEqual(barHeights(w, 'id', 'total')), { timeout: 10_000 })
    await drag(w, 'id', 100, 150)

    await vi.waitFor(() => {
      expect(svgOf('id').find('[data-layer="filtered"]').classes()).toContain('opacity-30')
      expect(barHeights(w, 'id', 'brushed')).toEqual(barHeights(w, 'id', 'filtered'))
    }, { timeout: 10_000 })
    expect(barHeights(w, 'id', 'brushed')).not.toEqual(barHeights(w, 'id', 'total'))
    // The clip spans the brush, the chart's whole height.
    const clip = svgOf('id').find(`clipPath[id="${clipOf('id')}"] rect`)
    expect([clip.attributes('x'), clip.attributes('width'), clip.attributes('y'), clip.attributes('height')].map(Number)).toEqual([100, 50, 0, 48])
    // Each histogram clips to its own brush: an id names one element.
    expect(clipOf('id')).not.toBe(clipOf('score'))
    for (const column of ['id', 'score'])
      expect(w.findAll(`[id="${clipOf(column)}"]`)).toHaveLength(1)

    // A click outside it clears the brush, and the bars are drawn as before.
    await point(w, 'id', 'pointerdown', 20)
    await point(w, 'id', 'pointerup', 20)
    await vi.waitFor(() => expect(svgOf('id').find('[data-layer="brushed"]').exists()).toBe(false), { timeout: 10_000 })
    expect(svgOf('id').find('[data-layer="filtered"]').classes()).not.toContain('opacity-30')
  })

  it('narrows the rows to a brushed range, listing exactly the rows it counts', async () => {
    const w = await mountTable('systems.csv')
    await untilLoaded(w)
    await untilSummarised(w)

    await drag(w, 'id', 100, 150)

    await untilLoaded(w, '65 of 250 rows')
    // The table draws only the rows in view: scroll through them all.
    const listed = new Set<number>()
    const collect = () => bodyRows(w).forEach(cells => listed.add(Number(cells[0])))
    await vi.waitFor(() => expect(bodyRows(w)[0]?.[0]).toBe('127'), { timeout: 10_000 })
    for (const row of [0, 10, 20, 30, 40, 50, 60]) {
      await scrollToRow(w, row)
      collect()
    }
    await vi.waitFor(() => {
      collect()
      expect(listed.has(191)).toBe(true)
    })
    expect(listed.size).toBe(65)
    expect(Math.min(...listed)).toBe(127)
    expect(Math.max(...listed)).toBe(191)
  })

  it('moves and resizes a brushed range', async () => {
    const w = await mountTable('systems.csv')
    await untilLoaded(w)
    await untilSummarised(w)
    await drag(w, 'id', 100, 150)
    await untilLoaded(w, '65 of 250 rows')

    // Dragged from inside, the range moves: 150 to 200 px is ids 190 to 250.
    await drag(w, 'id', 125, 175)
    await untilLoaded(w, '61 of 250 rows')

    // Dragged by its left edge, it is resized: 175 to 200 px is ids 221.5 to
    // 253, which covers part of 221's bar, so 221 to 250.
    await drag(w, 'id', 150, 175)
    await untilLoaded(w, '30 of 250 rows')
  })

  it('resizes a brushed range by its right edge', async () => {
    const w = await mountTable('systems.csv')
    await untilLoaded(w)
    await untilSummarised(w)
    await drag(w, 'id', 100, 150)
    await untilLoaded(w, '65 of 250 rows')

    // 100 to 180 px is ids 127 to 227.8: 127 to 227.
    await drag(w, 'id', 150, 180)
    await untilLoaded(w, '101 of 250 rows')
  })

  // Since #300 a brush is drawn by dimming the bars outside it, so nothing
  // showed that its edges can be dragged (#319).
  it('draws a brushed range\'s edges, where a drag resizes it', async () => {
    const w = await mountTable('systems.csv')
    await untilLoaded(w)
    await untilSummarised(w)
    const svg = () => summaryOf(w, 'id').find('svg')
    expect(svg().findAll('[data-edge]')).toHaveLength(0)

    await drag(w, 'id', 100, 150)
    await untilLoaded(w, '65 of 250 rows')

    // A 2 px line in the text colour at each end, which shows over full and
    // dimmed bars, light or dark.
    const lines = svg().findAll('line[data-edge]')
    expect(lines.map(line => [line.attributes('data-edge'), Number(line.attributes('x1')), Number(line.attributes('x2'))]))
      .toEqual([['left', 100, 100], ['right', 150, 150]])
    for (const line of lines) {
      expect([line.attributes('y1'), line.attributes('y2'), line.attributes('stroke-width')].map(Number)).toEqual([0, 48, 2])
      expect(line.classes()).toContain('stroke-(--ui-text)')
    }
    // Over each, an 8 px strip shows the resize cursor: the zone a drag
    // resizes from. The rest of the brush shows the move cursor.
    const strips = svg().findAll('rect[data-edge]')
    expect(strips.map(strip => [strip.attributes('data-edge'), Number(strip.attributes('x')), Number(strip.attributes('width'))]))
      .toEqual([['left', 96, 8], ['right', 146, 8]])
    const brushRect = svg().find('rect.cursor-move')
    expect(brushRect.attributes('x')).toBe('100')
    for (const strip of strips) {
      // Full height, painted so it takes the pointer (`fill-none` would not),
      // and over the brush, whose move cursor would otherwise cover its
      // inner half.
      expect([strip.attributes('y'), strip.attributes('height')].map(Number)).toEqual([0, 48])
      expect(strip.classes()).toEqual(expect.arrayContaining(['cursor-ew-resize', 'fill-transparent']))
      expect(brushRect.element.compareDocumentPosition(strip.element) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    }
    const edgesAt = () => svg().findAll('line[data-edge]').map(line => Number(line.attributes('x1')))

    // A drag that starts at a strip's outer end resizes, where a new brush
    // would span 96 to 104 px, or 154 to 170.
    await drag(w, 'id', 96, 104)
    await vi.waitFor(() => expect(edgesAt()).toEqual([104, 150]), { timeout: 15_000 })
    await drag(w, 'id', 154, 170)
    await vi.waitFor(() => expect(edgesAt()).toEqual([104, 170]), { timeout: 15_000 })

    // At the chart's ends, a line is drawn a pixel in, whole: the chart
    // clips what is past its edge.
    await drag(w, 'id', 170, 230)
    await vi.waitFor(() => expect(edgesAt()).toEqual([104, 199]), { timeout: 15_000 })
    await drag(w, 'id', 104, -20)
    await vi.waitFor(() => expect(edgesAt()).toEqual([1, 199]), { timeout: 15_000 })
    // The lines take no pointer: the cursor is the brush's or a strip's.
    for (const line of svg().findAll('line[data-edge]'))
      expect(line.classes()).toContain('pointer-events-none')
  })

  // A brush too narrow to hold both edge zones apart, 3 edge zones or less,
  // only moves (#319).
  it('draws a narrow brush\'s edges, with no resize strip', async () => {
    const w = await mountTable('systems.csv')
    await untilLoaded(w)
    await untilSummarised(w)
    await drag(w, 'id', 100, 112)
    await vi.waitFor(() => expect(w.text()).toMatch(/\d+ of 250 rows/), { timeout: 15_000 })

    const svg = () => summaryOf(w, 'id').find('svg')
    const edgesAt = () => svg().findAll('line[data-edge]').map(line => Number(line.attributes('x1')))
    expect(edgesAt()).toEqual([100, 112])
    expect(svg().findAll('rect[data-edge]')).toHaveLength(0)
    // A press up to an edge zone outside it moves it, so the move cursor
    // shows there too, over the lines, not the chart's crosshair.
    const zone = svg().find('rect[data-zone="move"]')
    expect([zone.attributes('x'), zone.attributes('width'), zone.attributes('y'), zone.attributes('height')].map(Number)).toEqual([96, 20, 0, 48])
    expect(zone.classes()).toEqual(expect.arrayContaining(['cursor-move', 'fill-transparent']))
    for (const line of svg().findAll('line[data-edge]'))
      expect(line.element.compareDocumentPosition(zone.element) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    await drag(w, 'id', 97, 107)
    await vi.waitFor(() => expect(edgesAt()).toEqual([110, 122]), { timeout: 15_000 })
  })

  it('keeps a moved range inside the chart', async () => {
    const w = await mountTable('systems.csv')
    await untilLoaded(w)
    await untilSummarised(w)
    await drag(w, 'id', 100, 150)
    await untilLoaded(w, '65 of 250 rows')

    // Dragged 105 px right, it stops at the right edge: 150 to 200 px, ids 190 to 250.
    await drag(w, 'id', 125, 230)
    await untilLoaded(w, '61 of 250 rows')
  })

  it('draws a new range after a drag that ends where it began', async () => {
    const w = await mountTable('systems.csv')
    await untilLoaded(w)
    await untilSummarised(w)
    await point(w, 'id', 'pointerdown', 100)
    await point(w, 'id', 'pointermove', 150)
    await point(w, 'id', 'pointermove', 100)
    await point(w, 'id', 'pointerup', 100)
    await vi.waitFor(() => expect(w.text()).not.toContain('of 250 rows'), { timeout: 10_000 })

    // Within 4 px of where the first drag began: 102 to 160 px is ids 129.5 to 202.6.
    await drag(w, 'id', 102, 160)
    await untilLoaded(w, '74 of 250 rows')
  })

  it('shows a bin\'s range, row count and share of the column on hover', async () => {
    const w = await mountTable('systems.csv')
    await untilLoaded(w)
    await untilSummarised(w)

    // The first bin holds ids 1 to 14.
    await point(w, 'id', 'pointermove', 5)
    expect(summaryOf(w, 'id').find('[role="tooltip"]').text()).toBe('1 to 14: 14 rows, 5.6 %')
    // A column of decimals is cut in 18 bins of (99.4 - 0.1) / 18, about 5.52.
    await point(w, 'score', 'pointermove', 5)
    expect(summaryOf(w, 'score').find('[role="tooltip"]').text()).toBe('0.1 to 5.62: 14 rows, 5.6 %')
    // The last bins end at each column's largest value: 250, past which
    // 239 + 14 would run, and 99.4, which falls in score's 18th bin.
    await point(w, 'id', 'pointermove', 195)
    expect(summaryOf(w, 'id').find('[role="tooltip"]').text()).toBe('239 to 250: 12 rows, 4.8 %')
    expect(barHeights(w, 'score', 'total')).toHaveLength(18)
    await point(w, 'score', 'pointermove', 195)
    expect(summaryOf(w, 'score').find('[role="tooltip"]').text()).toBe('93.88 to 99.4: 15 rows, 6 %')

    // With a filter on another column, the readout counts the rows it leaves.
    await drag(w, 'score', 0, 100)
    await vi.waitFor(() => expect(w.text()).toMatch(/\d+ of 250 rows/), { timeout: 10_000 })
    await point(w, 'id', 'pointermove', 5)
    // id's layer redraws apart from the count: wait for it too.
    await vi.waitFor(() => expect(summaryOf(w, 'id').find('[role="tooltip"]').text()).toMatch(/^1 to 14: \d+ of 14 rows, \d+(\.\d)? %$/), { timeout: 10_000 })

    await point(w, 'id', 'pointerleave', 5)
    expect(summaryOf(w, 'id').find('[role="tooltip"]').exists()).toBe(false)
  })

  // `edges.csv`: ids 1 to 5, a score with a NaN, and a constant 4.2 left blank in row 5.
  it('leaves NaN out of a column\'s range', async () => {
    const w = await mountTable('edges.csv')
    await untilLoaded(w, '5 rows')
    await vi.waitFor(() => expect(summaryOf(w, 'score').find('figcaption').text()).toBe('0.5 to 2.5'), { timeout: 10_000 })
  })

  it('brushes a column that holds NaN', async () => {
    const w = await mountTable('edges.csv')
    await untilLoaded(w, '5 rows')
    await vi.waitFor(() => expect(summaryOf(w, 'score').find('figcaption').text()).toBe('0.5 to 2.5'), { timeout: 10_000 })

    const logged = vi.spyOn(log, 'error')
    // The whole chart: every score but the NaN.
    await drag(w, 'score', 0, 200)
    await untilLoaded(w, '4 of 5 rows')
    // Not pre-aggregated, the brush still narrows the other summaries: id 2,
    // whose score is NaN, is left out of id's coloured layer.
    await vi.waitFor(() => expect(barHeights(w, 'id', 'filtered')).toEqual([48, 0, 48, 48, 48]), { timeout: 10_000 })
    // Mosaic cannot pre-aggregate by a column holding NaN, and is not asked to.
    expect(logged).not.toHaveBeenCalled()
    logged.mockRestore()
  })

  it('brushes a whole integer when the brush lies within its bin', async () => {
    const w = await mountTable('edges.csv')
    await untilLoaded(w, '5 rows')
    await vi.waitFor(() => expect(barHeights(w, 'id', 'total')).toHaveLength(5), { timeout: 10_000 })

    // Five bins of 40 px, one per id: the third holds 3 alone.
    await point(w, 'id', 'pointermove', 85)
    expect(summaryOf(w, 'id').find('[role="tooltip"]').text()).toBe('3: 1 row, 20 %')

    // 10 to 30 px lies within the bin of id 1.
    await drag(w, 'id', 10, 30)
    await untilLoaded(w, '1 of 5 rows')
  })

  it('brushes a column of one value wherever its single bin is brushed', async () => {
    const w = await mountTable('edges.csv')
    await untilLoaded(w, '5 rows')
    await vi.waitFor(() => expect(barHeights(w, 'constant', 'total')).toHaveLength(1), { timeout: 10_000 })

    await drag(w, 'constant', 50, 150)
    await untilLoaded(w, '4 of 5 rows')
  })

  it('moves a brush narrower than its edges', async () => {
    const w = await mountTable('systems.csv')
    await untilLoaded(w)
    await untilSummarised(w)
    // 100 to 105 px is ids 127 to 133.3.
    await drag(w, 'id', 100, 105)
    await untilLoaded(w, '7 of 250 rows')

    // Dragged from its middle, it moves by 50 px: ids 190 to 196.3.
    await drag(w, 'id', 102.5, 152.5)
    await untilLoaded(w, '7 of 250 rows')
    await vi.waitFor(() => expect(bodyRows(w)[0]?.[0]).toBe('190'), { timeout: 10_000 })
  })

  it('clears a brushed range on a click outside it', async () => {
    const w = await mountTable('systems.csv')
    await untilLoaded(w)
    await untilSummarised(w)
    const scoreTotal = barHeights(w, 'score', 'total')
    await drag(w, 'id', 100, 150)
    await untilLoaded(w, '65 of 250 rows')

    await point(w, 'id', 'pointerdown', 20)
    await point(w, 'id', 'pointerup', 20)

    await vi.waitFor(() => expect(w.text()).not.toContain('of 250 rows'), { timeout: 10_000 })
    expect(w.text()).toContain('250 rows')
    await vi.waitFor(() => expect(barHeights(w, 'score', 'filtered')).toEqual(scoreTotal), { timeout: 10_000 })
  })

  it('keeps a brushed range on a click inside it or on its edge', async () => {
    const w = await mountTable('systems.csv')
    await untilLoaded(w)
    await untilSummarised(w)
    await drag(w, 'id', 100, 150)
    await untilLoaded(w, '65 of 250 rows')

    for (const x of [125, 100, 150]) {
      await point(w, 'id', 'pointerdown', x)
      await point(w, 'id', 'pointerup', x)
    }
    // A query the clicks set off would have answered by now.
    await usePageEngine().coordinator.query('SELECT 1', { cache: false })
    await new Promise(resolve => setTimeout(resolve, 200))

    expect(w.text()).toContain('65 of 250 rows')
  })

  it('counts a failed pre-aggregated query as no failure of the table\'s, since Mosaic asks again', async () => {
    const w = await mountTable('systems.csv')
    await untilLoaded(w)
    await untilSummarised(w)
    const scoreTotal = barHeights(w, 'score', 'total')
    await point(w, 'id', 'pointerenter', 100)
    await drag(w, 'id', 100, 150)
    await untilBrushed(w)
    expect(await preaggregatedTables()).not.toEqual([])
    // Gone from under Mosaic, which answers the next move from them still:
    // its queries fail, and it sends the summaries' own in their place.
    await usePageEngine().coordinator.exec('DROP SCHEMA mosaic CASCADE')
    const logged = vi.spyOn(log, 'error').mockImplementation(() => {})

    await drag(w, 'id', 125, 175)

    await untilLoaded(w, '61 of 250 rows')
    await vi.waitFor(() => expect(sum(barHeights(w, 'score', 'filtered')) / sum(scoreTotal)).toBeCloseTo(61 / 250, 1), { timeout: 10_000 })
    const actions = logged.mock.calls.map(([event]) => (event as { action?: string }).action)
    expect(actions.length).toBeGreaterThan(0)
    expect(new Set(actions)).toEqual(new Set(['summary_table:mosaic_error']))
    logged.mockRestore()
  })

  it('pre-aggregates for a brush as soon as the pointer is over a histogram', async () => {
    const w = await mountTable('systems.csv')
    await untilLoaded(w)
    await untilSummarised(w)
    await vi.waitFor(async () => expect(await preaggregatedTables()).toEqual([]), { timeout: 10_000 })

    await point(w, 'id', 'pointerenter', 100)

    // Built before any brush, so the first move is answered from them.
    await vi.waitFor(async () => expect(await preaggregatedTables()).not.toEqual([]), { timeout: 10_000 })
    expect(w.text()).toContain('250 rows')
    expect(w.text()).not.toContain('of 250 rows')
  })

  it('keeps saying why a column has no summary once its other queries succeed', async () => {
    const logged = vi.spyOn(log, 'error').mockImplementation(() => {})
    const { coordinator } = usePageEngine()
    await coordinator.exec('CREATE OR REPLACE TABLE histogram_of_nothing AS SELECT range AS id FROM range(10)')
    // A column the table lacks: reading its range fails.
    const histogram = connectColumnHistogram({ coordinator, table: 'histogram_of_nothing', column: 'missing', type: 'BIGINT', selection: Selection.crossfilter() })
    wrapper = await mountSuspended(SummaryTableHistogram, { props: { histogram, column: 'missing' } })
    const w = wrapper
    await vi.waitFor(() => expect(w.text()).toContain('No summary:'), { timeout: 10_000 })
    // The query sent once preparing failed counts nothing, and succeeds.
    await coordinator.query('SELECT 1', { cache: false })
    await new Promise(resolve => setTimeout(resolve, 200))

    expect(w.text()).toMatch(/No summary: .*missing/)
    w.unmount()
    wrapper = undefined
    histogram.destroy()
    await coordinator.exec('DROP TABLE histogram_of_nothing')
    logged.mockRestore()
  })

  it('says when a drawn histogram cannot be filtered, and draws no stale filter', async () => {
    const logged = vi.spyOn(log, 'error').mockImplementation(() => {})
    const { coordinator } = usePageEngine()
    await coordinator.exec('CREATE OR REPLACE TABLE histogram_of_ten AS SELECT range AS id FROM range(10)')
    const selection = Selection.crossfilter()
    const histogram = connectColumnHistogram({ coordinator, table: 'histogram_of_ten', column: 'id', type: 'BIGINT', selection })
    wrapper = await mountSuspended(SummaryTableHistogram, { props: { histogram, column: 'id' } })
    const w = wrapper
    await vi.waitFor(() => expect(w.findAll('[data-layer="filtered"] rect')).toHaveLength(10), { timeout: 10_000 })
    const source = {}

    // Another summary's filter, whose query fails.
    selection.update({ source, value: 1, predicate: sql`error('filter refused')` } as never)

    await vi.waitFor(() => expect(w.text()).toContain('Not filtered: '), { timeout: 10_000 })
    expect(w.text()).toContain('filter refused')
    expect(w.findAll('[data-layer="filtered"] rect')).toHaveLength(0)
    expect(w.find('figcaption').text()).toBe('0 to 9')

    selection.update({ source, value: null, predicate: null } as never)

    await vi.waitFor(() => expect(w.findAll('[data-layer="filtered"] rect')).toHaveLength(10), { timeout: 10_000 })
    expect(w.text()).not.toContain('Not filtered')
    w.unmount()
    wrapper = undefined
    histogram.destroy()
    await coordinator.exec('DROP TABLE histogram_of_ten')
    logged.mockRestore()
  })
})

// Two summary tables share the page's engine: the second, over `systems.tsv`
// (the same rows as `systems.csv`), goes away or changes source while the
// first is brushed.
describe('two summary tables on one page', { timeout: 60_000 }, () => {
  async function mountPage() {
    const otherPath = ref<string>()
    otherPath.value = 'systems.tsv'
    const Page = defineComponent(() => () => h('div', [
      h(SummaryTable, { source: { bucket: 'analysis_files', path: 'systems.csv' } }),
      otherPath.value ? h(SummaryTable, { source: { bucket: 'analysis_files', path: otherPath.value } }) : null,
    ]))
    wrapper = await mountSuspended(Page)
    const [brushed, other] = wrapper.findAllComponents(SummaryTable)
    return { brushed: brushed!, other: other!, otherPath }
  }

  it.each([
    ['unmounts', undefined],
    ['changes source', 'others.csv'],
  ])('keeps the brush of one table when the other %s', async (_, nextPath) => {
    const { brushed, other, otherPath } = await mountPage()
    await untilLoaded(brushed)
    await untilLoaded(other)
    await untilSummarised(brushed)
    await untilSummarised(other)
    // Both brushed: Mosaic pre-aggregates what each brush redraws, into
    // tables of each table's own.
    await point(brushed, 'id', 'pointerenter', 100)
    await drag(brushed, 'id', 100, 150)
    await untilBrushed(brushed)
    const brushedTables = (await preaggregatedTables()).sort()
    expect(brushedTables).not.toEqual([])
    await point(other, 'id', 'pointerenter', 100)
    await drag(other, 'id', 100, 150)
    await untilBrushed(other)
    const bothTables = await preaggregatedTables()
    expect(bothTables).toEqual(expect.arrayContaining(brushedTables))
    expect(bothTables.length).toBeGreaterThan(brushedTables.length)

    const logged = vi.spyOn(log, 'error')
    otherPath.value = nextPath
    if (nextPath)
      await untilLoaded(other, '3 rows')

    // The other table's pre-aggregates go with it; the brushed table keeps
    // its own, so its next move is answered from them and not rebuilt.
    await vi.waitFor(async () => expect((await preaggregatedTables()).sort()).toEqual(brushedTables), { timeout: 10_000 })
    // Moved from 100 to 150 px to 150 to 200 px: ids 190 to 250.
    await drag(brushed, 'id', 125, 175)
    await untilLoaded(brushed, '61 of 250 rows')
    expect((await preaggregatedTables()).sort()).toEqual(brushedTables)
    expect(logged).not.toHaveBeenCalled()
    logged.mockRestore()
  })
})
