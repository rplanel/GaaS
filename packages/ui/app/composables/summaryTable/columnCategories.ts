import type { Coordinator, Selection, SelectionClause } from '@uwdata/mosaic-core'
import type { ExprNode, FilterExpr } from '@uwdata/mosaic-sql'
import type { Ref, ShallowRef } from 'vue'
import type { PageEngine } from '../usePageEngine'
import { cast, column, count, isNull, literal, or, Query, sql } from '@uwdata/mosaic-sql'
import { log } from 'evlog/client'
import { computed, readonly, ref, shallowRef } from 'vue'
import { isRetriedByMosaic } from '../usePageEngine'
import { isTextType } from './columnTypes'
import { errorText } from './errorText'
import { SummaryClient } from './summaryClient'

/**
 * How many of a column's most frequent values get a labelled segment of their
 * own. A column of more values labels only values occurring more than once:
 * a column of identifiers reads as unique values, not as 20 of its rows.
 */
export const LABELLED_VALUES = 20

/**
 * One segment of a column of categories:
 *
 * - `value`: one of the most frequent values, labelled;
 * - `tail`: every other value occurring more than once;
 * - `unique`: every value occurring exactly once;
 * - `empty`: every empty cell.
 */
export interface CategorySegment {
  segment: 'value' | 'tail' | 'unique' | 'empty'
  /** The value of a `value` segment. */
  value?: string
  /** How many rows the segment holds, over the whole column. */
  rows: number
  /** How many values the segment holds: one for a `value` segment, none for `empty`. */
  values: number
}

/**
 * What a column summary filters on: one value (labelled or in the tail), the
 * unique values, or the empty cells.
 */
export type CategoryPick
  = | { segment: 'value', value: string }
    | { segment: 'unique' }
    | { segment: 'empty' }

/** A value of the tail, as read at a position inside it. */
export interface TailValue {
  value: string
  /** Its rows over the whole column. */
  rows: number
  /** Its rows that the other columns' filters leave. */
  left: number
}

export interface ColumnCategories {
  /** The segments in order, once read: segments holding no row are left out. */
  segments: ShallowRef<CategorySegment[]>
  /** How many categories (distinct values) the column holds, empty cells aside, once read. */
  distinct: Ref<number | undefined>
  /** Rows per segment that the other columns' filters leave, by position in `segments`. */
  filtered: ShallowRef<number[]>
  /** What the column is filtered on, if anything. */
  picked: Ref<CategoryPick | undefined>
  /**
   * Whether the filters changed while the summary was paused, and it has
   * not drawn what they leave yet: its filtered layer is of before.
   */
  redrawing: Readonly<Ref<boolean>>
  error: Readonly<Ref<Error | undefined>>
  /** Filter the rows on `pick`, or clear the column's filter with undefined. */
  pick: (pick: CategoryPick | undefined) => void
  /** The tail's value holding the tail's row `offset` (from 0), its values ordered by count. */
  tailValueAt: (offset: number) => Promise<TailValue | undefined>
  /** The tail's value of rank `rank` (from 0), its values ordered by count as they are drawn. */
  tailValueRanked: (rank: number) => Promise<TailValue | undefined>
  /** Stop querying while the summary is not drawn; its filter stays. */
  pause: () => void
  /** Query again once the summary is drawn, reading what changed while it was not. */
  resume: () => void
  /** Say whether its header is in view: out of it, it sends no query (#305). */
  showInView: (inView: boolean) => void
  destroy: () => void
}

/** The part of a Mosaic query result, a Flechette table, read here. */
interface FlechetteTable {
  toArray: () => Record<string, unknown>[]
}

/** The `segment` a row of the filtered query falls in, past the labelled values (1 to 20). */
const TAIL = LABELLED_VALUES + 1
const UNIQUE = LABELLED_VALUES + 2
const EMPTY = -1

/**
 * The column summary of a column of categories, over the page's engine. The
 * column's values and their counts are read once into a table derived from
 * the loaded one; the filtered layer is a Mosaic client filtered by
 * `selection`, to which it publishes its own point clause. Since the
 * selection cross-filters, a column's own filter never narrows its own layer.
 */
