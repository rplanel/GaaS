import type { DOMWrapper, VueWrapper } from '@vue/test-utils'
import type { SummaryTableSource } from '../../app/types/summaryTable'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { mockNuxtImport, mountSuspended } from '@nuxt/test-utils/runtime'
import { Selection } from '@uwdata/mosaic-core'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { nextTick } from 'vue'
import SummaryTable from '../../app/components/summary-table/SummaryTable.vue'
import { usePageEngine } from '../../app/composables/usePageEngine'
import { createNodeDuckDB } from '../nodeDuckDB'

/**
 * Keyboard operation and accessible names of the column summaries (#287), in
 * a summary table mounted over real files in a real DuckDB
 * (`test/nodeDuckDB.ts`). Storage is the only thing faked.
 *
 * `categories.csv`: 100 rows. `family` holds Thoeris 30 times (ids 1 to 30),
 * 19 more values 3 times each, Bunzi, Detocs and Lit twice each (the tail;
 * Detocs is ids 90 and 91), Azaca, Ceres, Menshen and Pycsar once each
 * (unique values, ids 94 to 97), and 3 empty cells (ids 98 to 100).
 *
 * `systems.csv`: 250 rows, `id` 1 to 250 and a decimal `score`.
 *
 * `empties.tsv`, read as Galaxy types it: `score` is blank in row 2, `NA` in
 * row 3 and `NaN` in row 4.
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
  usePageEngine({ duckdb: await createNodeDuckDB({}) })
}, 30_000)

let wrapper: VueWrapper | undefined
afterEach(() => {
  wrapper?.unmount()
  wrapper = undefined
})

async function mountTable(path: string, source: Partial<SummaryTableSource> = {}, props: Record<string, unknown> = {}) {
  wrapper = await mountSuspended(SummaryTable, {
    props: { source: { bucket: 'analysis_files', path, ...source }, ...props },
  })
  return wrapper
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

/** What a keyboard reaches in the summary of `column`: every element in the tab order, in document order. */
function tabStops(w: VueWrapper, column: string) {
  return summaryOf(w, column).findAll<HTMLElement>('[tabindex="0"], button, input').filter(stop => stop.attributes('tabindex') !== '-1')
}

/** The segments of a column of categories, as buttons a keyboard reaches. */
function segmentButtons(w: VueWrapper, column: string) {
  return summaryOf(w, column).findAll('[role="button"][data-segment]')
}

function segmentButton(w: VueWrapper, column: string, name: string) {
  const found = segmentButtons(w, column).find(button => (button.attributes('data-value') ?? button.attributes('data-segment')) === name)
  expect(found).toBeDefined()
  return found!
}

async function press(target: DOMWrapper<Element>, key: string) {
  target.element.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
  await nextTick()
}

async function untilSegmented(w: VueWrapper, column: string) {
  await vi.waitFor(() => expect(segmentButtons(w, column).length).toBeGreaterThan(0), { timeout: 15_000 })
}

