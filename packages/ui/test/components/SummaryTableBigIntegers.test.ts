import type { FilterExpr } from '@uwdata/mosaic-sql'
import type { DOMWrapper, VueWrapper } from '@vue/test-utils'
import type { DatasetRow } from 'nuxt-galaxy'
import type { SummaryTableSource } from '../../app/types/summaryTable'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { mockNuxtImport, mountSuspended } from '@nuxt/test-utils/runtime'
import { clausePoint, MosaicClient, Selection } from '@uwdata/mosaic-core'
import { count, Query, sql } from '@uwdata/mosaic-sql'
import { log } from 'evlog/client'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { nextTick } from 'vue'
import SummaryTable from '../../app/components/summary-table/SummaryTable.vue'
import SummaryTableHistogram from '../../app/components/summary-table/SummaryTableHistogram.vue'
import { connectColumnHistogram } from '../../app/composables/summaryTable/columnHistogram'
import { connectSummaryTableRows } from '../../app/composables/summaryTable/summaryTableRows'
import { usePageEngine } from '../../app/composables/usePageEngine'
import { galaxyDatasetSource } from '../../app/utils/galaxyDatasetSource'
import { createNodeDuckDB } from '../nodeDuckDB'

/**
 * A summary table over integers past 2⁵³ (#294, #299), which flechette, under
 * Mosaic, cannot hand over as JavaScript numbers. Fixtures:
 *
 * `big_integer.tabular`: 2 rows, `9007199254740993 1.5` and `7 0.25` (tab-separated), which
 * Galaxy types `int` and `float` (#294).
 *
 * `ns_stamps.tsv`: a header `stamp` and 4 nanosecond stamps, 1.7e18 plus 0
 * to 3 seconds, in the order +2, +0, +3, +1 s (#299).
 *
 * `huge_integers.parquet`: `id` 1 to 4 and a UBIGINT `hash`: 2⁶⁴ − 1,
 * 2⁵³ + 1, NULL and 12.
 *
 * `hashes.tabular`: one column of unsigned 64-bit hashes, 2⁶⁴ − 1, 2⁶³,
 * 2⁵³ + 1 and 12, which Galaxy types `int` (#317). `hashes.tsv`: the same
 * under the header `hash`.
 *
 * `huge_integers.csv`: `id` 1 to 3 and `total`, which DuckDB detects as
 * HUGEINT: 2¹²⁷ − 1, −(2⁵³ + 1) and 12. Parquet holds no HUGEINT (DuckDB
 * writes one as DOUBLE), so a CSV is where one comes from.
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
      info: async (path: string) => ({ data: { size: readFileSync(fixture(path.split('/').pop()!)).byteLength }, error: null }),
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
      [signedUrl('huge_integers.parquet')]: fixture('huge_integers.parquet'),
    }),
  })
}, 30_000)

let wrapper: VueWrapper | undefined
const siblings: MosaicClient[] = []
/** Spies a test sets, restored after it: the file's own stay. */
const spies: { mockRestore: () => void }[] = []

function spy<T extends { mockRestore: () => void }>(made: T): T {
  spies.push(made)
  return made
}

afterEach(() => {
  for (const sibling of siblings.splice(0))
    usePageEngine().coordinator.disconnect(sibling)
  wrapper?.unmount()
  wrapper = undefined
  for (const made of spies.splice(0))
    made.mockRestore()
})

async function mountTable(source: SummaryTableSource, props: Record<string, unknown> = {}) {
  wrapper = await mountSuspended(SummaryTable, { props: { source, ...props } })
  return wrapper
}

/** A dataset row as the sync writes it (`SummaryTableGalaxyDataset.test.ts`). */
function dataset(name: string, metadata: { column_types?: string[], column_names?: string[] }): DatasetRow {
  return {
    id: 42,
    owner_id: 'owner',
    history_id: 1,
    storage_object_id: 'object',
    storage_path: `owner/0b5e/${name}`,
    created_at: '2026-12-04T00:00:00Z',
    uuid: 'uuid',
    dataset_name: name,
    galaxy_metadata: { extension: 'tabular', ...metadata },
    annotation: null,
    galaxy_id: 'f2db41e1fa331b3e',
    state: 'ok',
  } as DatasetRow
}