export function connectColumnCategories(params: {
  engine: PageEngine
  table: string
  column: string
  /** The column's DuckDB type, as `DESCRIBE` names it. */
  type: string
  selection: Selection
}): ColumnCategories {
  const { engine, table, selection } = params
  const coordinator: Coordinator = engine.coordinator
  const field = column(params.column)
  // Every filter of this column is written over this one node, which its
  // point clause names as its field.
  const value: ExprNode = isTextType(params.type) ? field : cast(field, 'VARCHAR')
  const empty: ExprNode = isTextType(params.type) ? or(isNull(value), sql`${value} = ''`) : isNull(value)

  const segments = shallowRef<CategorySegment[]>([])
  const distinct = ref<number>()
  const filtered = shallowRef<number[]>([])
  const picked = ref<CategoryPick>()
  const prepareError = ref<Error>()
  const queryError = ref<Error>()
  const error = computed(() => prepareError.value ?? queryError.value)

  /** The table of the column's values and their counts, once derived. */
  let derivedTable: string | undefined
  /** The labelled values, most frequent first. */
  let labelled: string[] = []
  /** Rows of the labelled values, which come before the tail's. */
  let beforeTail = 0

  function fail(into: Ref<Error | undefined>, cause: Error) {
    const message = errorText(cause)
    into.value = new Error(message)
    log.error({ action: 'summary_table:categories_failed', tag: 'connectColumnCategories', table, column: params.column, error: message })
  }

  /** The segment of each row: its labelled value's rank, the tail, the unique values or ∅. */
  function segmentOf(derived: string) {
    const ranked = labelled.length
      ? sql`list_position([${labelled.map(label => literal(label)).join(', ')}], ${value})`
      : literal(null)
    return sql`CASE WHEN ${empty} THEN ${literal(EMPTY)} ELSE coalesce(${ranked}, CASE WHEN ${value} IN (SELECT value_text FROM ${derived} WHERE NOT labelled AND row_count > 1) THEN ${literal(TAIL)} ELSE ${literal(UNIQUE)} END) END`
  }

  class CategoriesClient extends SummaryClient {
    // Mosaic does not catch a failed `prepare()`. One that fails after the
    // table is gone, its summary unmounted, has nothing to tell anyone.
    override async prepare() {
      try {
        await this.#readTotal()
      }
      catch (cause) {
        if (!this.destroyed)
          fail(prepareError, cause as Error)
      }
    }

    // A summary destroyed while it reads sends nothing more: its table may
    // be dropped by then, and every query to it would fail for nothing (#312).
    async #readTotal() {
      // Ordered by count, then by value, so that ties read alphabetically.
      const order = 'row_count DESC, value_text'
      // `rows_before_next`: the rows of this value and of every value before
      // it, by which a position inside the tail finds its value.
      const derived = await engine.derive(table, `
        SELECT value_text, row_count, value_rank,
          value_rank <= ${LABELLED_VALUES} AND (row_count > 1 OR distinct_values <= ${LABELLED_VALUES}) AS labelled,
          rows_before_next
        FROM (
          SELECT value_text, row_count,
            row_number() OVER (ORDER BY ${order}) AS value_rank,
            sum(row_count) OVER (ORDER BY ${order} ROWS UNBOUNDED PRECEDING) AS rows_before_next,
            count(*) OVER () AS distinct_values
          FROM (SELECT ${value} AS value_text, count(*) AS row_count FROM ${table} WHERE NOT (${empty}) GROUP BY ALL)
        )`)
      if (this.destroyed)
        return
      const top = await coordinator.query(
        `SELECT value_text, row_count FROM ${derived} WHERE labelled ORDER BY value_rank`,
      ) as FlechetteTable
      if (this.destroyed)
        return
      const [rest] = (await coordinator.query(`
        SELECT count(*) AS distinct_values,
          count(*) FILTER (WHERE NOT labelled AND row_count > 1) AS tail_values,
          coalesce(sum(row_count) FILTER (WHERE NOT labelled AND row_count > 1), 0) AS tail_rows,
          count(*) FILTER (WHERE NOT labelled AND row_count = 1) AS unique_values,
          coalesce(sum(row_count) FILTER (WHERE NOT labelled AND row_count = 1), 0) AS unique_rows
        FROM ${derived}`) as FlechetteTable).toArray()
      if (this.destroyed)
        return
      const emptyRows = await coordinator.query(
        Query.from(table).select({ count: count() }).where(empty),
      ) as FlechetteTable

      const read: CategorySegment[] = top.toArray().map(row => ({
        segment: 'value',
        value: String(row.value_text),
        rows: Number(row.row_count),
        values: 1,
      }))
      labelled = read.map(segment => segment.value!)
      beforeTail = read.reduce((rows, segment) => rows + segment.rows, 0)
      const tailRows = Number(rest?.tail_rows ?? 0)
      const uniqueRows = Number(rest?.unique_rows ?? 0)
      const emptyCount = Number(emptyRows.toArray()[0]?.count ?? 0)
      if (tailRows)
        read.push({ segment: 'tail', rows: tailRows, values: Number(rest?.tail_values) })
      if (uniqueRows)
        read.push({ segment: 'unique', rows: uniqueRows, values: Number(rest?.unique_values) })
      if (emptyCount)
        read.push({ segment: 'empty', rows: emptyCount, values: 0 })
      derivedTable = derived
      distinct.value = Number(rest?.distinct_values ?? 0)
      segments.value = read
    }

    override query(filter?: FilterExpr | null) {
      // A summary whose values could not be read counts nothing.
      if (!derivedTable)
        return Query.from(table).select({ segment: literal(0), count: count() }).where(literal(false))
      // Grouped by position: by name, a column called `segment` would
      // take the alias's place.
      return Query.from(table)
        .select({ segment: segmentOf(derivedTable), count: count() })
        .where(filter ?? [])
        .groupby(literal(1))
    }

    override queryResult(data: unknown) {
      const counts = new Map<number, number>()
      for (const row of (data as FlechetteTable).toArray())
        counts.set(Number(row.segment), Number(row.count))
      filtered.value = segments.value.map((segment, index) => counts.get(
        segment.segment === 'value' ? index + 1 : segment.segment === 'tail' ? TAIL : segment.segment === 'unique' ? UNIQUE : EMPTY,
      ) ?? 0)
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
      picked.value = undefined
    }
  }

  const client = new CategoriesClient(selection)
  coordinator.connect(client)

  /** The point clause for `pick`, over the column's one value node. */
  function clauseOf(pick: CategoryPick | undefined): SelectionClause {
    const predicate = !pick
      ? null
      : pick.segment === 'value'
        ? sql`${value} = ${literal(pick.value)}`
        : pick.segment === 'empty'
          ? empty
          : sql`${value} IN (SELECT value_text FROM ${derivedTable!} WHERE NOT labelled AND row_count = 1)`
    return { source: client, clients: new Set([client]), meta: { type: 'point' }, fields: [value], value: pick ?? null, predicate }
  }

  /**
   * The first of the tail's values, ordered by count, that `where` keeps, past
   * `skip` of them. None once the summary is destroyed: its caller picks the
   * value read, which would set a filter no summary draws (#312).
   */
  async function readTailValue(where: string, skip = 0): Promise<TailValue | undefined> {
    if (!derivedTable || client.destroyed)
      return undefined
    const [row] = (await coordinator.query(`
      SELECT value_text, row_count FROM ${derivedTable}
      WHERE NOT labelled AND row_count > 1 AND ${where}
      ORDER BY value_rank LIMIT 1 OFFSET ${skip}`) as FlechetteTable).toArray()
    if (!row || client.destroyed)
      return undefined
    const tailValue = String(row.value_text)
    const left = await coordinator.query(
      // `true`: the other columns' filters even when this column's own
      // clause is the latest, which without it skips them all.
      Query.from(table).select({ count: count() }).where(sql`${value} = ${literal(tailValue)}`, selection.predicate(client, true) ?? []),
      { cache: false },
    ) as FlechetteTable
    if (client.destroyed)
      return undefined
    return { value: tailValue, rows: Number(row.row_count), left: Number(left.toArray()[0]?.count ?? 0) }
  }

  return {
    segments,
    distinct,
    filtered,
    picked,
    redrawing: readonly(client.redrawing),
    error,
    pick: (pick) => {
      picked.value = pick
      selection.update(clauseOf(pick))
    },
    tailValueAt: offset => readTailValue(`rows_before_next > ${beforeTail + Math.max(0, Math.floor(offset))}`),
    tailValueRanked: rank => readTailValue('TRUE', Math.max(0, Math.floor(rank))),
    pause: () => client.pause(),
    resume: () => client.resume(),
    showInView: inView => client.showInView(inView),
    destroy: () => {
      // Its clause goes with it, so no filter is left that nothing shows.
      if (picked.value)
        selection.update(clauseOf(undefined))
      client.destroy()
    },
  }
}
