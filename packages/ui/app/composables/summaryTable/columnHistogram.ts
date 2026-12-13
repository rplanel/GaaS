import type { Coordinator, Selection, SelectionClause } from '@uwdata/mosaic-core'
import type { ExprNode, ExprValue, FilterExpr } from '@uwdata/mosaic-sql'
import type { Ref, ShallowRef } from 'vue'
import { clauseInterval } from '@uwdata/mosaic-core'
import { and, cast, column, count, float64, floor, isBetween, isNotNull, isNull, literal, max, min, mul, or, Query, sql, sub } from '@uwdata/mosaic-sql'
import { log } from 'evlog/client'
import { computed, readonly, ref, shallowRef } from 'vue'
import { isRetriedByMosaic } from '../usePageEngine'
import { isBigIntegerType, isFloatingType } from './columnTypes'
import { errorText } from './errorText'
import { SummaryClient } from './summaryClient'

/** How many bins a histogram has, at most: as many as quak draws in a column header. */
export const HISTOGRAM_BINS = 18

/**
 * A histogram's width in pixels, which is also a brush's resolution: a
 * brushed range keeps the rows whose values fall in the pixels it covers.
 */
export const HISTOGRAM_WIDTH = 200

const INTEGER_TYPE = /INT/i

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
  /** The column's smallest and largest finite value, which the bins span. */
  min: number
  max: number
  /**
   * The column's smallest and largest value, either of which may be infinite:
   * -inf falls in the first bin and inf in the last.
   */
  lowest: number
  highest: number
}

export interface ColumnHistogram {
  /** The bins, once the column's range is read; undefined for a column with no value. */
  bins: ShallowRef<HistogramBins | undefined>
  /** Rows per bin over the whole column, read once. */
  total: ShallowRef<number[]>
  /** Rows per bin that the other columns' filters leave. */
  filtered: ShallowRef<number[]>
  /** The column's empty rows, read once: NULL or NaN. */
  emptyTotal: Ref<number>
  /** The empty rows that the other columns' filters leave. */
  emptyFiltered: Ref<number>
  /** Whether the column is filtered on its empty rows. */
  emptyPicked: Ref<boolean>
  /**
   * The brushed range as drawn, in pixels from the chart's left edge: kept
   * here, with the filter it drew, so a histogram drawn again draws it.
   */
  brush: Ref<[number, number] | undefined>
  /**
   * The text of the range inputs, an empty one an open end: kept here, with
   * the brush, so that a histogram drawn again shows it.
   */
  rangeText: Ref<{ from: string, to: string }>
  /** Whether the column summary has drawn: its total is read. */
  ready: Ref<boolean>
  /**
   * Whether the filters changed while the histogram was paused, and it has
   * not drawn what they leave yet: its filtered layer is of before.
   */
  redrawing: Readonly<Ref<boolean>>
  error: Readonly<Ref<Error | undefined>>
  /**
   * Filter the rows to values from `range[0]` to `range[1]`, or clear the
   * filter with null. A range replaces a filter on the empty rows.
   */
  filter: (range: [number, number] | null) => void
  /**
   * Filter the rows to values from `from` to `to`, both kept, exactly rather
   * than by pixel; an undefined bound leaves its end open, and two clear the
   * filter. Like `filter`, it replaces any other filter of the column.
   */
  filterBetween: (from: number | undefined, to: number | undefined) => void
  /**
   * The lowest and highest values a brush over `range` keeps, read from the
   * rows by its own pixel predicate; undefined when it keeps none.
   */
  keptBy: (range: [number, number]) => Promise<[number, number] | undefined>
  /** Filter the rows to the empty ones, or clear that filter; it replaces a range. */
  pickEmpty: (picked: boolean) => void
  /**
   * Say a brush is about to start, so Mosaic pre-aggregates the other
   * summaries before the first move rather than on it.
   */
  activate: () => void
  /** Stop querying while the histogram is not drawn; its filter stays. */
  pause: () => void
  /** Query again once the histogram is drawn, reading what changed while it was not. */
  resume: () => void
  /** Say whether its header is in view: out of it, it sends no query (#305). */
  showInView: (inView: boolean) => void
  destroy: () => void
}

/** The part of a Mosaic query result, a Flechette table, read here. */
interface FlechetteTable {
  toArray: () => Record<string, unknown>[]
}

