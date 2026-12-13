import type { VueWrapper } from '@vue/test-utils'
import type { SummaryTableSource } from '../../app/types/summaryTable'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { mockNuxtImport, mountSuspended } from '@nuxt/test-utils/runtime'
import { log } from 'evlog/client'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { nextTick } from 'vue'
import SummaryTable from '../../app/components/summary-table/SummaryTable.vue'
import { usePageEngine } from '../../app/composables/usePageEngine'
import { createNodeDuckDB } from '../nodeDuckDB'

/**
 * The column summaries of categories, and the empty cells of both kinds of
 * column (#283), in a summary table mounted over real files in a real DuckDB
 * (`test/nodeDuckDB.ts`). Storage is the only thing faked.
 *
 * `categories.csv`: 100 rows. `family` holds Thoeris 30 times, 19 more
 * values 3 times each, Bunzi, Detocs and Lit twice each (the tail), Azaca,
 * Ceres, Menshen and Pycsar once each (unique values), and 3 empty cells,
 * in that order by `id`.
 *
 * `empties.parquet`: 7 rows. `name` is NULL in row 2 and an empty string in
 * row 3, and holds the text `null`, `Other` and `∅` in rows 4 to 6; `score`
 * is NULL in row 2 and NaN in row 3; `complete` is NULL in row 2.
 *
 * `empties.tsv`, read as Galaxy types it (an integer, a text and a decimal
 * column): `score` is blank in row 2, `NA` in row 3 and `NaN` in row 4.
 *
 * `clashes.csv`: 39 rows whose columns are named like the summaries' own
 * query aliases. `segment` holds A01 to A19 twice each, then Zeta once (rows
 * 1 to 39 in that order): exactly 20 categories. `bin` is the row's `id`,
 * and `family` is Gabija in odd rows and Kiwa in even ones.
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

/** Each column summary is laid out 200 px wide from the left edge, so a pointer's `clientX` is its position in the chart. */
const layOut = Element.prototype.getBoundingClientRect
vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
  if (this.tagName.toLowerCase() === 'svg')
    return DOMRect.fromRect({ x: 0, y: 0, width: 200, height: 48 })
  return layOut.call(this)
})