describe('category segments from the keyboard', { timeout: 30_000 }, () => {
  it('makes every segment a button in the tab order, ∅, the tail and the unique values included', async () => {
    const w = await mountTable('categories.csv')
    await untilLoaded(w, '100 rows')
    await untilSegmented(w, 'family')

    const names = segmentButtons(w, 'family').map(button => button.attributes('data-value') ?? button.attributes('data-segment'))
    expect(names).toHaveLength(23)
    expect(names.slice(0, 2)).toEqual(['Thoeris', 'Avs'])
    expect(names.slice(-3)).toEqual(['tail', 'unique', 'empty'])
    for (const button of segmentButtons(w, 'family')) {
      expect(button.attributes('tabindex')).toBe('0')
      expect(button.attributes('aria-pressed')).toBe('false')
    }
    // In the tab order, in the order they are drawn.
    expect(tabStops(w, 'family').slice(0, 23).map(stop => stop.attributes('data-value') ?? stop.attributes('data-segment'))).toEqual(names)
  })

  it.each([
    ['Enter', 'Thoeris', 30, ['1', '2', '3']],
    [' ', 'unique', 4, ['94', '95', '96', '97']],
    ['Enter', 'empty', 3, ['98', '99', '100']],
  ])('picks a segment with %j, and drops the filter when pressed again (%s)', async (key, name, left, firstIds) => {
    const w = await mountTable('categories.csv')
    await untilLoaded(w, '100 rows')
    await untilSegmented(w, 'family')

    await press(segmentButton(w, 'family', name), key)

    await untilLoaded(w, `${left} of 100 rows`)
    await vi.waitFor(() => expect(bodyRows(w).map(cells => cells[0]).slice(0, firstIds.length)).toEqual(firstIds), { timeout: 10_000 })
    expect(segmentButton(w, 'family', name).attributes('aria-pressed')).toBe('true')

    await press(segmentButton(w, 'family', name), key)

    await vi.waitFor(() => expect(w.text()).not.toContain('of 100 rows'), { timeout: 10_000 })
    expect(segmentButton(w, 'family', name).attributes('aria-pressed')).toBe('false')
  })

  it('names each segment by its value, rows and share, counting the rows the other filters leave', async () => {
    const w = await mountTable('categories.csv')
    await untilLoaded(w, '100 rows')
    await untilSegmented(w, 'family')
    const name = (segment: string) => segmentButton(w, 'family', segment).attributes('aria-label')

    expect(name('Thoeris')).toBe('Thoeris, 30 rows, 30 %')
    expect(name('Avs')).toBe('Avs, 3 rows, 3 %')
    expect(name('tail')).toBe('3 categories in the tail, 6 rows, 6 %')
    expect(name('unique')).toBe('4 unique values, 4 rows, 4 %')
    expect(name('empty')).toBe('Empty, 3 rows, 3 %')

    // The tail names the value the keyboard reached in it.
    await press(segmentButton(w, 'family', 'tail'), 'ArrowRight')
    await vi.waitFor(() => expect(name('tail')).toBe('Bunzi, 2 rows, 2 %, 1 of 3 in the tail'), { timeout: 10_000 })

    // With the rows narrowed to ids 1 to 14 by another column's filter.
    await summaryOf(w, 'id').find('button[aria-label^="Filter range"]').trigger('click')
    await summaryOf(w, 'id').find('input[aria-label^="To"]').setValue('14')
    await untilLoaded(w, '14 of 100 rows')
    await vi.waitFor(() => expect(name('Thoeris')).toBe('Thoeris, 14 of 30 rows, 14 %'), { timeout: 10_000 })
    expect(name('Avs')).toBe('Avs, 0 of 3 rows, 0 %')
  })

  it('steps through the tail\'s values with the arrow keys, and picks the one reached', async () => {
    const w = await mountTable('categories.csv')
    await untilLoaded(w, '100 rows')
    await untilSegmented(w, 'family')
    const tail = () => segmentButton(w, 'family', 'tail')
    const readout = async (text: string) => vi.waitFor(() => expect(summaryOf(w, 'family').find('[role="tooltip"]').text()).toBe(text), { timeout: 10_000 })

    // Enter on the tail reaches its first value, and picks nothing yet.
    await press(tail(), 'Enter')
    await readout('Bunzi: 2 rows, 2 %')
    expect(w.text()).not.toContain('of 100 rows')
    await press(tail(), 'ArrowRight')
    await readout('Detocs: 2 rows, 2 %')
    await press(tail(), 'ArrowRight')
    await readout('Lit: 2 rows, 2 %')
    // The last value is as far as it goes.
    await press(tail(), 'ArrowRight')
    await readout('Lit: 2 rows, 2 %')
    await press(tail(), 'ArrowLeft')
    await readout('Detocs: 2 rows, 2 %')

    await press(tail(), 'Enter')

    await untilLoaded(w, '2 of 100 rows')
    await vi.waitFor(() => expect(bodyRows(w).map(cells => cells[0])).toEqual(['90', '91']), { timeout: 10_000 })
    expect(tail().attributes('aria-pressed')).toBe('true')

    await press(tail(), ' ')

    await vi.waitFor(() => expect(w.text()).not.toContain('of 100 rows'), { timeout: 10_000 })
    expect(tail().attributes('aria-pressed')).toBe('false')
  })

  it('names the tail\'s picked value, and drops it with Enter once the tail is left and reached again', async () => {
    const w = await mountTable('categories.csv')
    await untilLoaded(w, '100 rows')
    await untilSegmented(w, 'family')
    const tail = () => segmentButton(w, 'family', 'tail')

    await press(tail(), 'ArrowRight')
    await press(tail(), 'ArrowRight')
    await vi.waitFor(() => expect(tail().attributes('aria-label')).toMatch(/^Detocs, /), { timeout: 10_000 })
    await press(tail(), 'Enter')
    await untilLoaded(w, '2 of 100 rows')

    // Tabbing away forgets the value reached, not the one picked.
    await tail().trigger('blur')
    expect(tail().attributes('aria-pressed')).toBe('true')
    expect(tail().attributes('aria-label')).toBe('3 categories in the tail, 6 rows, 6 %, Detocs picked')

    await press(tail(), 'Enter')

    await vi.waitFor(() => expect(w.text()).not.toContain('of 100 rows'), { timeout: 10_000 })
    expect(tail().attributes('aria-pressed')).toBe('false')
  })

  it('says whether the tail value reached is the one picked, and releases it with Enter', async () => {
    const w = await mountTable('categories.csv')
    await untilLoaded(w, '100 rows')
    await untilSegmented(w, 'family')
    const tail = () => segmentButton(w, 'family', 'tail')

    await press(tail(), 'ArrowRight')
    await press(tail(), 'ArrowRight')
    await vi.waitFor(() => expect(tail().attributes('aria-label')).toMatch(/^Detocs, /), { timeout: 10_000 })
    await press(tail(), 'Enter')
    await untilLoaded(w, '2 of 100 rows')
    expect(tail().attributes('aria-pressed')).toBe('true')

    // Bunzi, reached, is not the value picked.
    await press(tail(), 'ArrowLeft')
    await vi.waitFor(() => expect(tail().attributes('aria-label')).toMatch(/^Bunzi, /), { timeout: 10_000 })
    expect(tail().attributes('aria-pressed')).toBe('false')
    await press(tail(), 'ArrowRight')
    await vi.waitFor(() => expect(tail().attributes('aria-label')).toMatch(/^Detocs, /), { timeout: 10_000 })
    expect(tail().attributes('aria-pressed')).toBe('true')

    // Enter on the pressed value releases it.
    await press(tail(), 'Enter')
    await vi.waitFor(() => expect(w.text()).not.toContain('of 100 rows'), { timeout: 10_000 })
    expect(tail().attributes('aria-pressed')).toBe('false')
  })

  it('shows a segment\'s readout when it is focused, and hides it on blur', async () => {
    const w = await mountTable('categories.csv')
    await untilLoaded(w, '100 rows')
    await untilSegmented(w, 'family')
    const readout = () => summaryOf(w, 'family').find('[role="tooltip"]')

    await segmentButton(w, 'family', 'Thoeris').trigger('focus')
    await vi.waitFor(() => expect(readout().text()).toBe('Thoeris: 30 rows, 30 %'), { timeout: 10_000 })
    await segmentButton(w, 'family', 'Thoeris').trigger('blur')
    await vi.waitFor(() => expect(readout().exists() ? readout().text() : '').toBe(''), { timeout: 10_000 })
  })
})