/** The bin of the empty rows in a `bin, count` result. */
const EMPTY_BIN = -1

/** Rows per bin, and the empty rows, from a `bin, count` result. */
function countsOf(data: FlechetteTable, bins: number) {
  const counts = Array.from<number>({ length: bins }).fill(0)
  let empty = 0
  for (const row of data.toArray()) {
    if (Number(row.bin) === EMPTY_BIN)
      empty = Number(row.count)
    else if (bins)
      counts[Number(row.bin)] = Number(row.count)
  }
  return { counts, empty }
}

/**
 * The bins of a column from `min` to `max`, its finite values; `lowest` and
 * `highest` are its extremes, infinite or not.
 */
export function binsOver(minimum: number, maximum: number, integers: boolean, lowest = minimum, highest = maximum): HistogramBins {
  const extremes = { min: minimum, max: maximum, lowest, highest }
  if (integers) {
    const step = Math.max(1, Math.ceil((maximum - minimum + 1) / HISTOGRAM_BINS))
    return { start: minimum, step, count: Math.ceil((maximum - minimum + 1) / step), integers, ...extremes }
  }
  if (minimum === maximum)
    return { start: minimum, step: 1, count: 1, integers, ...extremes }
  return { start: minimum, step: (maximum - minimum) / HISTOGRAM_BINS, count: HISTOGRAM_BINS, integers, ...extremes }
}

/**
 * The bin of each value, the largest value falling in the last bin. In a
 * column of floating-point numbers, -inf falls in the first and inf in the last.
 */
function binOf(field: ExprNode, bins: HistogramBins, floating: boolean) {
  const last = literal(bins.count - 1)
  const finiteBin = sql`LEAST(FLOOR((${field} - ${literal(bins.start)}) / ${literal(bins.step)})::INTEGER, ${last})`
  if (!floating)
    return finiteBin
  return sql`CASE WHEN ${field} = '-infinity'::DOUBLE THEN 0 WHEN ${field} = 'infinity'::DOUBLE THEN ${last} ELSE ${finiteBin} END`
}