beforeAll(async () => {
  usePageEngine({
    duckdb: await createNodeDuckDB({
      [signedUrl('empties.parquet')]: fixture('empties.parquet'),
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

/** `empties.tsv` read as a Galaxy tabular dataset typed `int`, `str`, `float`. */
function mountTypedEmpties() {
  return mountTable('empties.tsv', { layout: { headerRow: 'first', types: ['integer', 'text', 'decimal'] } })
}

function bodyRows(w: VueWrapper) {
  return w.findAll('tbody tr')
    .map(tr => tr.findAll('td').map(td => td.text()))
    .filter(cells => cells.length > 1)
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

/** The column summary in the header of `column`. */
function summaryOf(w: VueWrapper, column: string) {
  const index = columnTitles(w).indexOf(column)
  expect(index).toBeGreaterThanOrEqual(0)
  return w.findAll('thead th')[index]!.find('figure')
}

interface Segment {
  segment: string
  value?: string
  x: number
  width: number
}

/** The segments of one layer of a column of categories, left to right. */
function segments(w: VueWrapper, column: string, layer: 'total' | 'filtered'): Segment[] {
  return summaryOf(w, column).findAll(`[data-layer="${layer}"] rect`).map(rect => ({
    segment: rect.attributes('data-segment')!,
    value: rect.attributes('data-value'),
    x: Number(rect.attributes('x')),
    width: Number(rect.attributes('width')),
  }))
}

/** Wait until the column summary of `column` has drawn its total. */
async function untilSegmented(w: VueWrapper, column: string) {
  await vi.waitFor(() => expect(segments(w, column, 'total').length).toBeGreaterThan(0), { timeout: 15_000 })
}

describe('column summaries of categories', { timeout: 30_000 }, () => {
  it('draws the 20 most frequent values, the tail, the unique values and ∅, in that order', async () => {
    const w = await mountTable('categories.csv')
    await untilLoaded(w, '100 rows')
    await untilSegmented(w, 'family')

    const drawn = segments(w, 'family', 'total')
    expect(drawn.map(s => s.value ?? s.segment)).toEqual([
      'Thoeris',
      'Avs',
      'Dodola',
      'Druantia',
      'Dsr',
      'Gabija',
      'Hachiman',
      'Kiwa',
      'Lamassu',
      'Mokosh',
      'Nhi',
      'Olokun',
      'Paris',
      'Retron',
      'Septu',
      'Shedu',
      'Uzume',
      'Viperin',
      'Wadjet',
      'Zorya',
      'tail',
      'unique',
      'empty',
    ])
    // Side by side across the chart, a hairline apart, wider for more rows.
    expect(drawn[0]!.x).toBe(0)
    for (const [index, segment] of drawn.slice(1).entries()) {
      const end = drawn[index]!.x + drawn[index]!.width
      expect(segment.x - end).toBeGreaterThanOrEqual(0)
      expect(segment.x - end).toBeLessThan(1)
    }
    expect(200 - (drawn.at(-1)!.x + drawn.at(-1)!.width)).toBeLessThan(1)
    expect(drawn[0]!.width).toBeGreaterThan(5 * drawn[1]!.width)
    // 27 categories: 20 labelled, 3 in the tail and 4 unique.
    expect(summaryOf(w, 'family').find('figcaption').text()).toBe('27 categories')
  })

  it('reads out each segment, and each value inside the tail, with its rows and share', async () => {
    const w = await mountTable('categories.csv')
    await untilLoaded(w, '100 rows')
    await untilSegmented(w, 'family')

    expect(await readoutAt(w, 'family', middleOf(w, 'family', 'Thoeris'))).toBe('Thoeris: 30 rows, 30 %')
    expect(await readoutAt(w, 'family', middleOf(w, 'family', 'unique'))).toBe('4 unique values: 4 rows, 4 %')
    expect(await readoutAt(w, 'family', middleOf(w, 'family', 'empty'))).toBe('Empty: 3 rows, 3 %')
    // The tail holds Bunzi, Detocs and Lit, two rows each, side by side.
    expect(await readoutAt(w, 'family', insideTail(w, 'family', 1 / 6))).toBe('Bunzi: 2 rows, 2 %')
    expect(await readoutAt(w, 'family', insideTail(w, 'family', 3 / 6))).toBe('Detocs: 2 rows, 2 %')
    expect(await readoutAt(w, 'family', insideTail(w, 'family', 5 / 6))).toBe('Lit: 2 rows, 2 %')

    await pointAt(w, 'family', 'pointerleave', 0)
    expect(summaryOf(w, 'family').find('[role="tooltip"]').exists()).toBe(false)
  })

  // By `id`: Thoeris is 1 to 30, Detocs 90 and 91, the empty cells 98 to 100.
  it.each([
    ['a segment', (w: VueWrapper) => middleOf(w, 'family', 'Thoeris'), 30, ['1', '2', '3']],
    ['a value inside the tail', (w: VueWrapper) => insideTail(w, 'family', 3 / 6), 2, ['90', '91']],
    ['∅', (w: VueWrapper) => middleOf(w, 'family', 'empty'), 3, ['98', '99', '100']],
  ])('narrows the rows and the other summaries to %s picked, and drops the filter when picked again', async (_, at, left, firstIds) => {
    const w = await mountTable('categories.csv')
    await untilLoaded(w, '100 rows')
    await untilSegmented(w, 'family')
    await untilHistogram(w, 'id')
    const familyTotal = segments(w, 'family', 'total')
    const idTotal = barHeights(w, 'id', 'total')

    await pointAt(w, 'family', 'click', at(w))

    await untilLoaded(w, `${left} of 100 rows`)
    await vi.waitFor(() => expect(bodyRows(w).map(cells => cells[0]).slice(0, firstIds.length)).toEqual(firstIds), { timeout: 10_000 })
    // The other summary's coloured layer holds the rows left, in proportion.
    await vi.waitFor(() => expect(sum(barHeights(w, 'id', 'filtered')) / sum(idTotal)).toBeCloseTo(left / 100, 1), { timeout: 10_000 })
    // Its own is never narrowed by its own filter.
    expect(segments(w, 'family', 'filtered').map(s => s.width)).toEqual(familyTotal.map(s => s.width))

    await pointAt(w, 'family', 'click', at(w))

    await vi.waitFor(() => expect(w.text()).not.toContain('of 100 rows'), { timeout: 10_000 })
    await vi.waitFor(() => expect(barHeights(w, 'id', 'filtered')).toEqual(idTotal), { timeout: 10_000 })
  })
})

describe('a pick and pre-aggregation', { timeout: 30_000 }, () => {
  // On a wide table, building one pre-aggregate per summary took longer than
  // the filtered queries it saves, and held every other query back (#304).
  it('redraws the other summaries without pre-aggregating', async () => {
    const w = await mountTable('categories.csv')
    await untilLoaded(w, '100 rows')
    await untilSegmented(w, 'family')
    await untilHistogram(w, 'id')
    const idTotal = sum(barHeights(w, 'id', 'total'))
    const before = await preaggregatedTables()

    await pointAt(w, 'family', 'click', middleOf(w, 'family', 'Thoeris'))

    await untilLoaded(w, '30 of 100 rows')
    await vi.waitFor(() => expect(sum(barHeights(w, 'id', 'filtered')) / idTotal).toBeCloseTo(30 / 100, 1), { timeout: 10_000 })
    expect(await preaggregatedTables()).toEqual(before)
    // The control: a brush still pre-aggregates.
    await brush(w, 'id', 0, 100)
    await vi.waitFor(async () => expect((await preaggregatedTables()).length).toBeGreaterThan(before.length), { timeout: 10_000 })
  })

  // Avs is ids 31 to 33. Brushed from 0 to 100 px, `id` keeps 1 to 52; from
  // 150 to 190 px, ids past 70, so none of Avs.
  it('counts a pick made after a brush in what that brush filters next', async () => {
    const w = await mountTable('categories.csv')
    await untilLoaded(w, '100 rows')
    await untilSegmented(w, 'family')
    await untilHistogram(w, 'id')
    await brush(w, 'id', 0, 100)
    await untilLoaded(w, '52 of 100 rows')
    await pointAt(w, 'family', 'click', middleOf(w, 'family', 'Avs'))
    await untilLoaded(w, '3 of 100 rows')

    // Tables pre-aggregated for the first brush, before the pick, would
    // count the second brush's rows of every family.
    await brush(w, 'id', 150, 190)

    await vi.waitFor(() => expect(w.text()).toMatch(/(?<![\d,])0 of 100 rows/), { timeout: 10_000 })
    expect(bodyRows(w)).toEqual([])
  })

  // Clearing a pick is a point clause too, with no filter: the tables built
  // for the second brush, filtered to Avs, must not answer the next one (R1).
  it('counts every family in a brush moved after the pick is cleared', async () => {
    const w = await mountTable('categories.csv')
    await untilLoaded(w, '100 rows')
    await untilSegmented(w, 'family')
    await untilHistogram(w, 'id')
    await brush(w, 'id', 0, 100)
    await untilLoaded(w, '52 of 100 rows')
    await pointAt(w, 'family', 'click', middleOf(w, 'family', 'Avs'))
    await untilLoaded(w, '3 of 100 rows')
    await brush(w, 'id', 150, 190)
    await vi.waitFor(() => expect(w.text()).toMatch(/(?<![\d,])0 of 100 rows/), { timeout: 10_000 })

    await clearButton(w, 'family').trigger('click')
    await untilLoaded(w, '21 of 100 rows')
    await brush(w, 'id', 120, 195)

    await untilLoaded(w, '39 of 100 rows')
  })

  // "Clear filters" sends no clause at all, so nothing marks the tables built
  // for the second brush, filtered to Avs, as stale (#313).
  it('counts every family in a brush moved after "Clear filters"', async () => {
    const w = await mountTable('categories.csv')
    await untilLoaded(w, '100 rows')
    await untilSegmented(w, 'family')
    await untilHistogram(w, 'id')
    await brush(w, 'id', 0, 100)
    await untilLoaded(w, '52 of 100 rows')
    await pointAt(w, 'family', 'click', middleOf(w, 'family', 'Avs'))
    await untilLoaded(w, '3 of 100 rows')
    await brush(w, 'id', 150, 190)
    await vi.waitFor(() => expect(w.text()).toMatch(/(?<![\d,])0 of 100 rows/), { timeout: 10_000 })

    await clearFiltersButton(w).trigger('click')
    await vi.waitFor(() => expect(w.text()).not.toContain('of 100 rows'), { timeout: 10_000 })
    await brush(w, 'id', 120, 195)

    await untilLoaded(w, '39 of 100 rows')
  })

  it('redraws the other summaries without pre-aggregating when ∅ is picked', async () => {
    const w = await mountTypedEmpties()
    await untilLoaded(w, '5 rows')
    await untilHistogram(w, 'score')
    await untilSegmented(w, 'name')
    const before = await preaggregatedTables()

    await emptyBar(w, 'score', 'total').trigger('click')

    await untilLoaded(w, '3 of 5 rows')
    await vi.waitFor(() => expect(sum(segments(w, 'name', 'filtered').map(s => s.width)) / sum(segments(w, 'name', 'total').map(s => s.width))).toBeCloseTo(3 / 5, 1), { timeout: 10_000 })
    expect(await preaggregatedTables()).toEqual(before)
  })

  // A hover still readies a brush after a pick: its builds are not put off
  // to the brush's first move.
  it('pre-aggregates for a brush on hover after a pick', async () => {
    const w = await mountTable('categories.csv')
    await untilLoaded(w, '100 rows')
    await untilSegmented(w, 'family')
    await untilHistogram(w, 'id')
    await pointAt(w, 'family', 'click', middleOf(w, 'family', 'Thoeris'))
    await untilLoaded(w, '30 of 100 rows')
    const before = await preaggregatedTables()

    summaryOf(w, 'id').find('svg').element.dispatchEvent(new PointerEvent('pointerenter', { pointerId: 1 }))

    await vi.waitFor(async () => expect((await preaggregatedTables()).length).toBeGreaterThan(before.length), { timeout: 10_000 })
  })
})

describe('picking another segment', { timeout: 30_000 }, () => {
  it('moves the filter from a value to the unique values to ∅', async () => {
    const w = await mountTable('categories.csv')
    await untilLoaded(w, '100 rows')
    await untilSegmented(w, 'family')
    await untilHistogram(w, 'id')
    const idTotal = sum(barHeights(w, 'id', 'total'))
    const logged = vi.spyOn(log, 'error')
    logged.mockClear()

    for (const [name, left, firstIds] of [
      ['Thoeris', 30, ['1', '2']],
      ['unique', 4, ['94', '95', '96', '97']],
      ['empty', 3, ['98', '99', '100']],
      ['Avs', 3, ['31', '32', '33']],
    ] as const) {
      await pointAt(w, 'family', 'click', middleOf(w, 'family', name))
      await untilLoaded(w, `${left} of 100 rows`)
      await vi.waitFor(() => expect(bodyRows(w).map(cells => cells[0]).slice(0, firstIds.length)).toEqual(firstIds), { timeout: 10_000 })
      await vi.waitFor(() => expect(sum(barHeights(w, 'id', 'filtered')) / idTotal).toBeCloseTo(left / 100, 1), { timeout: 10_000 })
    }
    // No pre-aggregated query failed and fell back to a plain one.
    expect(logged).not.toHaveBeenCalled()
    logged.mockRestore()
  })
})

describe('empty cells', { timeout: 30_000 }, () => {
  it('counts NULL and an empty string as one ∅ segment, and the text null, Other and ∅ as values', async () => {
    const w = await mountTable('empties.parquet')
    await untilLoaded(w, '7 rows')
    await untilSegmented(w, 'name')

    // With 20 values or fewer, each is labelled, those occurring once too.
    expect(segments(w, 'name', 'total').map(s => s.value ?? s.segment)).toEqual(['Gabija', 'Other', 'null', '∅', 'empty'])
    expect(await readoutAt(w, 'name', middleOf(w, 'name', 'empty'))).toBe('Empty: 2 rows, 28.6 %')
    expect(await readoutAt(w, 'name', middleOf(w, 'name', 'null'))).toBe('null: 1 row, 14.3 %')
    // 4 values: Gabija, null, Other and ∅.
    expect(summaryOf(w, 'name').find('figcaption').text()).toBe('4 categories')
  })

  it('labels a value occurring once in a column of few values, and picks it', async () => {
    const w = await mountTable('empties.parquet')
    await untilLoaded(w, '7 rows')
    await untilSegmented(w, 'name')

    await pointAt(w, 'name', 'click', middleOf(w, 'name', 'null'))

    await untilLoaded(w, '1 of 7 rows')
    await vi.waitFor(() => expect(bodyRows(w).map(cells => cells[0])).toEqual(['4']), { timeout: 10_000 })
  })

  it('keeps exactly the empty rows when ∅ is picked, none holding the text null, Other or ∅', async () => {
    const w = await mountTable('empties.parquet')
    await untilLoaded(w, '7 rows')
    await untilSegmented(w, 'name')

    await pointAt(w, 'name', 'click', middleOf(w, 'name', 'empty'))

    await untilLoaded(w, '2 of 7 rows')
    await vi.waitFor(() => expect(bodyRows(w).map(cells => cells[0])).toEqual(['2', '3']), { timeout: 10_000 })
  })

  it('counts NULL and NaN as one ∅ bar beside a histogram\'s bins', async () => {
    const w = await mountTable('empties.parquet')
    await untilLoaded(w, '7 rows')
    await untilHistogram(w, 'score')

    // Five values, from 1.5 to 5.5, in the bins: NULL and NaN in neither.
    expect(summaryOf(w, 'score').find('figcaption').text()).toBe('1.5 to 5.5')
    expect(emptyBar(w, 'score', 'total').exists()).toBe(true)
    expect(await emptyReadout(w, 'score')).toBe('Empty: 2 rows, 28.6 %')
  })

  // A brushed range keeps no empty row, so the ∅ bar is dimmed with the bars
  // outside it (#300).
  it('dims the ∅ bar while its histogram is brushed', async () => {
    const w = await mountTable('empties.parquet')
    await untilLoaded(w, '7 rows')
    await untilHistogram(w, 'score')
    const emptyLayer = () => summaryOf(w, 'score').find('svg[data-segment="empty"] [data-layer="filtered"]')
    expect(emptyLayer().classes()).not.toContain('opacity-30')

    await brush(w, 'score', 0, 200)
    await untilLoaded(w, '5 of 7 rows')

    expect(emptyLayer().classes()).toContain('opacity-30')
  })

  it('counts a blank cell, NA and NaN in a column of decimals as one ∅ bar', async () => {
    const w = await mountTypedEmpties()
    await untilLoaded(w, '5 rows')
    await untilHistogram(w, 'score')

    // 1.5 and 2.5: the blank cell, NA, which does not read as a decimal, and NaN are empty.
    expect(summaryOf(w, 'score').find('figcaption').text()).toBe('1.5 to 2.5')
    expect(await emptyReadout(w, 'score')).toBe('Empty: 3 rows, 60 %')
    // In a column of text, NA is a value: only the blank cell is empty.
    expect(await readoutAt(w, 'name', middleOf(w, 'name', 'empty'))).toBe('Empty: 1 row, 20 %')
  })

  // `infinities.tsv`, a decimal column: 1.5, inf, -inf, 2.5, NaN and 3.5 by
  // `id`. Its 18 bins span 1.5 to 3.5, one pixel per hundredth.
  describe('infinities', () => {
    function mountInfinities() {
      return mountTable('infinities.tsv', { layout: { headerRow: 'first', types: ['integer', 'decimal'] } })
    }

    it('counts -inf in the first bin and inf in the last, and NaN alone as empty', async () => {
      const w = await mountInfinities()
      await untilLoaded(w, '6 rows')
      await untilHistogram(w, 'score')

      expect(summaryOf(w, 'score').find('figcaption').text()).toBe('−∞ to ∞')
      expect(await readoutAt(w, 'score', 5)).toBe('−∞ to 1.61: 2 rows, 33.3 %')
      expect(await readoutAt(w, 'score', 195)).toBe('3.39 to ∞: 2 rows, 33.3 %')
      expect(await emptyReadout(w, 'score')).toBe('Empty: 1 row, 16.7 %')
    })

    it.each([
      ['to the right edge, inf with it', 100, 200, ['2', '4', '6']],
      ['from the left edge, -inf with it', 0, 50, ['1', '3']],
    ])('brushes %s, never NaN', async (_, from, to, ids) => {
      const w = await mountInfinities()
      await untilLoaded(w, '6 rows')
      await untilHistogram(w, 'score')

      await brush(w, 'score', from, to)

      await untilLoaded(w, `${ids.length} of 6 rows`)
      await vi.waitFor(() => expect(bodyRows(w).map(cells => cells[0])).toEqual(ids), { timeout: 10_000 })
    })

    it('keeps only NaN when ∅ is picked', async () => {
      const w = await mountInfinities()
      await untilLoaded(w, '6 rows')
      await untilHistogram(w, 'score')

      await emptyBar(w, 'score', 'total').trigger('click')

      await untilLoaded(w, '1 of 6 rows')
      await vi.waitFor(() => expect(bodyRows(w).map(cells => cells[0])).toEqual(['5']), { timeout: 10_000 })
    })
  })

  it('keeps exactly the empty rows when a histogram\'s ∅ bar is picked, and all of them when picked again', async () => {
    const w = await mountTypedEmpties()
    await untilLoaded(w, '5 rows')
    await untilHistogram(w, 'score')

    await emptyBar(w, 'score', 'total').trigger('click')

    await untilLoaded(w, '3 of 5 rows')
    await vi.waitFor(() => expect(bodyRows(w).map(cells => cells[0])).toEqual(['2', '3', '4']), { timeout: 10_000 })
    // The other summaries follow: the name column's coloured layer holds 3 rows.
    await vi.waitFor(() => expect(sum(segments(w, 'name', 'filtered').map(s => s.width)) / sum(segments(w, 'name', 'total').map(s => s.width))).toBeCloseTo(3 / 5, 1), { timeout: 10_000 })

    await emptyBar(w, 'score', 'total').trigger('click')
    await vi.waitFor(() => expect(w.text()).not.toContain('of 5 rows'), { timeout: 10_000 })
  })

  it('draws true, false and ∅ segments over a column of booleans', async () => {
    const w = await mountTable('empties.parquet')
    await untilLoaded(w, '7 rows')
    await untilSegmented(w, 'complete')

    expect(segments(w, 'complete', 'total').map(s => s.value ?? s.segment)).toEqual(['false', 'true', 'empty'])
    expect(await readoutAt(w, 'complete', middleOf(w, 'complete', 'true'))).toBe('true: 3 rows, 42.9 %')

    await pointAt(w, 'complete', 'click', middleOf(w, 'complete', 'true'))
    await untilLoaded(w, '3 of 7 rows')
    await vi.waitFor(() => expect(bodyRows(w).map(cells => cells[0])).toEqual(['1', '4', '6']), { timeout: 10_000 })
  })
})

describe('readouts under another column\'s filter', { timeout: 30_000 }, () => {
  // Brushed to ids 1 to 52, then Thoeris picked: Zorya (85 to 87) and the
  // tail (Bunzi 88 and 89, Detocs 90 and 91, Lit 92 and 93) keep none. The
  // pick makes the family column's own clause the selection's latest.
  it('counts only the rows the other columns leave, in a labelled segment and inside the tail', async () => {
    const w = await mountTable('categories.csv')
    await filterBoth(w)

    expect(await readoutAt(w, 'family', middleOf(w, 'family', 'Zorya'))).toBe('Zorya: 0 of 3 rows, 0 %')
    expect(await readoutAt(w, 'family', middleOf(w, 'family', 'Thoeris'))).toBe('Thoeris: 30 rows, 30 %')
    expect(await readoutAt(w, 'family', insideTail(w, 'family', 3 / 6))).toBe('Detocs: 0 of 2 rows, 0 %')
  })
})

describe('columns named like the summaries\' query aliases', { timeout: 30_000 }, () => {
  it('summarises a column named segment and filters a column named bin', async () => {
    const logged = vi.spyOn(log, 'error')
    logged.mockClear()
    const w = await mountTable('clashes.csv')
    await untilLoaded(w, '39 rows')
    await untilSegmented(w, 'segment')
    await untilSegmented(w, 'family')
    await untilHistogram(w, 'bin')

    // Exactly 20 categories: each is labelled, Zeta occurring once too.
    expect(segments(w, 'segment', 'total').map(s => s.value ?? s.segment)).toEqual([
      ...Array.from({ length: 19 }, (_, n) => `A${String(n + 1).padStart(2, '0')}`),
      'Zeta',
    ])
    expect(summaryOf(w, 'segment').find('figcaption').text()).toBe('20 categories')

    await pointAt(w, 'segment', 'click', middleOf(w, 'segment', 'Zeta'))
    await untilLoaded(w, '1 of 39 rows')
    await vi.waitFor(() => expect(bodyRows(w).map(cells => cells[0])).toEqual(['39']), { timeout: 10_000 })
    await vi.waitFor(() => expect(sum(barHeights(w, 'bin', 'filtered'))).toBeGreaterThan(0), { timeout: 10_000 })
    // Row 39 is odd: family's coloured layer keeps Gabija alone.
    await vi.waitFor(() => expect(segments(w, 'family', 'filtered').map(s => [s.value, s.width > 0])).toEqual([['Gabija', true], ['Kiwa', false]]), { timeout: 10_000 })

    // Brushed over its first half, bin keeps ids 1 to 20 or so, and the
    // segment column's coloured layer follows.
    await pointAt(w, 'segment', 'click', middleOf(w, 'segment', 'Zeta'))
    await vi.waitFor(() => expect(w.text()).not.toContain('of 39 rows'), { timeout: 10_000 })
    await brush(w, 'bin', 0, 100)
    await vi.waitFor(() => expect(w.text()).toMatch(/\d+ of 39 rows/), { timeout: 10_000 })
    await vi.waitFor(() => expect(segments(w, 'segment', 'filtered').find(s => s.value === 'Zeta')!.width).toBe(0), { timeout: 10_000 })
    expect(segments(w, 'segment', 'filtered').find(s => s.value === 'A01')!.width).toBeGreaterThan(0)

    expect(w.text()).not.toContain('Not filtered')
    expect(logged).not.toHaveBeenCalled()
    logged.mockRestore()
  })
})

describe('clearing filters', { timeout: 30_000 }, () => {
  it('clears one column\'s filter with its own control, and keeps the others', async () => {
    const w = await mountTable('categories.csv')
    await filterBoth(w)

    await clearButton(w, 'family').trigger('click')
    await untilLoaded(w, '52 of 100 rows')
    expect(clearButton(w, 'family').exists()).toBe(false)
    expect(segments(w, 'family', 'total').some(s => s.segment === 'value' && summaryOf(w, 'family').find(`[data-value="${s.value}"][data-picked]`).exists())).toBe(false)

    await clearButton(w, 'id').trigger('click')
    await vi.waitFor(() => expect(w.text()).not.toContain('of 100 rows'), { timeout: 10_000 })
    expect(summaryOf(w, 'id').find('.cursor-move').exists()).toBe(false)
  })

  it('clears every filter with "Clear filters", the brush and the picked segment with them', async () => {
    const w = await mountTable('categories.csv')
    await filterBoth(w)

    await clearFiltersButton(w).trigger('click')

    await vi.waitFor(() => expect(w.text()).not.toContain('of 100 rows'), { timeout: 10_000 })
    expect(w.text()).toContain('100 rows')
    expect(summaryOf(w, 'id').find('.cursor-move').exists()).toBe(false)
    expect(summaryOf(w, 'family').find('[data-picked]').exists()).toBe(false)
    expect(clearButton(w, 'family').exists()).toBe(false)
    expect(clearButton(w, 'id').exists()).toBe(false)
    expect(clearFiltersButton(w).exists()).toBe(false)
    // Brushing again starts afresh rather than from the cleared range.
    await brush(w, 'id', 0, 100)
    await untilLoaded(w, '52 of 100 rows')
  })

  it('clears a picked ∅ bar with its column\'s own control', async () => {
    const w = await mountTypedEmpties()
    await untilLoaded(w, '5 rows')
    await untilHistogram(w, 'score')
    await emptyBar(w, 'score', 'total').trigger('click')
    await untilLoaded(w, '3 of 5 rows')

    await clearButton(w, 'score').trigger('click')

    await vi.waitFor(() => expect(w.text()).not.toContain('of 5 rows'), { timeout: 10_000 })
    expect(summaryOf(w, 'score').find('svg[data-segment="empty"][data-picked]').exists()).toBe(false)
  })

  // `score` holds 1.5 and 2.5 (ids 1 and 5); ids 2 to 4 are empty.
  it('replaces a picked ∅ with a brush over the same histogram', async () => {
    const w = await mountTypedEmpties()
    await untilLoaded(w, '5 rows')
    await untilHistogram(w, 'score')
    await emptyBar(w, 'score', 'total').trigger('click')
    await untilLoaded(w, '3 of 5 rows')

    await brush(w, 'score', 0, 200)

    await untilLoaded(w, '2 of 5 rows')
    await vi.waitFor(() => expect(bodyRows(w).map(cells => cells[0])).toEqual(['1', '5']), { timeout: 10_000 })
    expect(summaryOf(w, 'score').find('svg[data-segment="empty"][data-picked]').exists()).toBe(false)
  })

  it('replaces a brush with ∅ picked on the same histogram', async () => {
    const w = await mountTypedEmpties()
    await untilLoaded(w, '5 rows')
    await untilHistogram(w, 'score')
    await brush(w, 'score', 0, 200)
    await untilLoaded(w, '2 of 5 rows')

    await emptyBar(w, 'score', 'total').trigger('click')

    await untilLoaded(w, '3 of 5 rows')
    await vi.waitFor(() => expect(bodyRows(w).map(cells => cells[0])).toEqual(['2', '3', '4']), { timeout: 10_000 })
    expect(summaryOf(w, 'score').find('.cursor-move').exists()).toBe(false)
  })

  it('clears a picked ∅ bar with "Clear filters"', async () => {
    const w = await mountTypedEmpties()
    await untilLoaded(w, '5 rows')
    await untilHistogram(w, 'score')
    await emptyBar(w, 'score', 'total').trigger('click')
    await untilLoaded(w, '3 of 5 rows')

    await clearFiltersButton(w).trigger('click')

    await vi.waitFor(() => expect(w.text()).not.toContain('of 5 rows'), { timeout: 10_000 })
    expect(summaryOf(w, 'score').find('svg[data-segment="empty"][data-picked]').exists()).toBe(false)
    // Picked again, it filters again rather than clearing a filter already gone.
    await emptyBar(w, 'score', 'total').trigger('click')
    await untilLoaded(w, '3 of 5 rows')
  })
})

// Brushed from 0 to 100 px, `id` keeps 1 to 52; Thoeris is 1 to 30.
async function filterBoth(w: VueWrapper) {
  await untilLoaded(w, '100 rows')
  await untilSegmented(w, 'family')
  await untilHistogram(w, 'id')
  await brush(w, 'id', 0, 100)
  await untilLoaded(w, '52 of 100 rows')
  await pointAt(w, 'family', 'click', middleOf(w, 'family', 'Thoeris'))
  await untilLoaded(w, '30 of 100 rows')
}

function clearButton(w: VueWrapper, column: string) {
  return summaryOf(w, column).find(`button[aria-label="Clear the filter on ${column}"]`)
}

function clearFiltersButton(w: VueWrapper) {
  return w.findAll('button').find(button => button.text() === 'Clear filters') ?? w.find('button[data-none]')
}

/** Drag across the histogram of `column` from `from` to `to` px. */
async function brush(w: VueWrapper, column: string, from: number, to: number) {
  const svg = summaryOf(w, column).find('svg').element
  for (const [type, x] of [['pointerdown', from], ['pointermove', (from + to) / 2], ['pointermove', to], ['pointerup', to]] as const) {
    svg.dispatchEvent(new PointerEvent(type, { clientX: x, bubbles: true, pointerId: 1 }))
    await nextTick()
  }
}

/** The ∅ bar beside the histogram of `column`, in one layer. */
function emptyBar(w: VueWrapper, column: string, layer: 'total' | 'filtered') {
  return summaryOf(w, column).find(`svg[data-segment="empty"] [data-layer="${layer}"] rect`)
}

/** The readout of the ∅ bar of the histogram of `column`, on hover. */
async function emptyReadout(w: VueWrapper, column: string) {
  await emptyBar(w, column, 'total').trigger('pointermove')
  return summaryOf(w, column).find('[role="tooltip"]').text()
}

/** The height of each bar of one layer of the histogram of `column`: its bins, the ∅ bar aside. */
function barHeights(w: VueWrapper, column: string, layer: 'total' | 'filtered') {
  return summaryOf(w, column).find('svg').findAll(`[data-layer="${layer}"] rect`).map(rect => Number(rect.attributes('height')))
}

async function untilHistogram(w: VueWrapper, column: string) {
  await vi.waitFor(() => expect(barHeights(w, column, 'filtered').length).toBeGreaterThan(0), { timeout: 15_000 })
}

/** The tables Mosaic pre-aggregated into, in its own schema, read uncached. */
async function preaggregatedTables() {
  const result = await usePageEngine().coordinator.query(
    `SELECT table_name AS name FROM information_schema.tables WHERE table_schema = 'mosaic'`,
    { cache: false },
  )
  return result.toArray().map(row => String(row.name))
}

function sum(values: number[]) {
  return values.reduce((a, b) => a + b, 0)
}

/** Send a pointer event to the column summary of `column`, `x` px from its left edge. */
async function pointAt(w: VueWrapper, column: string, type: 'pointermove' | 'pointerleave' | 'click', x: number) {
  const event = type === 'click' ? new MouseEvent(type, { clientX: x, bubbles: true }) : new PointerEvent(type, { clientX: x, bubbles: true, pointerId: 1 })
  summaryOf(w, column).find('svg').element.dispatchEvent(event)
  await nextTick()
}

/** The readout of the column summary of `column` once the pointer is at `x`: a tail value is read from DuckDB. */
async function readoutAt(w: VueWrapper, column: string, x: number) {
  await pointAt(w, column, 'pointermove', x)
  let text = ''
  await vi.waitFor(() => {
    text = summaryOf(w, column).find('[role="tooltip"]').text()
    expect(text).not.toBe('')
  }, { timeout: 10_000 })
  return text
}

/** The middle of the segment of `column` for a value, or of its `tail`, `unique` or `empty` segment. */
function middleOf(w: VueWrapper, column: string, name: string) {
  const segment = segments(w, column, 'total').find(s => (s.value ?? s.segment) === name)
  expect(segment).toBeDefined()
  return segment!.x + segment!.width / 2
}

/** The point a fraction `at` of the way across the tail of `column`. */
function insideTail(w: VueWrapper, column: string, at: number) {
  const tail = segments(w, column, 'total').find(s => s.segment === 'tail')!
  return tail.x + tail.width * at
}