/** The text of every cell of the drawn rows; `ns_stamps.tsv` has one column, so the empty row is told apart by its slot. */
function bodyRows(w: VueWrapper) {
  return w.findAll('tbody tr')
    .filter(tr => tr.findAll('td').length > 0 && !tr.find('td[data-slot="empty"]').exists())
    .map(tr => tr.findAll('td').map(td => td.text()))
}

function columnTitles(w: VueWrapper) {
  return w.findAll('thead th').map(th => th.find('span').text())
}

function rowCount(w: VueWrapper) {
  return w.find('p[aria-live="polite"]').text()
}

async function untilLoaded(w: VueWrapper, expected: string) {
  await vi.waitFor(() => {
    expect(rowCount(w)).toBe(expected)
    expect(bodyRows(w).length).toBeGreaterThan(0)
  }, { timeout: 15_000 })
}

function summaryOf(w: VueWrapper, column: string) {
  const index = columnTitles(w).indexOf(column)
  expect(index).toBeGreaterThanOrEqual(0)
  return w.findAll('thead th')[index]!.find('figure')
}

/** The total layer's bars of the histogram of `column`, once drawn. */
async function untilHistogram(w: VueWrapper, column: string) {
  await vi.waitFor(() => expect(summaryOf(w, column).findAll('svg [data-layer="filtered"] rect').length).toBeGreaterThan(0), { timeout: 15_000 })
  return summaryOf(w, column).findAll('svg [data-layer="total"] rect')
}

function caption(w: VueWrapper, column: string) {
  return summaryOf(w, column).find('figcaption').text()
}

async function point(w: VueWrapper, column: string, type: 'pointerdown' | 'pointermove' | 'pointerup', x: number) {
  summaryOf(w, column).find('svg').element.dispatchEvent(new PointerEvent(type, { clientX: x, bubbles: true, pointerId: 1 }))
  await nextTick()
}

async function drag(w: VueWrapper, column: string, from: number, to: number) {
  await point(w, column, 'pointerdown', from)
  await point(w, column, 'pointermove', (from + to) / 2)
  await point(w, column, 'pointermove', to)
  await point(w, column, 'pointerup', to)
}

async function openRange(w: VueWrapper, column: string) {
  await summaryOf(w, column).find('button[aria-label^="Filter range"]').trigger('click')
  return {
    from: summaryOf(w, column).find<HTMLInputElement>('input[aria-label^="From"]'),
    to: summaryOf(w, column).find<HTMLInputElement>('input[aria-label^="To"]'),
  }
}

function sortBy(w: VueWrapper, title: string) {
  return w.findAll('thead th')[columnTitles(w).indexOf(title)]!.find('button[data-sort]').trigger('click')
}

async function untilIds(w: VueWrapper, expected: string[]) {
  await vi.waitFor(() => expect(bodyRows(w).map(cells => cells[0])).toEqual(expected), { timeout: 15_000 })
}

/** The failures a column summary logged, each with its column. */
function histogramFailures(logged: { mock: { calls: unknown[][] } }) {
  return logged.mock.calls
    .map(([event]) => event as { action?: string, column?: string })
    .filter(event => event.action === 'summary_table:histogram_failed')
}

function placeholder(input: DOMWrapper<HTMLInputElement>) {
  return input.attributes('placeholder')
}

/**
 * What a sibling plot gets when it selects `expression` from `table`: the
 * values, in the table's order, or the message its read of them threw.
 */
async function siblingValues(table: string, expression: string) {
  let read: { values: unknown[] } | { failed: string } | undefined
  class Reader extends MosaicClient {
    override query() {
      return Query.from(table).select({ value: sql`${expression}` })
    }

    override queryResult(data: unknown) {
      try {
        read = { values: (data as { toArray: () => { value: unknown }[] }).toArray().map(row => row.value) }
      }
      catch (error) {
        read = { failed: (error as Error).message }
      }
      return this
    }

    override queryError(error: Error) {
      read = { failed: error.message }
      return this
    }
  }
  const reader = new Reader()
  siblings.push(reader)
  usePageEngine().coordinator.connect(reader)
  await vi.waitFor(() => expect(read).toBeDefined(), { timeout: 15_000 })
  return read
}

