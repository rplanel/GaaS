import type { Coordinator, Selection, SelectionClause } from '@uwdata/mosaic-core'
import type { ExprNode, ExprValue, FilterExpr } from '@uwdata/mosaic-sql'
import type { Ref, ShallowRef } from 'vue'
import { clauseInterval, MosaicClient } from '@uwdata/mosaic-core'
import { column, count, float64, floor, isBetween, isNotNull, literal, max, min, mul, Query, sql, sub } from '@uwdata/mosaic-sql'
import { log } from 'evlog/client'
import { computed, ref, shallowRef } from 'vue'
import { isRetriedByMosaic } from '../usePageEngine'
import { errorText } from './errorText'

/** How many bins a histogram has, at most: as many as quak draws in a column header. */
export const HISTOGRAM_BINS = 18

/**
 * A histogram's width in pixels, which is also a brush's resolution: a
 * brushed range keeps the rows whose values fall in the pixels it covers.
 */
export const HISTOGRAM_WIDTH = 200

/** DuckDB's numeric types, as `DESCRIBE` names them. */
const NUMERIC_TYPE = /^(?:U?(?:TINY|SMALL|BIG|HUGE)?INT(?:EGER)?|FLOAT|DOUBLE|REAL|DECIMAL\b.*)$/i
const INTEGER_TYPE = /INT/i
/** The floating-point types, whose columns can hold NaN and infinities. */
const FLOATING_TYPE = /^(?:FLOAT|DOUBLE|REAL)$/i

/** Whether a column of this DuckDB type is summarised as numbers. */
export function isNumbersType(type: string) {
  return NUMERIC_TYPE.test(type)
}

/**
 * The equal-width bins of a column: `count` bins of `step` from `start`. A
 * column of integers gets a whole step, so each bin holds whole values.
 */
export interface HistogramBins {
  start: number
  step: number
  count: number
  /** Whether the column holds integers. */
  integers: boolean
  /** The column's smallest and largest value. */
  min: number
  max: number
}

export interface ColumnHistogram {
  /** The bins, once the column's range is read; undefined for a column with no value. */
  bins: ShallowRef<HistogramBins | undefined>
  /** Rows per bin over the whole column, read once. */
  total: ShallowRef<number[]>
  /** Rows per bin that the other columns' filters leave. */
  filtered: ShallowRef<number[]>
  error: Readonly<Ref<Error | undefined>>
  /** Filter the rows to values from `range[0]` to `range[1]`, or clear the filter with null. */
  filter: (range: [number, number] | null) => void
  /**
   * Say a brush is about to start, so Mosaic pre-aggregates the other
   * summaries before the first move rather than on it.
   */
  activate: () => void
  destroy: () => void
}

/** The part of a Mosaic query result, a Flechette table, read here. */
interface FlechetteTable {
  toArray: () => Record<string, unknown>[]
}

/** Rows per bin, from a `bin, count` result. */
function countsOf(data: FlechetteTable, bins: number) {
  const counts = Array.from<number>({ length: bins }).fill(0)
  for (const row of data.toArray())
    counts[Number(row.bin)] = Number(row.count)
  return counts
}

/** The bins of a column from `min` to `max`. */
export function binsOver(minimum: number, maximum: number, integers: boolean): HistogramBins {
  if (integers) {
    const step = Math.max(1, Math.ceil((maximum - minimum + 1) / HISTOGRAM_BINS))
    return { start: minimum, step, count: Math.ceil((maximum - minimum + 1) / step), integers, min: minimum, max: maximum }
  }
  if (minimum === maximum)
    return { start: minimum, step: 1, count: 1, integers, min: minimum, max: maximum }
  return { start: minimum, step: (maximum - minimum) / HISTOGRAM_BINS, count: HISTOGRAM_BINS, integers, min: minimum, max: maximum }
}

/** The bin of each value, the largest value falling in the last bin. */
function binOf(field: ExprNode, bins: HistogramBins) {
  return sql`LEAST(FLOOR((${field} - ${literal(bins.start)}) / ${literal(bins.step)})::INTEGER, ${literal(bins.count - 1)})`
}

/**
 * The histogram of one column of numbers, over the page's Coordinator. Its
 * total is read once; its filtered layer is a Mosaic client filtered by
 * `selection`, to which it publishes its own interval clause. Since the
 * selection cross-filters, a column's own filter never narrows its own layer.
 */