/**
 * The histogram of one column of numbers, over the page's Coordinator. Its
 * total is read once; its filtered layer is a Mosaic client filtered by
 * `selection`, to which it publishes its own clause: an interval, or its
 * empty rows. Since the selection cross-filters, a column's own filter never
 * narrows its own layer.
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
  // The column as its histogram reads it: a 64- or 128-bit integer is
  // binned, filtered and read back as a DOUBLE, rounded past 2⁵³, since
  // Mosaic cannot hand it over as a number (#294, #299).
  const summarised = isBigIntegerType(params.type) ? cast(field, 'DOUBLE') : field
  // NaN is no number: it counts as empty with NULL. An infinity is a value,
  // drawn in an end bin, though the bins span the finite values alone.
  const floating = isFloatingType(params.type)
  const valued = floating ? and(isNotNull(field), sql`NOT isnan(${field})`) : isNotNull(field)
  const empty = floating ? or(isNull(field), sql`isnan(${field})`) : isNull(field)
  const bins = shallowRef<HistogramBins>()
  const total = shallowRef<number[]>([])
  const filtered = shallowRef<number[]>([])
  const emptyTotal = ref(0)
  const emptyFiltered = ref(0)
  const emptyPicked = ref(false)
  const brush = ref<[number, number]>()
  const rangeText = ref({ from: '', to: '' })
  const ready = ref(false)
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
  /**
   * Which range clause is set, if one is: the brush's, by pixel, or the
   * typed bounds', exact. Setting any filter of the column clears it first.
   */
  let rangedBy: 'brush' | 'bounds' | undefined

  function fail(into: Ref<Error | undefined>, cause: Error) {
    const message = errorText(cause)
    into.value = new Error(message)
    log.error({ action: 'summary_table:histogram_failed', tag: 'connectColumnHistogram', table, column: params.column, error: message })
  }

  /** Rows per bin, the empty rows in a bin of their own. */
  function countsQuery(current: HistogramBins | undefined, filter?: FilterExpr | null) {
    const bin = current ? binOf(summarised, current, floating) : literal(0)
    return Query.from(table)
      .select({ bin: sql`CASE WHEN ${valued} THEN ${bin} ELSE ${literal(EMPTY_BIN)} END`, count: count() })
      .where(filter ?? [])
      // By position: by name, a column called `bin` would take the alias's place.
      .groupby(literal(1))
  }

  class HistogramClient extends SummaryClient {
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

    // A histogram destroyed while it reads sends nothing more: its table may
    // be dropped by then, and every query to it would fail for nothing (#312).
    async #readTotal() {
      const finite = floating ? sql`isfinite(${field})` : isNotNull(field)
      const range = await coordinator.query(
        Query.from(table).select({
          min: sql`min(${summarised}) FILTER (WHERE ${finite})`,
          max: sql`max(${summarised}) FILTER (WHERE ${finite})`,
          lowest: min(summarised),
          highest: max(summarised),
        }).where(valued),
      ) as FlechetteTable
      if (this.destroyed)
        return
      const [row] = range.toArray()
      // A column with no value has no bins, only its empty rows.
      const hasValues = row?.lowest !== null && row?.lowest !== undefined
      if (floating && hasValues) {
        const unplaced = await coordinator.query(
          Query.from(table).select({ count: count() }).where(sql`NOT isfinite(${field})`),
        ) as FlechetteTable
        if (this.destroyed)
          return
        pixelBinnable = Number(unplaced.toArray()[0]?.count ?? 0) === 0
      }
      // A column of infinities alone has one bin, at 0, for them.
      const finiteOf = (value: unknown) => value === null || value === undefined ? 0 : Number(value)
      const current = hasValues
        ? binsOver(finiteOf(row!.min), finiteOf(row!.max), INTEGER_TYPE.test(params.type), Number(row!.lowest), Number(row!.highest))
        : undefined
      const counts = countsOf(await coordinator.query(countsQuery(current)) as FlechetteTable, current?.count ?? 0)
      total.value = counts.counts
      emptyTotal.value = counts.empty
      bins.value = current
      ready.value = true
    }

    override query(filter?: FilterExpr | null) {
      // A column whose total could not be read counts nothing.
      if (!ready.value)
        return Query.from(table).select({ bin: literal(0), count: count() }).where(literal(false))
      return countsQuery(bins.value, filter)
    }

    override queryResult(data: unknown) {
      if (ready.value) {
        const counts = countsOf(data as FlechetteTable, bins.value?.count ?? 0)
        filtered.value = counts.counts
        emptyFiltered.value = counts.empty
      }
      queryError.value = undefined
      return this
    }

    // A failed pre-aggregated query is followed by the standard one.
    override queryError(cause: Error) {
      if (!isRetriedByMosaic(coordinator, cause))
        fail(queryError, cause)
      return this
    }

    /** Called by `Selection.reset()`, which clears every filter of the page. */
    reset() {
      rangedBy = undefined
      brush.value = undefined
      rangeText.value = { from: '', to: '' }
    }
  }

  const client = new HistogramClient(selection)
  coordinator.connect(client)

  /**
   * The source of the clause on the empty rows. It is not the client, whose
   * interval clause Mosaic pre-aggregates by pixel: a clause of another shape
   * from the same source would be read as an interval. The page engine keeps
   * point clauses away from pre-aggregation (#304), so this one would not be
   * today, but the two stay apart rather than rely on it. It filters every
   * summary but this one, as the interval does.
   */
  const emptySource = {
    reset: () => {
      emptyPicked.value = false
      brush.value = undefined
    },
  }

  function emptyClause(picked: boolean): SelectionClause {
    return {
      source: emptySource,
      clients: new Set([client]),
      meta: { type: 'point' },
      fields: [empty],
      value: picked || null,
      predicate: picked ? empty : null,
    }
  }

  /**
   * The source of the typed bounds' clause. It is not the client, whose
   * clauses Mosaic answers from tables pre-aggregated by pixel: an exact
   * bound would be rounded to its pixel there, and the other summaries would
   * count rows the table does not list. Another source drops those tables,
   * and the bounds' clause, having no scale, is answered by plain queries.
   */
  const boundsSource = {
    reset: () => {
      rangedBy = undefined
      brush.value = undefined
      rangeText.value = { from: '', to: '' }
    },
  }

  function boundsClause(bounds: [number | undefined, number | undefined] | null): SelectionClause {
    const [from, to] = bounds ?? []
    const kept: ExprValue[] = [valued]
    if (from !== undefined)
      kept.push(sql`${summarised} >= ${literal(from)}`)
    if (to !== undefined)
      kept.push(sql`${summarised} <= ${literal(to)}`)
    return {
      source: boundsSource,
      clients: new Set([client]),
      fields: [summarised],
      value: bounds,
      predicate: bounds ? and(...kept) : null,
    }
  }

  /** Clear the column's range, brushed or typed, so that another filter can replace it. */
  function clearRange() {
    if (rangedBy === 'bounds')
      selection.update(boundsClause(null))
    else if (rangedBy === 'brush')
      selection.update(intervalClause(null))
    rangedBy = undefined
  }

  function clearEmpty() {
    if (emptyPicked.value) {
      emptyPicked.value = false
      selection.update(emptyClause(false))
    }
  }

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
      return clauseInterval(summarised, null, { source: client })
    const domain: [number, number] = [current.start, current.start + current.count * current.step]
    const clause = clauseInterval(summarised, range, {
      source: client,
      scale: pixelBinnable ? { type: 'linear', domain, range: [0, HISTOGRAM_WIDTH] } : undefined,
      pixelSize: 1,
    })
    // As Mosaic bins an interval, without its cast to an integer, which fails
    // on the NaN a column of decimals may hold. An infinity is at an edge of
    // the chart, so a brush reaching that edge keeps it; NaN, which DuckDB
    // orders above every number, is never kept.
    const scale = HISTOGRAM_WIDTH / (domain[1] - domain[0])
    const pixel = (value: ExprValue) => floor(mul(float64(scale), sub(value, float64(domain[0]))))
    const placed = sql`LEAST(GREATEST(${pixel(summarised)}, 0), ${literal(HISTOGRAM_WIDTH)})`
    return { ...clause, predicate: and(valued, isBetween(placed, [pixel(literal(range[0])), pixel(literal(range[1]))])) }
  }

  return {
    bins,
    total,
    filtered,
    emptyTotal,
    emptyFiltered,
    emptyPicked,
    brush,
    rangeText,
    ready,
    redrawing: readonly(client.redrawing),
    error,
    keptBy: async (range) => {
      const predicate = intervalClause(range).predicate
      if (!predicate)
        return undefined
      const [row] = (await coordinator.query(
        Query.from(table).select({ low: min(summarised), high: max(summarised) }).where(predicate),
      ) as FlechetteTable).toArray()
      if (row?.low === null || row?.low === undefined)
        return undefined
      return [Number(row.low), Number(row.high)]
    },
    // A clause is cleared before the next is set: Mosaic answers from the
    // clause updated last, and a cleared brush read after the bounds would
    // leave the other summaries unfiltered by this column.
    filter: (range) => {
      if (!range)
        return clearRange()
      clearEmpty()
      if (rangedBy === 'bounds')
        clearRange()
      rangedBy = 'brush'
      selection.update(intervalClause(range))
    },
    filterBetween: (from, to) => {
      if (from === undefined && to === undefined)
        return clearRange()
      clearEmpty()
      if (rangedBy === 'brush')
        clearRange()
      rangedBy = 'bounds'
      selection.update(boundsClause([from, to]))
    },
    pickEmpty: (picked) => {
      if (picked)
        clearRange()
      emptyPicked.value = picked
      selection.update(emptyClause(picked))
    },
    // Not over typed bounds: tables pre-aggregated then would hold their
    // filter, and be dropped when a brush replaces it.
    activate: () => {
      const current = bins.value
      if (current && rangedBy !== 'bounds')
        selection.activate(intervalClause([current.min, current.max]))
    },
    pause: () => client.pause(),
    resume: () => client.resume(),
    showInView: inView => client.showInView(inView),
    destroy: () => {
      // Its clauses go with it, so no filter is left that nothing shows. The
      // brush's is cleared even when unset, as before typed bounds: made
      // conditional, four tests of SummaryTable.test.ts failed in the full
      // suite, though not alone. Why is not traced.
      if (rangedBy === 'bounds')
        selection.update(boundsClause(null))
      selection.update(intervalClause(null))
      rangedBy = undefined
      clearEmpty()
      client.destroy()
    },
  }
}
