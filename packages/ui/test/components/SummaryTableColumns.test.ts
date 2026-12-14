import type { VueWrapper } from '@vue/test-utils'
import type { VNode } from 'vue'
import type { SummaryTableRow } from '../../app/composables/summaryTable/summaryTableRows'
import type { SummaryTableColumns, SummaryTableColumnType, SummaryTableSource } from '../../app/types/summaryTable'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { mockNuxtImport, mountSuspended } from '@nuxt/test-utils/runtime'
import { clausePoint, Selection } from '@uwdata/mosaic-core'
import { log } from 'evlog/client'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { h, nextTick } from 'vue'
import SummaryTable from '../../app/components/summary-table/SummaryTable.vue'
import { binsOver } from '../../app/composables/summaryTable/columnHistogram'
import { usePageEngine } from '../../app/composables/usePageEngine'
import { createNodeDuckDB } from '../nodeDuckDB'

/**
 * The columns configuration and sorting of a summary table (#286), mounted
 * over real files in a real DuckDB (`test/nodeDuckDB.ts`). Storage is the
 * only thing faked.
 *
 * `columns.tsv`, read as a Galaxy tabular dataset with a header row: 5 rows
 * of `id` (1 to 5), `system` (Thoeris, Gabija, Zorya, Thoeris, Wadjet),
 * `hits` (12, 3, NA, 7, 25) and `accession` (NP_A to NP_E).
 *
 * `decimals.tsv` and `whole.tsv`: 3 rows of `id` and a text `score`, which
 * holds 2, 3.5 and 0x10, or 2, 1e20 and 0x10. DuckDB reads 0x10 as the
 * BIGINT 16 but as no DOUBLE, so as no number, and 1e20 as no BIGINT but as
 * the HUGEINT 10²⁰ (#317).
 *
 * `sniffed.csv`: 3 rows of `id` and `count` (12, NA, 7), which DuckDB detects
 * as text. `dates.csv`: 2 rows of `id` and `day`, which it detects as dates.
 *
 * `times.csv`: 3 rows of `id`, `day` (a DATE), `at` (a TIMESTAMP), `clock`
 * (a TIME) and `zoned` (a TIMESTAMP WITH TIME ZONE, at offsets +02, +00 and
 * -05). DuckDB-WASM, here as in the browser, loads no ICU, so it writes a
 * zoned timestamp in UTC. `times.parquet`: 3 rows of `id`, `day` (2024-01-15,
 * 44 BC and 100 BC, whose text sorts against their time order) and `at_ns`
 * (a TIMESTAMP_NS, NULL in row 3) and `span` (an INTERVAL: 2 days, 10 days,
 * NULL). `nested.parquet`: 3 rows of `id`, `systems` (a list of text), `hit`
 * (a STRUCT of `gene` and `pos`), `price` (a DECIMAL(10,2)), `wide` (a
 * DECIMAL(38,0), past 2⁵³ in row 1) and `bytes` (a BLOB), all NULL in row 3.
 *
 * `empties.parquet`: 7 rows. `name` is NULL in row 2 and an empty string in
 * row 3; `score` is NULL in row 2 and NaN in row 3.
 *
 * `ties.tsv` and `ties.parquet`: the same 250 rows of `id` (1 to 250),
 * `system` (5 values) and `hits` (0, 1 or 2), so a sort by `hits` ties about
 * 83 rows on each value, across pages of 100.
 *
 * `flags.csv`: 3 rows of `id` and `flag` (true, false, true), which DuckDB
 * detects as true/false. `text_columns.parquet`: `columns.tsv` with every
 * column stored as text.
 *
 * `ties_rowid.tsv`: `ties.tsv` with a column of its own named `rowid`
 * (`id * 7 % 10`), which hides DuckDB's `rowid` unless moved aside.
 *
 * `single_floats.parquet`: 4 rows of `id` (INTEGER) and `score` (FLOAT, 32
 * bits: 5, 1.5, NaN, NULL).
 *
 * `values.parquet`: 3 rows of `id` (INTEGER, 1 to 3), `ok` (BOOLEAN: true,
 * false, NULL) and `ratio` (FLOAT, 32 bits: 1.1, 0.3, NULL).
 *
 * `row_clash.csv`, which its test writes: 3 rows of `id` (1 to 3), `system`
 * (Thoeris, Gabija, Thoeris) and a column named as the table's row column,
 * counting down.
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
      [signedUrl('empties.parquet')]: fixture('empties.parquet'),
      [signedUrl('ties.parquet')]: fixture('ties.parquet'),
      [signedUrl('text_columns.parquet')]: fixture('text_columns.parquet'),
      [signedUrl('times.parquet')]: fixture('times.parquet'),
      [signedUrl('nested.parquet')]: fixture('nested.parquet'),
      [signedUrl('values.parquet')]: fixture('values.parquet'),
      [signedUrl('single_floats.parquet')]: fixture('single_floats.parquet'),
    }),
  })
}, 30_000)

let wrapper: VueWrapper | undefined

afterEach(() => {
  wrapper?.unmount()
  wrapper = undefined
  written.clear()
})

/** `columns.tsv`, every column read as text unless `types` says otherwise. */
function columnsSource(types?: SummaryTableColumnType[]): SummaryTableSource {
  return { bucket: 'analysis_files', path: 'columns.tsv', layout: { headerRow: 'first', types } }
}