/** How many rows of `table` the filter `predicate` keeps, as a sibling's count would. */
async function rowsWhere(table: string, predicate: FilterExpr | null) {
  const counted = await usePageEngine().coordinator.query(Query.from(table).select({ n: count() }).where(predicate ?? []))
  return Number(counted.toArray()[0]!.n)
}

describe('a summary table over integers past 2⁵³', { timeout: 30_000 }, () => {
  it('shows a Galaxy int column\'s cells exactly, and summarises it (#294)', async () => {
    const logged = spy(vi.spyOn(log, 'error'))
    const w = await mountTable(galaxyDatasetSource(dataset('big_integer.tabular', { column_types: ['int', 'float'], column_names: [] })))
    await untilLoaded(w, '2 rows')

    expect(bodyRows(w)).toEqual([['9007199254740993', '1.5'], ['7', '0.25']])
    await untilHistogram(w, 'c1')
    await untilHistogram(w, 'c2')
    // Summarised as doubles: 2⁵³ + 1 reads as 2⁵³, shown from 10⁹ up in
    // scientific notation.
    expect(caption(w, 'c1')).toBe('7 to 9.007e+15')
    expect(caption(w, 'c2')).toBe('0.25 to 1.5')
    expect(histogramFailures(logged)).toEqual([])
  })

  it('keeps, summarises and brushes a Galaxy int column\'s values past 2⁶³ (#317)', async () => {
    const logged = spy(vi.spyOn(log, 'error'))
    const w = await mountTable(galaxyDatasetSource(dataset('hashes.tabular', { column_types: ['int'], column_names: [] })))
    await untilLoaded(w, '4 rows')

    expect(bodyRows(w)).toEqual([['18446744073709551615'], ['9223372036854775808'], ['9007199254740993'], ['12']])
    await untilHistogram(w, 'c1')
    expect(caption(w, 'c1')).toBe('12 to 1.845e+19')
    // No value read as empty, so the histogram draws no ∅ bar.
    expect(summaryOf(w, 'c1').find('[data-segment="empty"]').exists()).toBe(false)

    // The first bin's pixels hold 12 and 2⁵³ + 1, far below 2⁶³.
    await drag(w, 'c1', 0, 5)
    await untilLoaded(w, '2 of 4 rows')
    expect(bodyRows(w)).toEqual([['9007199254740993'], ['12']])
    expect(histogramFailures(logged)).toEqual([])
  })

  it('keeps, summarises and filters by typed bounds the values past 2⁶³ of a column a layout types integer (#317)', async () => {
    const logged = spy(vi.spyOn(log, 'error'))
    const w = await mountTable({ bucket: 'analysis_files', path: 'hashes.tsv', layout: { headerRow: 'first', types: ['integer'] } })
    await untilLoaded(w, '4 rows')

    expect(bodyRows(w)).toEqual([['18446744073709551615'], ['9223372036854775808'], ['9007199254740993'], ['12']])
    await untilHistogram(w, 'hash')
    expect(caption(w, 'hash')).toBe('12 to 1.845e+19')
    expect(summaryOf(w, 'hash').find('[data-segment="empty"]').exists()).toBe(false)

    // 2⁶³ is a double, so typed as the lower bound it keeps itself.
    const { from } = await openRange(w, 'hash')
    await from.setValue('9223372036854775808')
    await untilLoaded(w, '2 of 4 rows')
    expect(bodyRows(w)).toEqual([['18446744073709551615'], ['9223372036854775808']])
    expect(histogramFailures(logged)).toEqual([])
  })

  it('summarises nanosecond stamps, brushes them and filters them by typed bounds (#299)', async () => {
    const logged = spy(vi.spyOn(log, 'error'))
    const w = await mountTable({ bucket: 'analysis_files', path: 'ns_stamps.tsv', layout: { headerRow: 'first', types: ['integer'] } })
    await untilLoaded(w, '4 rows')

    expect(bodyRows(w).map(cells => cells[0])).toEqual(['1700000002000000000', '1700000000000000000', '1700000003000000000', '1700000001000000000'])
    const bars = await untilHistogram(w, 'stamp')
    expect(caption(w, 'stamp')).toBe('1.7e+18 to 1.7e+18')
    expect(bars[0]!.attributes('aria-label')).toMatch(/^1\.7e\+18 to 1\.7e\+18, 1 row, 25 %$/)
    expect(histogramFailures(logged)).toEqual([])

    // A brush over three quarters of the chart keeps the stamps to +2 s,
    // which it ends past. Once it ends, the inputs show the stamps it keeps,
    // read back from the rows, in full digits; the placeholders are in
    // scientific notation.
    const { from, to } = await openRange(w, 'stamp')
    expect(placeholder(from)).toBe('1.7e+18')
    expect(placeholder(to)).toBe('1.7e+18')
    await drag(w, 'stamp', 0, 150)
    await untilLoaded(w, '3 of 4 rows')
    await vi.waitFor(() => {
      expect(from.element.value).toBe('1700000000000000000')
      expect(to.element.value).toBe('1700000002000000000')
    }, { timeout: 10_000 })

    // Typed bounds keep the stamps from +1 s to +2 s.
    await from.setValue('1700000001000000000')
    await untilLoaded(w, '2 of 4 rows')
    expect(bodyRows(w).map(cells => cells[0]).sort()).toEqual(['1700000001000000000', '1700000002000000000'])
    expect(histogramFailures(logged)).toEqual([])
  })

  it('shows a Parquet UBIGINT column\'s cells exactly, and sorts them as numbers', async () => {
    const logged = spy(vi.spyOn(log, 'error'))
    const w = await mountTable({ bucket: 'analysis_files', path: 'huge_integers.parquet' })
    await untilLoaded(w, '4 rows')

    expect(bodyRows(w)).toEqual([['1', '18446744073709551615'], ['2', '9007199254740993'], ['3', ''], ['4', '12']])
    await untilHistogram(w, 'hash')
    expect(caption(w, 'hash')).toBe('12 to 1.845e+19')

    // As text, 18446744073709551615 would come before 9007199254740993.
    await sortBy(w, 'hash')
    await untilIds(w, ['4', '2', '1', '3'])
    await sortBy(w, 'hash')
    await untilIds(w, ['1', '2', '4', '3'])
    expect(histogramFailures(logged)).toEqual([])
  })

  it('shows a HUGEINT column\'s cells exactly, and summarises it', async () => {
    const logged = spy(vi.spyOn(log, 'error'))
    const w = await mountTable({ bucket: 'analysis_files', path: 'huge_integers.csv' })
    await untilLoaded(w, '3 rows')

    const described = await usePageEngine().coordinator.query(
      `SELECT data_type FROM information_schema.columns WHERE column_name = 'total'`,
    )
    expect(described.toArray().map(row => row.data_type)).toContain('HUGEINT')
    expect(bodyRows(w)).toEqual([['1', '170141183460469231731687303715884105727'], ['2', '-9007199254740993'], ['3', '12']])
    await untilHistogram(w, 'total')
    expect(caption(w, 'total')).toBe('−9.007e+15 to 1.701e+38')
    expect(histogramFailures(logged)).toEqual([])
  })

  it('reads a UHUGEINT column\'s rows and summary', async () => {
    const { coordinator } = usePageEngine()
    await coordinator.exec(`CREATE OR REPLACE TABLE uhugeint_values AS SELECT * FROM (VALUES (340282366920938463463374607431768211455::UHUGEINT), (3::UHUGEINT)) AS t(big)`)
    const selection = Selection.crossfilter()
    const rows = connectSummaryTableRows({ coordinator, table: 'uhugeint_values', selection })
    const histogram = connectColumnHistogram({ coordinator, table: 'uhugeint_values', column: 'big', type: 'UHUGEINT', selection })
    // Torn down however the test ends: a table left behind would outlive it.
    try {
      wrapper = await mountSuspended(SummaryTableHistogram, { props: { histogram, column: 'big' } })
      const w = wrapper

      await vi.waitFor(() => expect(rows.rows.value.map(row => row.big)).toEqual(['340282366920938463463374607431768211455', '3']), { timeout: 10_000 })
      await vi.waitFor(() => expect(w.find('figcaption').text()).toBe('3 to 3.403e+38'), { timeout: 10_000 })
      expect(rows.error.value).toBeUndefined()
      expect(histogram.error.value).toBeUndefined()
    }
    finally {
      wrapper?.unmount()
      wrapper = undefined
      histogram.destroy()
      rows.destroy()
      await coordinator.exec('DROP TABLE uhugeint_values')
    }
  })

  // 2⁵³ + 3 is no double: it reads as 2⁵³ + 4, which a brush shows and a
  // reader may type back. Compared exactly, that bound would drop it (R1).
  it('keeps, typed back, the value a brush shows for an integer that is no double', async () => {
    const { coordinator } = usePageEngine()
    await coordinator.exec(`CREATE OR REPLACE TABLE odd_big_values AS SELECT * FROM (VALUES (9007199254740995::BIGINT), (12::BIGINT)) AS t(big)`)
    const selection = Selection.crossfilter()
    const histogram = connectColumnHistogram({ coordinator, table: 'odd_big_values', column: 'big', type: 'BIGINT', selection })
    /** The rows the column's filter leaves, as another summary counts them. */
    const kept = async () => {
      const result = await coordinator.query(
        Query.from('odd_big_values').select({ n: count() }).where(selection.predicate({} as never) as never),
        { cache: false },
      )
      return Number(result.toArray()[0]!.n)
    }
    try {
      await vi.waitFor(() => expect(histogram.bins.value).toBeDefined(), { timeout: 10_000 })
      const shown = await histogram.keptBy([histogram.bins.value!.min, histogram.bins.value!.max])
      expect(shown?.map(String)).toEqual(['12', '9007199254740996'])

      histogram.filterBetween(shown![1], undefined)
      expect(await kept()).toBe(1)
      histogram.filterBetween(undefined, shown![1])
      expect(await kept()).toBe(2)
    }
    finally {
      histogram.destroy()
      await coordinator.exec('DROP TABLE odd_big_values')
    }
  })

  // Decision 7 holds in every column of numbers, from 10⁹ exactly (R2).
  it('labels a decimal column in scientific notation from 10⁹ up, and as before below it', async () => {
    const { coordinator } = usePageEngine()
    await coordinator.exec(`CREATE OR REPLACE TABLE threshold_values AS SELECT * FROM (VALUES (999999999.5::DOUBLE), (1e9::DOUBLE)) AS t(score)`)
    const histogram = connectColumnHistogram({ coordinator, table: 'threshold_values', column: 'score', type: 'DOUBLE', selection: Selection.crossfilter() })
    try {
      wrapper = await mountSuspended(SummaryTableHistogram, { props: { histogram, column: 'score' } })
      const w = wrapper
      await vi.waitFor(() => expect(w.find('figcaption').text()).toBe('999,999,999.5 to 1e+9'), { timeout: 10_000 })
    }
    finally {
      wrapper?.unmount()
      wrapper = undefined
      histogram.destroy()
      await coordinator.exec('DROP TABLE threshold_values')
    }
  })

  it('keeps the rows, their count and the other summaries when one column summary fails', async () => {
    const logged = spy(vi.spyOn(log, 'error').mockImplementation(() => {}))
    const { coordinator } = usePageEngine()
    const query = coordinator.query.bind(coordinator)
    // The extremes of `c2` cannot be read.
    spy(vi.spyOn(coordinator, 'query')).mockImplementation(((sql: unknown, options?: object) => {
      if (String(sql).includes('FILTER (WHERE') && String(sql).includes('"c2"'))
        return Promise.reject(new Error('c2 refused')) as never
      return query(sql as never, options as never)
    }) as typeof coordinator.query)
    const w = await mountTable(galaxyDatasetSource(dataset('big_integer.tabular', { column_types: ['int', 'float'], column_names: [] })))
    await untilLoaded(w, '2 rows')

    await vi.waitFor(() => expect(w.findAll('thead th')[1]!.text()).toContain('No summary: c2 refused'), { timeout: 15_000 })
    await untilHistogram(w, 'c1')
    expect(rowCount(w)).toBe('2 rows')
    expect(bodyRows(w)).toEqual([['9007199254740993', '1.5'], ['7', '0.25']])
    expect(histogramFailures(logged).map(event => event.column)).toEqual(['c2'])
  })

  it('narrows a sibling plot by a brush over a column past 2⁵³ (#288)', async () => {
    const selection = Selection.crossfilter()
    let table: string | undefined
    const w = await mountTable(
      { bucket: 'analysis_files', path: 'ns_stamps.tsv', layout: { headerRow: 'first', types: ['integer'] } },
      { selection, onTableName: (name: string | undefined) => (table = name) },
    )
    await untilLoaded(w, '4 rows')
    await untilHistogram(w, 'stamp')
    await vi.waitFor(() => expect(table).toBeDefined(), { timeout: 15_000 })

    class RowCounter extends MosaicClient {
      count: number | undefined
      override query(filter?: unknown) {
        return Query.from(table!).select({ n: count() }).where((filter ?? []) as never)
      }

      override queryResult(data: unknown) {
        this.count = Number((data as { toArray: () => { n: unknown }[] }).toArray()[0]!.n)
        return this
      }
    }
    const sibling = new RowCounter(selection)
    siblings.push(sibling)
    usePageEngine().coordinator.connect(sibling)
    await vi.waitFor(() => expect(sibling.count).toBe(4), { timeout: 15_000 })

    // The first bin's pixels hold the first stamp alone.
    await drag(w, 'stamp', 0, 5)
    await untilLoaded(w, '1 of 4 rows')
    await vi.waitFor(() => expect(sibling.count).toBe(1), { timeout: 15_000 })
  })

  // What the results-views page tells a sibling's author (#315): a 64-bit
  // integer from ±2⁵³ throws as it is read, a 128-bit one reads rounded (or,
  // for a UHUGEINT from 2¹²⁷, wrapped negative), and a cast is the way out.
  it('reads a Galaxy int column\'s values past 2⁵³ in a sibling plot only through a cast (#315)', async () => {
    let table: string | undefined
    const w = await mountTable(
      galaxyDatasetSource(dataset('big_integer.tabular', { column_types: ['int', 'float'], column_names: [] })),
      { onTableName: (name: string | undefined) => (table = name) },
    )
    await untilLoaded(w, '2 rows')
    await vi.waitFor(() => expect(table).toBeDefined(), { timeout: 15_000 })

    expect(await siblingValues(table!, 'c1')).toEqual({ failed: 'BigInt exceeds integer number representation: 9007199254740993' })
    expect(await siblingValues(table!, 'c1::VARCHAR')).toEqual({ values: ['9007199254740993', '7'] })
    expect(await siblingValues(table!, 'c1::DOUBLE')).toEqual({ values: [9007199254740992, 7] })
    // A point filter on the value read as a double names no row (R3); on the
    // text read through VARCHAR, it names its row.
    expect(await rowsWhere(table!, clausePoint('c1', 9007199254740992, { source: {} }).predicate)).toBe(0)
    expect(await rowsWhere(table!, clausePoint('c1', '9007199254740993', { source: {} }).predicate)).toBe(1)
  })

  it('reads a BIGINT or UBIGINT from ±2⁵³ in a sibling plot as failing, and a HUGEINT or UHUGEINT as rounded or wrapped (#315)', async () => {
    const { coordinator } = usePageEngine()
    // −2⁵³ and 2⁵³ are the first values flechette refuses (R2); 2¹²⁸ − 1 is a
    // UHUGEINT past 2¹²⁷, which reads as a wrong negative number (R1).
    await coordinator.exec(`CREATE OR REPLACE TABLE sibling_integers AS SELECT * FROM (VALUES
      (-9007199254740992::BIGINT, 9007199254740992::UBIGINT, 9007199254740993::HUGEINT, 9007199254740993::UHUGEINT),
      (7::BIGINT, 7::UBIGINT, 7::HUGEINT, 340282366920938463463374607431768211455::UHUGEINT)) AS t(i64, u64, i128, u128)`)
    try {
      expect(await siblingValues('sibling_integers', 'i64')).toEqual({ failed: 'BigInt exceeds integer number representation: -9007199254740992' })
      expect(await siblingValues('sibling_integers', 'u64')).toEqual({ failed: 'BigInt exceeds integer number representation: 9007199254740992' })
      expect(await siblingValues('sibling_integers', 'i128')).toEqual({ values: [9007199254740992, 7] })
      expect(await siblingValues('sibling_integers', 'u128')).toEqual({ values: [9007199254740992, -1] })
      expect(await siblingValues('sibling_integers', 'i128::VARCHAR')).toEqual({ values: ['9007199254740993', '7'] })
      expect(await siblingValues('sibling_integers', 'u128::VARCHAR')).toEqual({ values: ['9007199254740993', '340282366920938463463374607431768211455'] })
    }
    finally {
      await coordinator.exec('DROP TABLE sibling_integers')
    }
  })
})
