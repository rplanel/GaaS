import type { Coordinator, Selection } from '@uwdata/mosaic-core'
import type { ExprNode, FilterExpr } from '@uwdata/mosaic-sql'
import type { Ref, ShallowRef } from 'vue'
import { clauseInterval, MosaicClient } from '@uwdata/mosaic-core'
import { column, count, isNotNull, literal, max, min, Query, sql } from '@uwdata/mosaic-sql'
import { log } from 'evlog/client'
import { ref, shallowRef } from 'vue'
import { errorText } from './errorText'

/** How many bins a histogram has, at most: as many as quak draws in a column header. */
export const HISTOGRAM_BINS = 18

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
  error: Ref<Error | undefined>
  /** Filter the rows to values from `range[0]` to `range[1]`, or clear the filter with null. */
  filter: (range: [number, number] | null) => void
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
  const error = ref<Error>()

  function fail(cause: Error) {
    const message = errorText(cause)
    error.value = new Error(message)
    log.error({ action: 'summary_table:histogram_failed', tag: 'connectColumnHistogram', table, column: params.column, error: message })
  }

  function countsQuery(current: HistogramBins, filter?: FilterExpr | null) {
    return Query.from(table)
      .select({ bin: binOf(field, current), count: count() })
      .where(...valued, filter ?? [])
      .groupby('bin')
  }

  class HistogramClient extends MosaicClient {
    // A brush moves on every pointer move; Mosaic's pre-aggregation would
    // build a table for each column on the first one. Not measured yet (#289).
    override get filterStable() {
      return false
    }

    destroyed = false

    // Mosaic does not catch a failed `prepare()`. One that fails after the
    // table is gone, its histogram unmounted, has nothing to tell anyone.
    override async prepare() {
      try {
        await this.#readTotal()
      }
      catch (cause) {
        if (!this.destroyed)
          fail(cause as Error)
      }
    }

    async #readTotal() {
      const range = await coordinator.query(
        Query.from(table).select({ min: min(field), max: max(field) }).where(...valued),
      ) as FlechetteTable
      const [row] = range.toArray()
      if (row?.min === null || row?.min === undefined || row.max === null || row.max === undefined)
        return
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
      error.value = undefined
      return this
    }

    override queryError(cause: Error) {
      fail(cause)
      return this
    }

    override destroy() {
      this.destroyed = true
      super.destroy()
    }
  }

  const client = new HistogramClient(selection)
  coordinator.connect(client)

  return {
    bins,
    total,
    filtered,
    error,
    filter: range => selection.update(clauseInterval(field, range, { source: client })),
    destroy: () => {
      // Its clause goes with it, so no filter is left that nothing shows.
      selection.update(clauseInterval(field, null, { source: client }))
      client.destroy()
    },
  }
}