async function mountTable(props: { source?: SummaryTableSource, columns?: SummaryTableColumns, selection?: Selection } = {}, slots: Record<string, (props: { row: { original: SummaryTableRow } }) => VNode> = {}) {
  wrapper = await mountSuspended(SummaryTable, {
    props: { source: columnsSource(), ...props },
    slots,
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

/**
 * Wait for the row count, the rows and every column summary: a table
 * unmounted before its summaries are drawn has them query a dropped table.
 */
async function untilLoaded(w: VueWrapper, rowCount: string) {
  await vi.waitFor(() => {
    expect(w.text()).toContain(rowCount)
    expect(bodyRows(w).length).toBeGreaterThan(0)
    expect(w.findAll('thead th').every(th => th.find('figure').exists())).toBe(true)
  }, { timeout: 15_000 })
}

/** The kind of summary drawn in the header of `title`, once one is drawn. */
async function summaryKind(w: VueWrapper, title: string) {
  let kind: string | undefined
  await vi.waitFor(() => {
    const index = columnTitles(w).indexOf(title)
    expect(index).toBeGreaterThanOrEqual(0)
    kind = w.findAll('thead th')[index]!.find('figure').attributes('data-summary')
    expect(kind).toBeDefined()
  }, { timeout: 15_000 })
  return kind
}

describe('the columns configuration', { timeout: 30_000 }, () => {
  it('titles, orders and hides columns as configured', async () => {
    const w = await mountTable({
      columns: {
        accession: { title: 'Protein', order: 0 },
        system: { title: 'Defence system', order: 1 },
        hits: { hidden: true },
      },
    })
    await untilLoaded(w, '5 rows')

    // Ordered columns first, by `order`; the rest in the file's order.
    expect(columnTitles(w)).toEqual(['Protein', 'Defence system', 'id'])
    expect(bodyRows(w)[0]).toEqual(['NP_A', 'Thoeris', '1'])
  })

  it('still narrows the rows by a filter on a hidden column set in the shared filter state', async () => {
    const selection = Selection.crossfilter()
    const w = await mountTable({ columns: { system: { hidden: true } }, selection })
    await untilLoaded(w, '5 rows')
    expect(columnTitles(w)).toEqual(['id', 'hits', 'accession'])

    // As a sibling plot on the page would set it.
    selection.update(clausePoint('system', 'Thoeris', { source: {} }))

    await vi.waitFor(() => {
      expect(w.text()).toContain('2 of 5 rows')
      expect(bodyRows(w).map(cells => cells[0])).toEqual(['1', '4'])
    }, { timeout: 15_000 })
  })

  it('summarises a text column of numbers as numbers when told to, its NA as empty', async () => {
    // Every column is read as text: `hits` is one of categories by default.
    const plain = await mountTable()
    await untilLoaded(plain, '5 rows')
    expect(await summaryKind(plain, 'hits')).toBe('categories')
    plain.unmount()

    const w = await mountTable({ columns: { hits: { kind: 'numbers' } } })
    await untilLoaded(w, '5 rows')

    expect(await summaryKind(w, 'hits')).toBe('histogram')
    expect(bodyRows(w).map(cells => cells[2])).toEqual(['12', '3', '', '7', '25'])
    // NA reads as no number: one empty cell, drawn as the ∅ bar.
    await vi.waitFor(() => expect(w.find('thead [data-summary="histogram"] [data-segment="empty"]').exists()).toBe(true), { timeout: 15_000 })
    // Read as whole numbers, so binned by whole steps, not as decimals.
    const whole = binsOver(3, 25, true).count
    expect(whole).not.toBe(binsOver(3, 25, false).count)
    expect(w.findAll('thead [data-summary="histogram"] svg:not([data-segment]) [data-layer="total"] rect')).toHaveLength(whole)
  })

  it('reads a column told to be numbers as decimal numbers when one of its values is not whole', async () => {
    // `decimals.tsv`: `score` holds 2, 3.5 and 0x10, which DuckDB reads as a
    // whole number but not as a decimal one, so as no number.
    const w = await mountTable({
      source: { bucket: 'analysis_files', path: 'decimals.tsv', layout: { headerRow: 'first' } },
      columns: { score: { kind: 'numbers' } },
    })
    await untilLoaded(w, '3 rows')

    expect(await summaryKind(w, 'score')).toBe('histogram')
    expect(bodyRows(w).map(cells => cells[1])).toEqual(['2', '3.5', ''])
  })

  it('reads a whole number past 2⁶³ exactly, and 0x10 as no number (#317)', async () => {
    const w = await mountTable({
      source: { bucket: 'analysis_files', path: 'whole.tsv', layout: { headerRow: 'first' } },
      columns: { score: { kind: 'numbers' } },
    })
    await untilLoaded(w, '3 rows')

    expect(await summaryKind(w, 'score')).toBe('histogram')
    expect(bodyRows(w).map(cells => cells[1])).toEqual(['2', '100000000000000000000', ''])
  })

  it('reads numbers into a text column of a CSV file whose types DuckDB detected', async () => {
    const source: SummaryTableSource = { bucket: 'analysis_files', path: 'sniffed.csv' }
    const plain = await mountTable({ source })
    await untilLoaded(plain, '3 rows')
    expect(await summaryKind(plain, 'count')).toBe('categories')
    plain.unmount()

    const w = await mountTable({ source, columns: { count: { kind: 'numbers' } } })
    await untilLoaded(w, '3 rows')

    expect(await summaryKind(w, 'count')).toBe('histogram')
    expect(bodyRows(w).map(cells => cells[1])).toEqual(['12', '', '7'])
  })

  it('reads numbers into a text column of a Parquet file, and still searches the others', async () => {
    const w = await mountTable({
      source: { bucket: 'analysis_files', path: 'text_columns.parquet' },
      columns: { hits: { kind: 'numbers' } },
    })
    await untilLoaded(w, '5 rows')

    expect(await summaryKind(w, 'hits')).toBe('histogram')
    expect(bodyRows(w).map(cells => cells[2])).toEqual(['12', '3', '', '7', '25'])
    await untilSearched(w, 'gabija', '1 of 5 rows')
    expect(bodyRows(w).map(cells => cells[0])).toEqual(['2'])
  })

  it('reads a column of true/false as numbers when told to', async () => {
    const source: SummaryTableSource = { bucket: 'analysis_files', path: 'flags.csv' }
    const plain = await mountTable({ source })
    await untilLoaded(plain, '3 rows')
    expect(await summaryKind(plain, 'flag')).toBe('categories')
    plain.unmount()

    const w = await mountTable({ source, columns: { flag: { kind: 'numbers' } } })
    await untilLoaded(w, '3 rows')

    expect(await summaryKind(w, 'flag')).toBe('histogram')
    expect(bodyRows(w).map(cells => cells[1])).toEqual(['1', '0', '1'])
  })

  it('leaves a column of dates as categories when told it holds numbers, and tells the developer', async () => {
    const warn = vi.spyOn(log, 'warn')
    const w = await mountTable({
      source: { bucket: 'analysis_files', path: 'dates.csv' },
      columns: { day: { kind: 'numbers' } },
    })
    await untilLoaded(w, '2 rows')

    // Loaded, its dates kept: no cell is empty.
    expect(await summaryKind(w, 'day')).toBe('categories')
    expect(bodyRows(w).map(cells => cells[1]).every(Boolean)).toBe(true)
    expect(warn).toHaveBeenCalledWith(expect.objectContaining({ action: 'summary_table:numbers_ignored', column: 'day', type: 'DATE' }))
    warn.mockRestore()
  })

  it('draws a date, a time and a timestamp as the file writes them, and sorts them in time order', async () => {
    const w = await mountTable({ source: { bucket: 'analysis_files', path: 'times.csv' } })
    await untilLoaded(w, '3 rows')

    expect(bodyRows(w)).toEqual([
      ['1', '2024-01-15', '2024-01-15 10:30:00', '08:05:00', '2024-01-15 08:30:00+00'],
      ['2', '2023-12-31', '2023-12-31 23:59:59', '23:59:59', '2023-12-31 23:59:59+00'],
      ['3', '2024-02-01', '2024-02-01 00:00:00', '00:00:01', '2024-02-01 05:00:00+00'],
    ])
    // A date column's categories name its values the same way.
    expect(summaryOf(w, 'day').findAll('[data-layer="total"] rect[data-value]').map(rect => rect.attributes('data-value')).sort())
      .toEqual(['2023-12-31', '2024-01-15', '2024-02-01'])

    // Each column's ascending order, then descending, then the file's again.
    const ascending: Record<string, string[]> = { day: ['2', '1', '3'], at: ['2', '1', '3'], clock: ['3', '1', '2'], zoned: ['2', '1', '3'] }
    for (const [title, ids] of Object.entries(ascending)) {
      await sortBy(w, title)
      await untilIds(w, ids)
      await sortBy(w, title)
      await untilIds(w, ids.toReversed())
      await sortBy(w, title)
      await untilIds(w, ['1', '2', '3'])
    }
  })

  it('draws a list, a struct, a decimal and a blob cell as DuckDB writes them, as their column summary names them', async () => {
    const w = await mountTable({ source: { bucket: 'analysis_files', path: 'nested.parquet' } })
    await untilLoaded(w, '3 rows')

    // Not as JavaScript writes what Arrow hands over: `Thoeris,Gabija`,
    // `[object Object]`, 1.1, 1.2345678901234568e+22 and `97,98`.
    expect(bodyRows(w)).toEqual([
      ['1', '[Thoeris, Gabija]', '{\'gene\': thsA, \'pos\': 12}', '1.10', '12345678901234567890123', 'ab'],
      ['2', '[Zorya]', '{\'gene\': zorA, \'pos\': 3}', '2.50', '5', 'cd'],
      ['3', '', '', '', '', ''],
    ])
    // The text a cell draws is the one its column summary labels and picks.
    const systems = w.findAll('thead th')[1]!
    expect(systems.findAll('[data-layer="total"] rect[data-value]').map(rect => rect.attributes('data-value')))
      .toEqual(['[Thoeris, Gabija]', '[Zorya]'])
  })

  it('hands a cell slot an integer, a true/false and a floating-point cell as the value it is, a 32-bit one as DuckDB writes it', async () => {
    const seen: unknown[][] = []
    const w = await mountTable({ source: { bucket: 'analysis_files', path: 'values.parquet' } }, {
      'id-cell': ({ row }) => {
        seen[Number(row.original.id) - 1] = [row.original.id, row.original.ok, row.original.ratio]
        return h('span', String(row.original.id))
      },
    })
    await untilLoaded(w, '3 rows')

    // Numbers and true/false, not their text. Arrow hands a 32-bit float
    // over widened: 1.1 as 1.100000023841858, 0.3 as 0.30000001192092896.
    expect(seen).toEqual([[1, true, 1.1], [2, false, 0.3], [3, null, null]])
    expect(bodyRows(w)).toEqual([['1', 'true', '1.1'], ['2', 'false', '0.3'], ['3', '', '']])
  })

  it('draws a floating-point column made categories as DuckDB writes it, as its column summary names it (#318)', async () => {
    // A Galaxy `float` column, read as DOUBLE: JavaScript would draw 10, 5,
    // 100000000000000000000, 1e-7 and Infinity.
    written.set('floats.tsv', 'id\tscore\n1\t10\n2\t5\n3\t1e20\n4\t1e-7\n5\tinf\n6\tnan\n')
    const seen: unknown[] = []
    const w = await mountTable({
      source: { bucket: 'analysis_files', path: 'floats.tsv', layout: { headerRow: 'first', types: ['integer', 'decimal'] } },
      columns: { score: { kind: 'categories', searchable: true } },
    }, {
      'score-cell': ({ row }) => {
        seen[Number(row.original.id) - 1] = row.original.score
        return h('span', String(row.original.score ?? ''))
      },
    })
    await untilLoaded(w, '6 rows')

    const drawn = ['10.0', '5.0', '1e+20', '1e-07', 'inf']
    expect(bodyRows(w).map(cells => cells[1])).toEqual([...drawn, ''])
    // A cell slot gets that text, and NaN as no value, as the ∅ segment counts it.
    expect(seen).toEqual([...drawn, null])
    await vi.waitFor(() => expect(summaryOf(w, 'score').findAll('[data-layer="total"] rect[data-value]').map(rect => rect.attributes('data-value')).sort())
      .toEqual(drawn.toSorted()), { timeout: 15_000 })
    // NaN is one empty cell, not a `nan` value.
    expect(summaryOf(w, 'score').find('[data-layer="total"] rect[data-segment="empty"]').exists()).toBe(true)

    // Picking a segment keeps the rows that draw its text.
    pickSegment(w, 'score', '5.0')
    await untilRowCount(w, '1 of 6 rows')
    expect(bodyRows(w).map(cells => cells[1])).toEqual(['5.0'])
    await clearFiltersButton(w)!.trigger('click')
    await untilRowCount(w, '6 rows')
    // Picking ∅ keeps the NaN row.
    const empty = summaryOf(w, 'score').find('[data-layer="total"] rect[data-segment="empty"]')
    summaryOf(w, 'score').find('svg').element.dispatchEvent(new MouseEvent('click', {
      clientX: Number(empty.attributes('x')) + Number(empty.attributes('width')) / 2,
      bubbles: true,
    }))
    await untilRowCount(w, '1 of 6 rows')
    expect(bodyRows(w).map(cells => cells[0])).toEqual(['6'])
    await clearFiltersButton(w)!.trigger('click')
    await untilRowCount(w, '6 rows')

    // The search finds the text a cell draws.
    await untilSearched(w, '1e+20', '1 of 6 rows')
    expect(bodyRows(w).map(cells => cells[1])).toEqual(['1e+20'])
    // NaN draws nothing, so is no text to find.
    await untilSearched(w, 'nan', '0 of 6 rows')
    await untilSearched(w, '', '6 rows')

    // Sorted by number, not by the text drawn: 1e-07 < 5.0 < 10.0 < 1e+20 < inf, NaN last.
    await sortBy(w, 'score')
    await untilIds(w, ['4', '2', '1', '3', '5', '6'])
  })

  it('draws a 32-bit floating-point column made categories as DuckDB writes it (#318)', async () => {
    // `single_floats.parquet`: `score` FLOAT, 5, 1.5, NaN and NULL. Read back
    // as a number, 5 would draw `5` where its summary says `5.0`.
    const w = await mountTable({ source: { bucket: 'analysis_files', path: 'single_floats.parquet' }, columns: { score: { kind: 'categories' } } })
    await untilLoaded(w, '4 rows')

    expect(bodyRows(w).map(cells => cells[1])).toEqual(['5.0', '1.5', '', ''])
    await vi.waitFor(() => expect(summaryOf(w, 'score').findAll('[data-layer="total"] rect[data-value]').map(rect => rect.attributes('data-value')).sort())
      .toEqual(['1.5', '5.0']), { timeout: 15_000 })
  })

  it('goes back to the first row when a kind change redraws the rows, and only then (#318)', async () => {
    const lines = Array.from({ length: 250 }, (_, i) => `${i + 1}\t${['Thoeris', 'Gabija'][i % 2]}\t${i % 3}`)
    written.set('scrolled.tsv', `id\tsystem\thits\n${lines.join('\n')}\n`)
    const source: SummaryTableSource = { bucket: 'analysis_files', path: 'scrolled.tsv', layout: { headerRow: 'first', types: ['integer', 'text', 'decimal'] } }
    const w = await mountTable({ source })
    await untilLoaded(w, '250 rows')
    const root = () => w.find('table').element.closest<HTMLElement>('[data-slot="root"]')!
    await scrollToRow(w, 240)
    await vi.waitFor(() => expect(bodyRows(w).map(cells => cells[0])).toContain('240'), { timeout: 15_000 })

    // A text column made categories draws nothing otherwise: the rows and the view stay.
    await w.setProps({ source, columns: { system: { kind: 'categories' } } })
    await nextTick()
    await new Promise(resolve => setTimeout(resolve, 200))
    expect(root().scrollTop).toBe(240 * 65)
    expect(bodyRows(w).map(cells => cells[0])).toContain('240')

    // A floating-point column made categories redraws the rows, from the first.
    await w.setProps({ source, columns: { system: { kind: 'categories' }, hits: { kind: 'categories' } } })
    await vi.waitFor(() => expect(root().scrollTop).toBe(0), { timeout: 15_000 })
    // A browser announces the new position with a scroll event; happy-dom does not.
    root().dispatchEvent(new Event('scroll'))
    await vi.waitFor(() => expect(bodyRows(w)[0]).toEqual(['1', 'Thoeris', '0.0']), { timeout: 15_000 })
  })

  it('redraws a floating-point column\'s cells as its kind changes, without loading the table again (#318)', async () => {
    written.set('floats.tsv', 'id\tscore\n1\t10\n2\t5\n3\tnan\n')
    const fetched = vi.spyOn(globalThis, 'fetch')
    const w = await mountTable({ source: { bucket: 'analysis_files', path: 'floats.tsv', layout: { headerRow: 'first', types: ['integer', 'decimal'] } } })
    await untilLoaded(w, '3 rows')
    const scores = () => bodyRows(w).map(cells => cells[1])
    // Numbers, drawn as JavaScript writes them, NaN as nothing.
    expect(scores()).toEqual(['10', '5', ''])
    const loads = fetched.mock.calls.length

    await w.setProps({ columns: { score: { kind: 'categories' } } })
    await vi.waitFor(() => expect(scores()).toEqual(['10.0', '5.0', '']), { timeout: 15_000 })

    await w.setProps({ columns: {} })
    await vi.waitFor(() => expect(scores()).toEqual(['10', '5', '']), { timeout: 15_000 })
    expect(fetched.mock.calls.length).toBe(loads)
  })

  it('sorts dates and durations by time, not by the text drawn for them', async () => {
    const w = await mountTable({ source: { bucket: 'analysis_files', path: 'times.parquet' } })
    await untilLoaded(w, '3 rows')

    expect(bodyRows(w)).toEqual([
      ['1', '2024-01-15', '2024-01-15 10:30:00.123456789', '2 days'],
      ['2', '0044-03-15 (BC)', '2023-12-31 23:59:59.5', '10 days'],
      ['3', '0100-01-01 (BC)', '', ''],
    ])

    // As text, 0044 BC would come before 0100 BC.
    await sortBy(w, 'day')
    await untilIds(w, ['3', '2', '1'])
    await sortBy(w, 'day')
    await untilIds(w, ['1', '2', '3'])
    await sortBy(w, 'day')

    // The empty cell last either way.
    await sortBy(w, 'at_ns')
    await untilIds(w, ['2', '1', '3'])
    await sortBy(w, 'at_ns')
    await untilIds(w, ['1', '2', '3'])
    await sortBy(w, 'at_ns')

    // As text, 10 days would come before 2 days.
    await sortBy(w, 'span')
    await untilIds(w, ['1', '2', '3'])
    await sortBy(w, 'span')
    await untilIds(w, ['2', '1', '3'])
  })

  it('offers to clear a filter the shared filter state held before the table loaded', async () => {
    const selection = Selection.crossfilter()
    selection.update(clausePoint('system', 'Thoeris', { source: {} }))
    const w = await mountTable({ selection })
    await untilLoaded(w, '2 of 5 rows')

    expect(w.findAll('button').some(button => button.text() === 'Clear filters')).toBe(true)
  })

  it('summarises a column of numbers as categories when told to', async () => {
    const source = columnsSource(['integer', 'text', 'integer', 'text'])
    const plain = await mountTable({ source })
    await untilLoaded(plain, '5 rows')
    expect(await summaryKind(plain, 'id')).toBe('histogram')
    plain.unmount()

    const w = await mountTable({ source, columns: { id: { kind: 'categories' } } })
    await untilLoaded(w, '5 rows')

    expect(await summaryKind(w, 'id')).toBe('categories')
    expect(await summaryKind(w, 'hits')).toBe('histogram')
  })

  it('searches a text column unless told not to, and another column when told to', async () => {
    const source = columnsSource(['integer', 'text', 'integer', 'text'])
    const plain = await mountTable({ source })
    await untilLoaded(plain, '5 rows')
    // `np_` is in every accession, `5` only in row 5's `id`.
    await untilSearched(plain, 'np_', '5 rows')
    await untilSearched(plain, '5', '0 of 5 rows')
    plain.unmount()

    const w = await mountTable({ source, columns: { accession: { searchable: false }, id: { searchable: true } } })
    await untilLoaded(w, '5 rows')

    await untilSearched(w, 'np_', '0 of 5 rows')
    await untilSearched(w, '5', '1 of 5 rows')
    expect(bodyRows(w).map(cells => cells[0])).toEqual(['5'])
    // Still a text column, and still drawn as one.
    expect(await summaryKind(w, 'accession')).toBe('categories')
  })

  it('searches a hidden text column, unless told not to', async () => {
    const source = columnsSource(['integer', 'text', 'integer', 'text'])
    const hidden = await mountTable({ source, columns: { accession: { hidden: true } } })
    await untilLoaded(hidden, '5 rows')
    expect(columnTitles(hidden)).toEqual(['id', 'system', 'hits'])
    // `np_d` is only in a hidden accession.
    await untilSearched(hidden, 'np_d', '1 of 5 rows')
    expect(bodyRows(hidden).map(cells => cells[0])).toEqual(['4'])
    hidden.unmount()

    const w = await mountTable({ source, columns: { accession: { hidden: true, searchable: false } } })
    await untilLoaded(w, '5 rows')
    await untilSearched(w, 'np_d', '0 of 5 rows')
    // A drawn column is still searched.
    await untilSearched(w, 'gabija', '1 of 5 rows')
  })

  it('keeps the search, the filters and the sort when a column is hidden', async () => {
    const w = await mountTable({ source: columnsSource(['integer', 'text', 'integer', 'text']) })
    await untilLoaded(w, '5 rows')
    const systemSummary = () => w.findAll('thead th')[columnTitles(w).indexOf('system')]!.find('figure')
    const thoeris = () => systemSummary().find('[data-layer="total"] rect[data-value="Thoeris"]')
    await vi.waitFor(() => expect(thoeris().exists()).toBe(true), { timeout: 15_000 })

    // A column-summary filter on `system`, a search and a sort by `id`.
    const segment = thoeris()
    systemSummary().find('svg').element.dispatchEvent(new MouseEvent('click', {
      clientX: Number(segment.attributes('x')) + Number(segment.attributes('width')) / 2,
      bubbles: true,
    }))
    await vi.waitFor(() => expect(w.find('p[aria-live="polite"]').text()).toBe('2 of 5 rows'), { timeout: 15_000 })
    expect(thoeris().attributes('data-picked')).toBeDefined()
    await untilSearched(w, 'thoeris', '2 of 5 rows')
    await sortBy(w, 'id')
    await sortBy(w, 'id')
    await untilIds(w, ['4', '1'])
    expect(sortState(w, 'id')).toBe('descending')

    await w.setProps({ columns: { hits: { hidden: true } } })
    await vi.waitFor(() => expect(columnTitles(w)).toEqual(['id', 'system', 'accession']), { timeout: 15_000 })
    // Long enough for a load of the table again to have reset the rows.
    await new Promise(resolve => setTimeout(resolve, 500))

    expect(w.find<HTMLInputElement>('input[aria-label="Search the rows"]').element.value).toBe('thoeris')
    expect(w.find('p[aria-live="polite"]').text()).toBe('2 of 5 rows')
    expect(thoeris().attributes('data-picked')).toBeDefined()
    expect(sortState(w, 'id')).toBe('descending')
    expect(bodyRows(w).map(cells => cells[0])).toEqual(['4', '1'])
  })

  it('keeps a filter drawn on a column while the column is hidden, and draws it again when shown', async () => {
    const w = await mountTable({ source: columnsSource(['integer', 'text', 'integer', 'text']) })
    await untilLoaded(w, '5 rows')
    const thoeris = () => summaryOf(w, 'system').find('[data-layer="total"] rect[data-value="Thoeris"]')
    await vi.waitFor(() => expect(thoeris().exists()).toBe(true), { timeout: 15_000 })
    pickSegment(w, 'system', 'Thoeris')
    await untilRowCount(w, '2 of 5 rows')

    await w.setProps({ columns: { system: { hidden: true } } })
    await vi.waitFor(() => expect(columnTitles(w)).toEqual(['id', 'hits', 'accession']), { timeout: 15_000 })
    // Long enough for a filter dropped with its summary to have reset the rows.
    await new Promise(resolve => setTimeout(resolve, 500))
    expect(rowCount(w)).toBe('2 of 5 rows')
    expect(bodyRows(w).map(cells => cells[0])).toEqual(['1', '4'])
    expect(clearFiltersButton(w)).toBeDefined()

    await w.setProps({ columns: {} })
    await vi.waitFor(() => expect(thoeris().attributes('data-picked')).toBeDefined(), { timeout: 15_000 })
    expect(rowCount(w)).toBe('2 of 5 rows')

    // Cleared while hidden, it is drawn cleared when shown.
    await w.setProps({ columns: { system: { hidden: true } } })
    await vi.waitFor(() => expect(columnTitles(w)).toEqual(['id', 'hits', 'accession']), { timeout: 15_000 })
    await clearFiltersButton(w)!.trigger('click')
    await untilRowCount(w, '5 rows')
    expect(clearFiltersButton(w)).toBeUndefined()
    await w.setProps({ columns: {} })
    await vi.waitFor(() => expect(thoeris().exists()).toBe(true), { timeout: 15_000 })
    expect(thoeris().attributes('data-picked')).toBeUndefined()
    expect(rowCount(w)).toBe('5 rows')

    // Shown again, it counts what the filters set while it was hidden leave.
    const filteredWidth = (value: string) => Number(summaryOf(w, 'system').find(`[data-layer="filtered"] rect[data-value="${value}"]`).attributes('width'))
    await vi.waitFor(() => expect(filteredWidth('Thoeris')).toBeGreaterThan(0), { timeout: 15_000 })
    await w.setProps({ columns: { system: { hidden: true } } })
    await vi.waitFor(() => expect(columnTitles(w)).toEqual(['id', 'hits', 'accession']), { timeout: 15_000 })
    await untilSearched(w, 'np_b', '1 of 5 rows')
    await w.setProps({ columns: {} })
    await vi.waitFor(() => {
      expect(filteredWidth('Thoeris')).toBe(0)
      expect(filteredWidth('Gabija')).toBeGreaterThan(0)
    }, { timeout: 15_000 })
  })

  it('keeps a brush and an empty pick on a column of numbers while the column is hidden', async () => {
    const w = await mountTable({ source: columnsSource(['integer', 'text', 'integer', 'text']) })
    await untilLoaded(w, '5 rows')
    const brushRect = () => summaryOf(w, 'hits').find('svg:not([data-segment]) rect.cursor-move')
    const emptyBar = () => summaryOf(w, 'hits').find('svg[data-segment="empty"]')
    await vi.waitFor(() => expect(emptyBar().exists()).toBe(true), { timeout: 15_000 })

    // `hits` 3 to 25, in 12 whole bins of 2 over 200 px: 0 to 40 px covers 3 to 7.
    await brushHistogram(w, 'hits', 0, 40)
    await untilRowCount(w, '2 of 5 rows')
    const drawn = { x: brushRect().attributes('x'), width: brushRect().attributes('width') }

    await w.setProps({ columns: { hits: { hidden: true } } })
    await vi.waitFor(() => expect(columnTitles(w)).toEqual(['id', 'system', 'accession']), { timeout: 15_000 })
    await new Promise(resolve => setTimeout(resolve, 500))
    expect(rowCount(w)).toBe('2 of 5 rows')
    expect(clearFiltersButton(w)).toBeDefined()

    await w.setProps({ columns: {} })
    await vi.waitFor(() => expect(brushRect().exists()).toBe(true), { timeout: 15_000 })
    expect({ x: brushRect().attributes('x'), width: brushRect().attributes('width') }).toEqual(drawn)
    expect(rowCount(w)).toBe('2 of 5 rows')

    // The ∅ bar: row 3's NA.
    await emptyBar().trigger('click')
    await untilRowCount(w, '1 of 5 rows')
    await w.setProps({ columns: { hits: { hidden: true } } })
    await vi.waitFor(() => expect(columnTitles(w)).toEqual(['id', 'system', 'accession']), { timeout: 15_000 })
    await new Promise(resolve => setTimeout(resolve, 500))
    expect(rowCount(w)).toBe('1 of 5 rows')

    await w.setProps({ columns: {} })
    await vi.waitFor(() => expect(emptyBar().attributes('data-picked')).toBeDefined(), { timeout: 15_000 })
    expect(brushRect().exists()).toBe(false)
    expect(rowCount(w)).toBe('1 of 5 rows')

    // Shown again, it counts what the filters set while it was hidden leave:
    // `np_b` leaves row 2 alone, whose 3 is in the first bin.
    await emptyBar().trigger('click')
    await untilRowCount(w, '5 rows')
    const filteredHeights = () => summaryOf(w, 'hits').findAll('svg:not([data-segment]) [data-layer="filtered"] rect').map(rect => Number(rect.attributes('height')))
    await vi.waitFor(() => expect(filteredHeights().filter(height => height > 0)).toHaveLength(4), { timeout: 15_000 })
    await w.setProps({ columns: { hits: { hidden: true } } })
    await vi.waitFor(() => expect(columnTitles(w)).toEqual(['id', 'system', 'accession']), { timeout: 15_000 })
    await untilSearched(w, 'np_b', '1 of 5 rows')
    await w.setProps({ columns: {} })
    await vi.waitFor(() => {
      const heights = filteredHeights()
      expect(heights[0]).toBeGreaterThan(0)
      expect(heights.slice(1).every(height => height === 0)).toBe(true)
    }, { timeout: 15_000 })
  })

  it('sends no query for the column summary of a hidden column', async () => {
    const w = await mountTable({ source: columnsSource(['integer', 'text', 'integer', 'text']) })
    await untilLoaded(w, '5 rows')
    await w.setProps({ columns: { system: { hidden: true }, hits: { hidden: true } } })
    await vi.waitFor(() => expect(columnTitles(w)).toEqual(['id', 'accession']), { timeout: 15_000 })

    const { coordinator } = usePageEngine()
    const query = vi.spyOn(coordinator, 'query')
    await untilSearched(w, 'np_b', '1 of 5 rows')
    await new Promise(resolve => setTimeout(resolve, 500))
    // A column summary's query bins or segments its column: `SELECT CASE WHEN ("column" …`.
    const summarised = new Set(query.mock.calls.map(([sql]) => /^SELECT CASE WHEN \(*"([^"]+)"/.exec(String(sql))?.[1]).filter(Boolean))
    query.mockRestore()
    // The drawn columns' summaries count what the search leaves; the hidden ones' wait.
    expect([...summarised].sort()).toEqual(['accession', 'id'])
  })

  it('keeps a filter drawn on a column in the shared filter state while the column is hidden, until the table goes', async () => {
    const selection = Selection.crossfilter()
    const w = await mountTable({ source: columnsSource(['integer', 'text', 'integer', 'text']), selection })
    await untilLoaded(w, '5 rows')
    await vi.waitFor(() => expect(summaryOf(w, 'system').find('rect[data-value="Thoeris"]').exists()).toBe(true), { timeout: 15_000 })
    pickSegment(w, 'system', 'Thoeris')
    await untilRowCount(w, '2 of 5 rows')
    const thoerisClauses = () => selection.clauses.filter(clause => clause.predicate && (clause.value as { value?: string } | null)?.value === 'Thoeris')
    expect(thoerisClauses()).toHaveLength(1)

    await w.setProps({ columns: { system: { hidden: true } } })
    await vi.waitFor(() => expect(columnTitles(w)).toEqual(['id', 'hits', 'accession']), { timeout: 15_000 })
    await new Promise(resolve => setTimeout(resolve, 500))
    expect(thoerisClauses()).toHaveLength(1)

    // Dropped with the table, so no filter is left that nothing shows.
    w.unmount()
    wrapper = undefined
    await vi.waitFor(() => expect(thoerisClauses()).toHaveLength(0), { timeout: 15_000 })
  })

  it('draws the summary of the kind the configuration gives as it changes, dropping the old one\'s filter', async () => {
    const w = await mountTable({ source: columnsSource(['integer', 'text', 'integer', 'text']) })
    await untilLoaded(w, '5 rows')
    expect(await summaryKind(w, 'hits')).toBe('histogram')
    // The ∅ bar: row 3's NA.
    await vi.waitFor(() => expect(summaryOf(w, 'hits').find('svg[data-segment="empty"]').exists()).toBe(true), { timeout: 15_000 })
    await summaryOf(w, 'hits').find('svg[data-segment="empty"]').trigger('click')
    await untilRowCount(w, '1 of 5 rows')

    await w.setProps({ columns: { hits: { kind: 'categories' } } })
    await vi.waitFor(() => expect(summaryOf(w, 'hits').attributes('data-summary')).toBe('categories'), { timeout: 15_000 })
    await untilRowCount(w, '5 rows')

    await w.setProps({ columns: {} })
    await vi.waitFor(() => expect(summaryOf(w, 'hits').attributes('data-summary')).toBe('histogram'), { timeout: 15_000 })
    expect(rowCount(w)).toBe('5 rows')
  })

  it('names a column by its title in its column summary\'s controls', async () => {
    const w = await mountTable({
      source: columnsSource(['integer', 'text', 'integer', 'text']),
      columns: { hits: { title: 'Hits per genome' }, system: { title: 'Defence system' } },
    })
    await untilLoaded(w, '5 rows')
    const summaryOf = (title: string) => w.findAll('thead th')[columnTitles(w).indexOf(title)]!.find('figure')

    // The ∅ bar of the histogram of `hits`: its one empty row.
    await vi.waitFor(() => expect(summaryOf('Hits per genome').find('svg[data-segment="empty"] [data-layer="total"] rect').exists()).toBe(true), { timeout: 15_000 })
    await summaryOf('Hits per genome').find('svg[data-segment="empty"] [data-layer="total"] rect').trigger('click')
    await vi.waitFor(() => expect(summaryOf('Hits per genome').find('button[aria-label="Clear the filter on Hits per genome"]').exists()).toBe(true), { timeout: 15_000 })

    // The Zorya segment of the categories of `system`: that empty row's system.
    const zorya = () => summaryOf('Defence system').find('[data-layer="total"] rect[data-value="Zorya"]')
    await vi.waitFor(() => expect(zorya().exists()).toBe(true), { timeout: 15_000 })
    summaryOf('Defence system').find('svg').element.dispatchEvent(new MouseEvent('click', {
      clientX: Number(zorya().attributes('x')) + Number(zorya().attributes('width')) / 2,
      bubbles: true,
    }))
    await vi.waitFor(() => expect(summaryOf('Defence system').find('button[aria-label="Clear the filter on Defence system"]').exists()).toBe(true), { timeout: 15_000 })
    expect(w.find('button[aria-label^="Clear the filter on hits"]').exists()).toBe(false)
    expect(w.find('button[aria-label^="Clear the filter on system"]').exists()).toBe(false)
  })

  it('draws a column\'s cells through its cell slot, with the row\'s other values at hand', async () => {
    const w = await mountTable({}, {
      'accession-cell': ({ row }) =>
        h('a', { href: `https://www.ncbi.nlm.nih.gov/protein/${row.original.accession}` }, `${row.original.accession} (${row.original.system})`),
    })
    await untilLoaded(w, '5 rows')

    const links = w.findAll('tbody a')
    expect(links.map(link => link.text())).toEqual(['NP_A (Thoeris)', 'NP_B (Gabija)', 'NP_C (Zorya)', 'NP_D (Thoeris)', 'NP_E (Wadjet)'])
    expect(links[0]!.attributes('href')).toBe('https://www.ncbi.nlm.nih.gov/protein/NP_A')
    // The other columns are drawn as the table has them.
    expect(bodyRows(w)[0]).toEqual(['1', 'Thoeris', '12', 'NP_A (Thoeris)'])
  })

  it('draws no search box when no column is searched', async () => {
    const w = await mountTable({
      source: columnsSource(['integer', 'text', 'integer', 'text']),
      columns: { system: { searchable: false }, accession: { searchable: false } },
    })
    await untilLoaded(w, '5 rows')

    expect(w.find('input[aria-label="Search the rows"]').exists()).toBe(false)
  })
})

describe('sorting', { timeout: 30_000 }, () => {
  // `hits` by `id`: 12, 3, empty, 7, 25.
  const source = columnsSource(['integer', 'text', 'integer', 'text'])

  it('sorts by a column ascending, then descending, then not at all, its empty cells last', async () => {
    const w = await mountTable({ source })
    await untilLoaded(w, '5 rows')
    await untilIds(w, ['1', '2', '3', '4', '5'])

    await sortBy(w, 'hits')
    await untilIds(w, ['2', '4', '1', '5', '3'])
    // A screen reader hears the sort, which the icon only shows.
    expect(sortButtonText(w, 'hits')).toBe('hits, sorted ascending')

    await sortBy(w, 'hits')
    await untilIds(w, ['5', '1', '4', '2', '3'])
    expect(sortButtonText(w, 'hits')).toBe('hits, sorted descending')

    await sortBy(w, 'hits')
    await untilIds(w, ['1', '2', '3', '4', '5'])
    expect(sortButtonText(w, 'hits')).toBe('hits')
  })

  it('sorts the rows the filters leave, and keeps the sort as they change', async () => {
    const w = await mountTable({ source })
    await untilLoaded(w, '5 rows')

    await untilSearched(w, 'thoeris', '2 of 5 rows')
    await untilIds(w, ['1', '4'])
    await sortBy(w, 'hits')
    await untilIds(w, ['4', '1'])

    await untilSearched(w, '', '5 rows')
    await untilIds(w, ['2', '4', '1', '5', '3'])
  })

  it('sorts an empty string and NaN last, as empty cells', async () => {
    const w = await mountTable({ source: { bucket: 'analysis_files', path: 'empties.parquet' } })
    await untilLoaded(w, '7 rows')
    const cellsOf = (title: string) => bodyRows(w).map(cells => cells[columnTitles(w).indexOf(title)])

    for (const title of ['name', 'score']) {
      // Sorted, the 5 values come in order and the last two cells are the
      // empty ones (rows 2 and 3, which `name` and `score` share).
      await sortBy(w, title)
      await vi.waitFor(() => {
        const values = cellsOf(title).slice(0, 5)
        expect(values).toEqual(values.toSorted((a, b) => Number(a) - Number(b) || (String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0)))
        // An empty cell draws nothing, NaN included.
        expect(cellsOf(title).slice(5)).toEqual(['', ''])
      }, { timeout: 15_000 })
      expect(cellsOf(title).slice(0, 5)).not.toContain('')
      expect(cellsOf(title).slice(0, 5)).not.toContain('NaN')
      // The 5 values, then the 2 empty cells: descending, the same 5 reversed.
      const ascending = cellsOf(title).slice(0, 5)
      await sortBy(w, title)
      await vi.waitFor(() => expect(cellsOf(title).slice(0, 5)).toEqual(ascending.toReversed()), { timeout: 15_000 })
    }
  })

  it('drops the sort when its column is hidden', async () => {
    const w = await mountTable({ source })
    await untilLoaded(w, '5 rows')
    await sortBy(w, 'hits')
    await untilIds(w, ['2', '4', '1', '5', '3'])

    await w.setProps({ columns: { hits: { hidden: true } } })

    await untilIds(w, ['1', '2', '3', '4', '5'])
    await sortBy(w, 'system')
    await vi.waitFor(() => expect(bodyRows(w).map(cells => cells[1])).toEqual(['Gabija', 'Thoeris', 'Thoeris', 'Wadjet', 'Zorya']), { timeout: 15_000 })
  })

  /** `ties.tsv`'s rows, in file order. */
  const ties = readFileSync(fixture('ties.tsv'), 'utf8').trim().split('\n').slice(1).map(line => line.split('\t')).map(([id, , hits]) => ({ id: Number(id), hits: Number(hits) }))

  /** The `id` of every row fetched so far, drawn or not: the virtualised table draws only a screenful. */
  function fetchedIds(w: VueWrapper) {
    return (w.findComponent({ name: 'UTable' }).props('data') as SummaryTableRow[]).map(row => Number(row.id))
  }

  /**
   * Scroll to the end of the rows fetched until all `count` rows are: the
   * table may fetch a page on its own, when the scroll position it kept is
   * already near the end.
   */
  async function fetchAll(w: VueWrapper, count: number) {
    await vi.waitFor(() => expect(fetchedIds(w).length).toBeGreaterThanOrEqual(100), { timeout: 15_000 })
    while (fetchedIds(w).length < count) {
      const fetched = fetchedIds(w).length
      await scrollToRow(w, fetched - 5)
      await vi.waitFor(() => expect(fetchedIds(w).length).toBeGreaterThan(fetched), { timeout: 15_000 })
    }
    expect(fetchedIds(w)).toHaveLength(count)
  }

  it.each([
    ['a tabular file read as laid out', { bucket: 'analysis_files', path: 'ties.tsv', layout: { headerRow: 'first', types: ['integer', 'text', 'integer'] } }],
    ['a TSV file whose types DuckDB detected', { bucket: 'analysis_files', path: 'ties.tsv' }],
    ['a Parquet file', { bucket: 'analysis_files', path: 'ties.parquet' }],
    ['a TSV file with a column of its own named rowid', { bucket: 'analysis_files', path: 'ties_rowid.tsv' }],
  ] satisfies [string, SummaryTableSource][])('fetches every row once over pages of a sort, ties in file order, from %s', async (_, ties250) => {
    const w = await mountTable({ source: ties250 })
    await untilLoaded(w, '250 rows')

    // Each sort's first page replaces the rows fetched before it.
    await sortBy(w, 'hits')
    await vi.waitFor(() => expect(sortState(w, 'hits')).toBe('ascending'), { timeout: 15_000 })
    await vi.waitFor(() => expect(fetchedIds(w)[0]).toBe(ties.find(row => row.hits === 0)!.id), { timeout: 15_000 })
    await fetchAll(w, 250)
    expect(fetchedIds(w)).toEqual(ties.toSorted((a, b) => a.hits - b.hits || a.id - b.id).map(row => row.id))

    await scrollToRow(w, 0)
    await sortBy(w, 'hits')
    await vi.waitFor(() => expect(sortState(w, 'hits')).toBe('descending'), { timeout: 15_000 })
    await vi.waitFor(() => expect(fetchedIds(w)[0]).toBe(ties.find(row => row.hits === 2)!.id), { timeout: 15_000 })
    await fetchAll(w, 250)
    expect(fetchedIds(w)).toEqual(ties.toSorted((a, b) => b.hits - a.hits || a.id - b.id).map(row => row.id))
  })

  it('shows a column of the file named rowid as the file has it', async () => {
    const w = await mountTable({ source: { bucket: 'analysis_files', path: 'ties_rowid.tsv' } })
    await untilLoaded(w, '250 rows')
    expect(columnTitles(w)).toEqual(['id', 'system', 'hits', 'rowid'])
    expect(bodyRows(w).slice(0, 3).map(cells => cells[3])).toEqual(['7', '4', '1'])
  })

  it('shows the first sorted rows when a sort starts, wherever the reader had scrolled', async () => {
    const w = await mountTable({ source: { bucket: 'analysis_files', path: 'ties.tsv' } })
    await untilLoaded(w, '250 rows')
    await fetchAll(w, 250)
    await scrollToRow(w, 240)
    await vi.waitFor(() => expect(bodyRows(w).map(cells => cells[0])).not.toContain('1'), { timeout: 15_000 })

    await sortBy(w, 'hits')
    const root = w.find('table').element.closest<HTMLElement>('[data-slot="root"]')!
    expect(root.scrollTop).toBe(0)
    // A browser announces the new position with a scroll event; happy-dom does not.
    root.dispatchEvent(new Event('scroll'))
    const first = ties.toSorted((a, b) => a.hits - b.hits || a.id - b.id).slice(0, 3).map(row => String(row.id))
    await vi.waitFor(() => expect(bodyRows(w).slice(0, 3).map(cells => cells[0])).toEqual(first), { timeout: 15_000 })
  })

  it('shows a column of the file named as the table\'s row column, and keeps ties in file order still', async () => {
    // A row column is named after its table, and the table loaded next after
    // the name the engine gives next.
    const table = `summary_table_${Number(usePageEngine().newTableName().match(/\d+$/)![0]) + 1}`
    const rowColumn = `__gaas_row_${table}`
    written.set('row_clash.csv', `id,system,${rowColumn}\n1,Thoeris,3\n2,Gabija,2\n3,Thoeris,1\n`)
    const w = await mountTable({ source: { bucket: 'analysis_files', path: 'row_clash.csv' } })
    await untilLoaded(w, '3 rows')
    expect(w.emitted('tableName')?.at(-1)).toEqual([table])
    expect(columnTitles(w)).toEqual(['id', 'system', rowColumn])
    expect(bodyRows(w)[0]).toEqual(['1', 'Thoeris', '3'])

    await sortBy(w, 'system')
    await untilIds(w, ['2', '1', '3'])
  })

  it('sorts by one column at a time', async () => {
    const w = await mountTable({ source })
    await untilLoaded(w, '5 rows')

    await sortBy(w, 'hits')
    await untilIds(w, ['2', '4', '1', '5', '3'])
    await sortBy(w, 'system')
    // Gabija, Thoeris, Thoeris, Wadjet, Zorya, the two Thoeris in file order.
    await untilIds(w, ['2', '1', '4', '5', '3'])
  })
})

/** Scroll the table's own scroll root so that row `index` (from 0) is at the top (see `SummaryTable.test.ts`). */
async function scrollToRow(w: VueWrapper, index: number) {
  const root = w.find('table').element.closest<HTMLElement>('[data-slot="root"]')!
  root.scrollTop = index * 65
  root.dispatchEvent(new Event('scroll'))
  await nextTick()
}

/** Click the title of column `title`, which sorts by it. */
function sortBy(w: VueWrapper, title: string) {
  const index = columnTitles(w).indexOf(title)
  expect(index).toBeGreaterThanOrEqual(0)
  return w.findAll('thead th')[index]!.find('button[data-sort]').trigger('click')
}

/** How column `title` sorts the rows: `none`, `ascending` or `descending`. */
function sortState(w: VueWrapper, title: string) {
  return w.findAll('thead th')[columnTitles(w).indexOf(title)]!.find('button[data-sort]').attributes('data-sort')
}

/** The text a screen reader reads for column `title`'s sort button. */
function sortButtonText(w: VueWrapper, title: string) {
  return w.findAll('thead th')[columnTitles(w).indexOf(title)]!.find('button[data-sort]').text()
}

/** The column summary drawn in the header of `title`. */
function summaryOf(w: VueWrapper, title: string) {
  return w.findAll('thead th')[columnTitles(w).indexOf(title)]!.find('figure')
}

/** Click the segment of `value` in the categories of column `title`. */
function pickSegment(w: VueWrapper, title: string, value: string) {
  const segment = summaryOf(w, title).find(`[data-layer="total"] rect[data-value="${value}"]`)
  summaryOf(w, title).find('svg').element.dispatchEvent(new MouseEvent('click', {
    clientX: Number(segment.attributes('x')) + Number(segment.attributes('width')) / 2,
    bubbles: true,
  }))
}

/** Drag across the histogram of column `title` from `from` to `to` px. */
async function brushHistogram(w: VueWrapper, title: string, from: number, to: number) {
  for (const [type, x] of [['pointerdown', from], ['pointermove', (from + to) / 2], ['pointermove', to], ['pointerup', to]] as const) {
    summaryOf(w, title).find('svg').element.dispatchEvent(new PointerEvent(type, { clientX: x, bubbles: true, pointerId: 1 }))
    await nextTick()
  }
}

function rowCount(w: VueWrapper) {
  return w.find('p[aria-live="polite"]').text()
}

async function untilRowCount(w: VueWrapper, expected: string) {
  await vi.waitFor(() => expect(rowCount(w)).toBe(expected), { timeout: 15_000 })
}

function clearFiltersButton(w: VueWrapper) {
  return w.findAll('button').find(button => button.text() === 'Clear filters')
}

/** Wait for the drawn rows' `id`s (the first column) to be `expected`. */
async function untilIds(w: VueWrapper, expected: string[]) {
  await vi.waitFor(() => expect(bodyRows(w).map(cells => cells[0])).toEqual(expected), { timeout: 15_000 })
}

/** Type `text` in the search box, and wait for the row count to read `rowCount`. */
async function untilSearched(w: VueWrapper, text: string, rowCount: string) {
  await w.find('input[aria-label="Search the rows"]').setValue(text)
  await vi.waitFor(() => {
    expect(w.find('p[aria-live="polite"]').text()).toBe(rowCount)
  }, { timeout: 15_000 })
}