export function connectColumnHistogram(params: {
  coordinator: Coordinator
  table: string
  column: string
  /** The column's DuckDB type, as `DESCRIBE` names it. */
  type: string
  selection: Selection
}): ColumnHistogram {
  const { coordinator, table, selection } = params
  const field = column(params.column)
  // The values the bins are drawn over: NaN and infinities have no place on
  // the axis (counting them as empty is #283).
  const valued = FLOATING_TYPE.test(params.type) ? [isNotNull(field), sql`isfinite(${field})`] : [isNotNull(field)]
  const bins = shallowRef<HistogramBins>()
  const total = shallowRef<number[]>([])
  const filtered = shallowRef<number[]>([])
  // A failed `prepare()` leaves no bins, so the queries after it succeed
  // with nothing to count: only a query's error is cleared by the next answer.
  const prepareError = ref<Error>()
  const queryError = ref<Error>()
  const error = computed(() => prepareError.value ?? queryError.value)
  /**
   * Whether Mosaic can pre-aggregate by this column's pixels. Its binning
   * casts each value's pixel to an integer, which fails on NaN or infinity.
   */
  let pixelBinnable = true

  function fail(into: Ref<Error | undefined>, cause: Error) {
    const message = errorText(cause)
    into.value = new Error(message)
    log.error({ action: 'summary_table:histogram_failed', tag: 'connectColumnHistogram', table, column: params.column, error: message })
  }

  function countsQuery(current: HistogramBins, filter?: FilterExpr | null) {
    return Query.from(table)
      .select({ bin: binOf(field, current), count: count() })
      .where(...valued, filter ?? [])
      .groupby('bin')
  }

  class HistogramClient extends MosaicClient {
    destroyed = false

    // Mosaic does not catch a failed `prepare()`. One that fails after the
    // table is gone, its histogram unmounted, has nothing to tell anyone.
    override async prepare() {
      try {
        await this.#readTotal()
      }
      catch (cause) {
        if (!this.destroyed)
          fail(prepareError, cause as Error)
      }
    }

    async #readTotal() {
      const range = await coordinator.query(
        Query.from(table).select({ min: min(field), max: max(field) }).where(...valued),
      ) as FlechetteTable
      const [row] = range.toArray()
      if (row?.min === null || row?.min === undefined || row.max === null || row.max === undefined)
        return
      if (FLOATING_TYPE.test(params.type)) {
        const unplaced = await coordinator.query(
          Query.from(table).select({ count: count() }).where(sql`NOT isfinite(${field})`),
        ) as FlechetteTable
        pixelBinnable = Number(unplaced.toArray()[0]?.count ?? 0) === 0
      }
      const current = binsOver(Number(row.min), Number(row.max), INTEGER_TYPE.test(params.type))
      const counts = await coordinator.query(countsQuery(current)) as FlechetteTable
      total.value = countsOf(counts, current.count)
      bins.value = current
    }

    override query(filter?: FilterExpr | null) {
      // A column with no value has no bins: count nothing.
      if (!bins.value)
        return Query.from(table).select({ bin: literal(0), count: count() }).where(literal(false))
      return countsQuery(bins.value, filter)
    }

    override queryResult(data: unknown) {
      if (bins.value)
        filtered.value = countsOf(data as FlechetteTable, bins.value.count)
      queryError.value = undefined
      return this
    }

    // A failed pre-aggregated query is followed by the standard one.
    override queryError(cause: Error) {
      if (!isRetriedByMosaic(coordinator, cause))
        fail(queryError, cause)
      return this
    }

    override destroy() {
      this.destroyed = true
      super.destroy()
    }
  }

  const client = new HistogramClient(selection)
  coordinator.connect(client)

  /**
   * The interval clause for `range`. Its scale lets Mosaic pre-aggregate the
   * other summaries by the pixel each value falls in: on 2 million rows a
   * brush move then redraws them in about 6 ms rather than 120 (!284). The
   * rows cannot be pre-aggregated, so the clause's own predicate filters
   * them by the same pixels, and the count agrees with the rows listed.
   */
  function intervalClause(range: [number, number] | null): SelectionClause {
    const current = bins.value
    if (!range || !current)
      return clauseInterval(field, null, { source: client })
    const domain: [number, number] = [current.start, current.start + current.count * current.step]
    const clause = clauseInterval(field, range, {
      source: client,
      scale: pixelBinnable ? { type: 'linear', domain, range: [0, HISTOGRAM_WIDTH] } : undefined,
      pixelSize: 1,
    })
    // As Mosaic bins an interval, without its cast to an integer, which fails
    // on the NaN a column of decimals may hold.
    const scale = HISTOGRAM_WIDTH / (domain[1] - domain[0])
    const pixel = (value: ExprValue) => floor(mul(float64(scale), sub(value, float64(domain[0]))))
    return { ...clause, predicate: isBetween(pixel(field), [pixel(literal(range[0])), pixel(literal(range[1]))]) }
  }

  return {
    bins,
    total,
    filtered,
    error,
    filter: range => selection.update(intervalClause(range)),
    activate: () => {
      const current = bins.value
      if (current)
        selection.activate(intervalClause([current.min, current.max]))
    },
    destroy: () => {
      // Its clause goes with it, so no filter is left that nothing shows.
      selection.update(intervalClause(null))
      client.destroy()
    },
  }
}