/** Send a pointer event to the histogram of `column`, `x` px from its left edge. */
async function point(w: VueWrapper, column: string, type: 'pointerdown' | 'pointermove' | 'pointerup' | 'pointerenter', x: number) {
  summaryOf(w, column).find('svg').element.dispatchEvent(new PointerEvent(type, { clientX: x, bubbles: true, pointerId: 1 }))
  await nextTick()
}

async function drag(w: VueWrapper, column: string, from: number, to: number) {
  await point(w, column, 'pointerdown', from)
  await point(w, column, 'pointermove', (from + to) / 2)
  await point(w, column, 'pointermove', to)
  await point(w, column, 'pointerup', to)
}

function barHeights(w: VueWrapper, column: string, layer: 'total' | 'filtered') {
  return summaryOf(w, column).find('svg').findAll(`[data-layer="${layer}"] rect`).map(rect => Number(rect.attributes('height')))
}

async function untilHistogram(w: VueWrapper, column: string) {
  await vi.waitFor(() => expect(barHeights(w, column, 'filtered').length).toBeGreaterThan(0), { timeout: 15_000 })
}

/** The brush drawn over the histogram of `column`, in pixels, if any. */
function brushOf(w: VueWrapper, column: string) {
  const rect = summaryOf(w, column).find('svg > rect')
  if (!rect.exists())
    return undefined
  const x = Number(rect.attributes('x'))
  return [x, x + Number(rect.attributes('width'))]
}

function rangeInputs(w: VueWrapper, column: string) {
  return {
    from: summaryOf(w, column).find<HTMLInputElement>('input[aria-label^="From"]'),
    to: summaryOf(w, column).find<HTMLInputElement>('input[aria-label^="To"]'),
  }
}

/** The rows the bins of `column` count under the filters of the other columns, read from their names. */
function keptByBins(w: VueWrapper, column: string) {
  return summaryOf(w, column).find('svg').findAll('[data-layer="total"] rect').map(rect => Number(/, (\d+) of \d+ rows/.exec(rect.attributes('aria-label') ?? '')?.[1] ?? Number.NaN)).reduce((sum, rows) => sum + rows, 0)
}

async function openRange(w: VueWrapper, column: string) {
  const control = summaryOf(w, column).find('button[aria-label^="Filter range"]')
  expect(control.attributes('aria-expanded')).toBe('false')
  await control.trigger('click')
  expect(control.attributes('aria-expanded')).toBe('true')
  expect(rangeInputs(w, column).from.exists()).toBe(true)
}

describe('a histogram\'s range from the keyboard', { timeout: 30_000 }, () => {
  it('filters to the range typed exactly, draws the brush over it, and shows what a brush keeps', async () => {
    const w = await mountTable('systems.csv')
    await untilLoaded(w, '250 rows')
    await untilHistogram(w, 'id')
    await openRange(w, 'id')
    const { from, to } = rangeInputs(w, 'id')
    expect(from.attributes('aria-label')).toBe('From, the lowest id kept')
    expect(to.attributes('aria-label')).toBe('To, the highest id kept')

    // A brush over 100 to 150 px keeps ids 127 to 191: pixel 150 holds 190
    // and 191. The inputs show the ids it keeps.
    await drag(w, 'id', 100, 150)
    await untilLoaded(w, '65 of 250 rows')
    expect(from.element.value).toBe('127')
    expect(to.element.value).toBe('191')

    // Clearing the brush clears the inputs.
    await point(w, 'id', 'pointerdown', 20)
    await point(w, 'id', 'pointerup', 20)
    await vi.waitFor(() => expect(w.text()).not.toContain('of 250 rows'), { timeout: 10_000 })
    expect(from.element.value).toBe('')
    expect(to.element.value).toBe('')

    // Typed bounds keep exactly the ids typed, though 191 shares 190's pixel;
    // the other summaries count the same rows, not their pixels'.
    await from.setValue('127')
    await to.setValue('190')
    await untilLoaded(w, '64 of 250 rows')
    await vi.waitFor(() => expect(bodyRows(w)[0]?.[0]).toBe('127'), { timeout: 10_000 })
    await vi.waitFor(() => expect(keptByBins(w, 'score')).toBe(64), { timeout: 10_000 })
    const drawn = brushOf(w, 'id')!
    // From 127 to the end of 190, which is drawn from 190 to 191.
    expect(drawn[0]).toBeCloseTo(100, 0)
    expect(drawn[1]).toBeGreaterThan(150)
    expect(drawn[1]).toBeLessThan(151)
    // Drawn as a dragged brush is, over dimmed bars (#300).
    const svg = summaryOf(w, 'id').find('svg')
    expect(svg.find('[data-layer="filtered"]').classes()).toContain('opacity-30')
    const clip = svg.find('clipPath rect')
    expect(Number(clip.attributes('x'))).toBe(drawn[0])
    expect(Number(clip.attributes('x')) + Number(clip.attributes('width'))).toBe(drawn[1])
    // With its edges drawn, each under a resize strip centred on it (#319).
    expect(svg.findAll('line[data-edge]').map(line => Number(line.attributes('x1')))).toEqual(drawn)
    expect(svg.findAll('rect[data-edge]').map(strip => Number(strip.attributes('x')) + Number(strip.attributes('width')) / 2)).toEqual(drawn)

    // The bounds a brush showed keep, typed, the rows it kept.
    await to.setValue('191')
    await untilLoaded(w, '65 of 250 rows')

    // A brush elsewhere replaces typed bounds: left with it, they keep no row.
    await drag(w, 'id', 20, 60)
    // Once the brush ends, its inputs show the ids it keeps, every one of them.
    await vi.waitFor(() => {
      const brushed = Number(to.element.value) - Number(from.element.value) + 1
      expect(from.element.value).not.toBe('127')
      expect(w.text()).toContain(`${brushed} of 250 rows`)
      expect(keptByBins(w, 'score')).toBe(brushed)
    }, { timeout: 10_000 })

    // Clearing the inputs clears the brush and the filter.
    await from.setValue('')
    await to.setValue('')
    await vi.waitFor(() => expect(w.text()).not.toContain('of 250 rows'), { timeout: 10_000 })
    expect(brushOf(w, 'id')).toBeUndefined()
  })

  it('names the range controls by the column\'s title', async () => {
    const w = await mountTable('systems.csv', {}, { columns: { score: { title: 'Defence score' } } })
    await untilLoaded(w, '250 rows')
    await untilHistogram(w, 'Defence score')
    expect(summaryOf(w, 'Defence score').find('button[aria-label^="Filter range"]').attributes('aria-label')).toBe('Filter range of Defence score')
    await openRange(w, 'Defence score')
    const { from, to } = rangeInputs(w, 'Defence score')
    expect(from.attributes('aria-label')).toBe('From, the lowest Defence score kept')
    expect(to.attributes('aria-label')).toBe('To, the highest Defence score kept')
  })

  it.each([
    [0, 199.5, 249, '0.1', '99.3'],
    [0, 143, 179, '0.1', '70.9'],
  ])('shows the decimals a brush over %d to %d px keeps, which typed back keep its rows', async (left, right, kept, low, high) => {
    const w = await mountTable('systems.csv')
    await untilLoaded(w, '250 rows')
    await untilHistogram(w, 'score')
    await openRange(w, 'score')
    const { from, to } = rangeInputs(w, 'score')

    await drag(w, 'score', left, right)
    await untilLoaded(w, `${kept} of 250 rows`)
    await vi.waitFor(() => {
      expect(from.element.value).toBe(low)
      expect(to.element.value).toBe(high)
    }, { timeout: 10_000 })

    // Clear the brush, then type its bounds back.
    await summaryOf(w, 'score').find('button[aria-label="Clear the filter on score"]').trigger('click')
    await vi.waitFor(() => expect(w.text()).not.toContain('of 250 rows'), { timeout: 10_000 })
    await from.setValue(low)
    await to.setValue(high)
    await untilLoaded(w, `${kept} of 250 rows`)
  })

  it('keeps a typed range and its text when its column is hidden and shown again', async () => {
    const w = await mountTable('systems.csv')
    await untilLoaded(w, '250 rows')
    await untilHistogram(w, 'id')
    await openRange(w, 'id')
    await rangeInputs(w, 'id').from.setValue('127')
    await rangeInputs(w, 'id').to.setValue('190')
    await untilLoaded(w, '64 of 250 rows')

    await w.setProps({ columns: { id: { hidden: true } } })
    await vi.waitFor(() => expect(columnTitles(w)).not.toContain('id'), { timeout: 10_000 })
    await w.setProps({ columns: {} })
    await untilHistogram(w, 'id')
    await openRange(w, 'id')
    expect(rangeInputs(w, 'id').from.element.value).toBe('127')
    expect(rangeInputs(w, 'id').to.element.value).toBe('190')

    // Typing one bound keeps the other.
    await rangeInputs(w, 'id').from.setValue('130')
    await untilLoaded(w, '61 of 250 rows')
  })

  it('empties a hidden histogram\'s range text when "Clear filters" clears its brush', async () => {
    const w = await mountTable('systems.csv')
    await untilLoaded(w, '250 rows')
    await untilHistogram(w, 'id')
    await openRange(w, 'id')
    await drag(w, 'id', 100, 150)
    await untilLoaded(w, '65 of 250 rows')
    await vi.waitFor(() => expect(rangeInputs(w, 'id').to.element.value).toBe('191'), { timeout: 10_000 })

    await w.setProps({ columns: { id: { hidden: true } } })
    await vi.waitFor(() => expect(columnTitles(w)).not.toContain('id'), { timeout: 10_000 })
    await w.findAll('button').find(button => button.text() === 'Clear filters')!.trigger('click')
    await vi.waitFor(() => expect(w.text()).not.toContain('of 250 rows'), { timeout: 10_000 })
    await w.setProps({ columns: {} })
    await untilHistogram(w, 'id')
    await openRange(w, 'id')

    expect(rangeInputs(w, 'id').from.element.value).toBe('')
    expect(rangeInputs(w, 'id').to.element.value).toBe('')
  })

  it('leaves an end open where a brush keeps an infinity, which typed back keeps it too', async () => {
    const w = await mountTable('infinities.tsv', { layout: { headerRow: 'first', types: ['integer', 'decimal'] } })
    await untilLoaded(w, '6 rows')
    await untilHistogram(w, 'score')
    await openRange(w, 'score')
    const { from, to } = rangeInputs(w, 'score')

    // −inf, 1.5 and 2.5.
    await drag(w, 'score', 0, 100)
    await untilLoaded(w, '3 of 6 rows')
    await vi.waitFor(() => expect(to.element.value).toBe('2.5'), { timeout: 10_000 })
    expect(from.element.value).toBe('')

    await summaryOf(w, 'score').find('button[aria-label="Clear the filter on score"]').trigger('click')
    await vi.waitFor(() => expect(w.text()).not.toContain('of 6 rows'), { timeout: 10_000 })
    await to.setValue('2.5')
    await untilLoaded(w, '3 of 6 rows')
  })

  it('keeps a bound typed while a brush\'s kept values are still being read', async () => {
    const w = await mountTable('systems.csv')
    await untilLoaded(w, '250 rows')
    await untilHistogram(w, 'id')
    await openRange(w, 'id')
    const { from, to } = rangeInputs(w, 'id')

    // Typed at once, before the brush's kept values are read: they must not overwrite it.
    await drag(w, 'id', 100, 150)
    await from.setValue('5')

    // The To shown while the brush moved stays: 5 to 190.
    await untilLoaded(w, '186 of 250 rows')
    await new Promise(resolve => setTimeout(resolve, 500))
    expect(from.element.value).toBe('5')
    expect(to.element.value).toBe('190')
  })

  it('replaces typed bounds with the empty rows when ∅ is picked', async () => {
    const w = await mountTable('empties.tsv', { layout: { headerRow: 'first', types: ['integer', 'text', 'decimal'] } })
    await untilLoaded(w, '5 rows')
    await untilHistogram(w, 'score')
    await openRange(w, 'score')
    await rangeInputs(w, 'score').to.setValue('100')
    await untilLoaded(w, '2 of 5 rows')

    await press(summaryOf(w, 'score').find('svg[data-segment="empty"]'), 'Enter')

    await untilLoaded(w, '3 of 5 rows')
  })

  it('leaves no clause in a shared selection once a histogram with typed bounds is gone', async () => {
    const selection = Selection.crossfilter()
    const w = await mountTable('systems.csv', {}, { selection })
    await untilLoaded(w, '250 rows')
    await untilHistogram(w, 'id')
    await openRange(w, 'id')
    await rangeInputs(w, 'id').to.setValue('14')
    await untilLoaded(w, '14 of 250 rows')
    expect(selection.clauses.filter(clause => clause.predicate)).toHaveLength(1)

    w.unmount()
    wrapper = undefined

    expect(selection.clauses.filter(clause => clause.predicate)).toHaveLength(0)
  })

  it('does not pre-aggregate over typed bounds when the pointer enters the histogram', async () => {
    const selection = Selection.crossfilter()
    const activate = vi.spyOn(selection, 'activate')
    const w = await mountTable('systems.csv', {}, { selection })
    await untilLoaded(w, '250 rows')
    await untilHistogram(w, 'id')
    await openRange(w, 'id')

    await rangeInputs(w, 'id').to.setValue('14')
    await untilLoaded(w, '14 of 250 rows')
    await point(w, 'id', 'pointerenter', 50)
    expect(activate).not.toHaveBeenCalled()

    // With no typed bounds, it does.
    await rangeInputs(w, 'id').to.setValue('')
    await vi.waitFor(() => expect(w.text()).not.toContain('of 250 rows'), { timeout: 10_000 })
    await point(w, 'id', 'pointerenter', 50)
    expect(activate).toHaveBeenCalled()
  })

  it('leaves an end open when its bound is empty, and takes the bounds in either order', async () => {
    const w = await mountTable('systems.csv')
    await untilLoaded(w, '250 rows')
    await untilHistogram(w, 'id')
    await openRange(w, 'id')
    const { from, to } = rangeInputs(w, 'id')

    await from.setValue('241')
    await untilLoaded(w, '10 of 250 rows')

    await to.setValue('231')
    await untilLoaded(w, '11 of 250 rows')
    await vi.waitFor(() => expect(bodyRows(w)[0]?.[0]).toBe('231'), { timeout: 10_000 })
  })

  it('keeps a decimal just past a typed bound out, though it shares the bound\'s pixel', async () => {
    const w = await mountTable('systems.csv')
    await untilLoaded(w, '250 rows')
    await untilHistogram(w, 'score')
    await openRange(w, 'score')
    const { from, to } = rangeInputs(w, 'score')

    await from.setValue('7.3')
    await to.setValue('14.6')
    await untilLoaded(w, '20 of 250 rows')
    // 14.6 and 14.7 are in 14.5's pixel; a brush to it would keep them.
    await to.setValue('14.5')
    await untilLoaded(w, '19 of 250 rows')
    await vi.waitFor(() => expect(keptByBins(w, 'id')).toBe(19), { timeout: 10_000 })
  })

  it.each([
    ['To', 'below', '0'],
    ['From', 'above', '300'],
  ])('keeps no row when only %s is typed, %s every value', async (bound, _, typed) => {
    const w = await mountTable('systems.csv')
    await untilLoaded(w, '250 rows')
    await untilHistogram(w, 'id')
    await openRange(w, 'id')

    await summaryOf(w, 'id').find(`input[aria-label^="${bound}"]`).setValue(typed)

    await vi.waitFor(() => expect(w.text()).toContain('0 of 250 rows'), { timeout: 10_000 })
  })

  it('clears a typed range with the column\'s clear control and with "Clear filters"', async () => {
    const w = await mountTable('systems.csv')
    await untilLoaded(w, '250 rows')
    await untilHistogram(w, 'id')
    await openRange(w, 'id')

    await rangeInputs(w, 'id').to.setValue('14')
    await untilLoaded(w, '14 of 250 rows')
    await summaryOf(w, 'id').find('button[aria-label="Clear the filter on id"]').trigger('click')
    await vi.waitFor(() => expect(w.text()).not.toContain('of 250 rows'), { timeout: 10_000 })
    expect(rangeInputs(w, 'id').to.element.value).toBe('')

    await rangeInputs(w, 'id').to.setValue('14')
    await untilLoaded(w, '14 of 250 rows')
    await w.findAll('button').find(button => button.text() === 'Clear filters')!.trigger('click')
    await vi.waitFor(() => expect(w.text()).not.toContain('of 250 rows'), { timeout: 10_000 })
    expect(rangeInputs(w, 'id').to.element.value).toBe('')
    expect(brushOf(w, 'id')).toBeUndefined()
  })

  it('names each bin by its range, rows and share', async () => {
    const w = await mountTable('systems.csv')
    await untilLoaded(w, '250 rows')
    await untilHistogram(w, 'id')
    const names = () => summaryOf(w, 'id').find('svg').findAll('[data-layer="total"] rect').map(rect => [rect.attributes('role'), rect.attributes('aria-label')])

    expect(names()).toHaveLength(18)
    expect(names()[0]).toEqual(['img', '1 to 14, 14 rows, 5.6 %'])
    expect(names()[17]).toEqual(['img', '239 to 250, 12 rows, 4.8 %'])
    expect(summaryOf(w, 'score').find('svg [data-layer="total"] rect').attributes('aria-label')).toBe('0.1 to 5.62, 14 rows, 5.6 %')

    // With the rows narrowed by another column's filter.
    await drag(w, 'score', 0, 100)
    await vi.waitFor(() => expect(names()[0]![1]).toMatch(/^1 to 14, \d+ of 14 rows, \d+(\.\d)? %$/), { timeout: 10_000 })
  })

  it('picks a histogram\'s ∅ bar with Enter or Space, and names it', async () => {
    const w = await mountTable('empties.tsv', { layout: { headerRow: 'first', types: ['integer', 'text', 'decimal'] } })
    await untilLoaded(w, '5 rows')
    await untilHistogram(w, 'score')
    const empty = () => summaryOf(w, 'score').find('svg[data-segment="empty"]')

    expect(empty().attributes('role')).toBe('button')
    expect(empty().attributes('tabindex')).toBe('0')
    expect(empty().attributes('aria-label')).toBe('Empty, 3 rows, 60 %')
    expect(empty().attributes('aria-pressed')).toBe('false')

    await press(empty(), 'Enter')
    await untilLoaded(w, '3 of 5 rows')
    expect(empty().attributes('aria-pressed')).toBe('true')

    await press(empty(), ' ')
    await vi.waitFor(() => expect(w.text()).not.toContain('of 5 rows'), { timeout: 10_000 })
  })
})
