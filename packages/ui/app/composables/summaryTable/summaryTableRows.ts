import type { Coordinator, Selection } from '@uwdata/mosaic-core'
import type { FilterExpr } from '@uwdata/mosaic-sql'
import type { Ref, ShallowRef } from 'vue'
import type { FlechetteTable } from './summaryClient'
import { MosaicClient } from '@uwdata/mosaic-core'
import { asc, cast, column, count, desc, Query, sql } from '@uwdata/mosaic-sql'
import { log } from 'evlog/client'
import { computed, ref, shallowRef } from 'vue'
import { isEmptyCell, isFloatingType, isReadAsItIs, isSingleFloatType } from './columnTypes'
import { errorText } from './errorText'
import { isRetriedByMosaic } from './summaryClient'

/** Rows fetched per query as the reader scrolls. */
export const ROWS_PAGE_SIZE = 100

export type SummaryTableRow = Record<string, unknown>

/** A column of a loaded table. */
export interface SummaryTableColumn {
  name: string
  /** Its DuckDB type, as `DESCRIBE` names it. */
  type: string
}

/**
 * How the rows are sorted: by one column, ascending or descending, its empty
 * cells (`isEmptyCell`) last.
 */
export interface SummaryTableSort {
  column: string
  descending: boolean
}

export interface SummaryTableRows {
  /** The table's columns, in table order, its search and row columns left out. */
  columns: ShallowRef<SummaryTableColumn[]>
  /** Whether the table has its search column, once its columns are read. */
  searchable: Ref<boolean>
  /** The rows fetched so far, from the first one on. */
  rows: ShallowRef<SummaryTableRow[]>
  /** How many rows the filters leave, once counted. */
  total: Ref<number | undefined>
  /** How many rows the table has, once counted. */
  rowsInTable: Ref<number | undefined>
  /** Why the rows or their count could not be read, while either cannot. */
  error: Readonly<Ref<Error | undefined>>
  /**
   * Whether a filter narrowed the query `error` is of when it failed. The
   * count of the whole table reads no filter, so its failure is never one.
   */
  errorFiltered: Readonly<Ref<boolean>>
  /** Fetch the next page of rows, unless one is on its way or none is left. */
  loadMore: () => void
  /** Sort the rows as `sort` says, or in table order with none, from the first row again. */
  sortBy: (sort: SummaryTableSort | undefined) => void
  /**
   * Draw the columns named as made categories (`kind: 'categories'`): a
   * floating-point one as the text its column summary names its values by.
   * The rows are read again, from the first, only when that changes a cell:
   * whether they are.
   */
  drawAsCategories: (categoryColumns: string[]) => boolean
  destroy: () => void
}

/**
 * A query that failed: why, and whether a filter narrowed it when it did.
 * A failure keeps the state it was raised under until its client's next
 * answer, so clearing the filters does not turn it into another.
 */
interface Failure {
  error: Error
  filtered: boolean
}

/**
 * What the rows read of a column, under its own name: the cell as it is
 * (`isReadAsItIs`), or, where that would not reach the page as the value it
 * is, the text DuckDB writes of it. A 32-bit float is read back from that
 * text as the 64-bit number it writes (`isSingleFloatType`).
 *
 * A floating-point column made categories is read as that text too, which
 * is what its column summary names its values by: 5 as `5.0`, 10²⁰ as
 * `1e+20`, infinity as `inf` (#318). NaN, which the summary counts as empty,
 * is read as no value.
 */
function cellOf({ name, type }: SummaryTableColumn, categoryColumns: ReadonlySet<string>) {
  if (categoryColumns.has(name) && isFloatingType(type)) {
    const cell = column(name)
    return { [name]: sql`CASE WHEN ${isEmptyCell(cell, type)} THEN NULL ELSE ${cast(cell, 'VARCHAR')} END` }
  }
  if (isReadAsItIs(type))
    return name
  const text = cast(column(name), 'VARCHAR')
  return { [name]: isSingleFloatType(type) ? cast(text, 'DOUBLE') : text }
}

/**
 * Connect the rows of a loaded table to the page's Coordinator: one Mosaic
 * client fetches them a page at a time, another counts them. Both are
 * filtered by `selection`; the rows start again from the first when it changes.
 */
export function connectSummaryTableRows(params: {
  coordinator: Coordinator
  table: string
  /** The table's search column, as `PageEngine.load` named it, if it has one. */
  searchColumn?: string
  /**
   * The table's row column, as `PageEngine.load` named it, if it has one:
   * the last sort key. Without one, rows that tie keep no order from page to
   * page, and a sorted table can draw a row twice and another never.
   */
  rowColumn?: string
  /** The names of the columns made categories (`kind: 'categories'`), as of now. */
  categoryColumns?: string[]
  selection: Selection
}): SummaryTableRows {
  const { coordinator, table, searchColumn, rowColumn, selection } = params
  const columns = shallowRef<SummaryTableColumn[]>([])
  const searchable = ref(false)
  const rows = shallowRef<SummaryTableRow[]>([])
  const total = ref<number>()
  const rowsInTable = ref<number>()
  // Each client's answer clears only its own error; a failed count of the
  // whole table is never answered again, so it stays.
  const rowsError = ref<Failure>()
  const countError = ref<Failure>()
  const tableCountError = ref<Failure>()
  const failure = computed(() => rowsError.value ?? tableCountError.value ?? countError.value)
  const error = computed(() => failure.value?.error)
  const errorFiltered = computed(() => failure.value?.filtered ?? false)

  /** Whether any filter narrows the queries the selection filters, as of now. */
  function isFiltering() {
    return selection.clauses.some(clause => clause.predicate)
  }

  function fail(into: Ref<Failure | undefined>, cause: Error, filtered: boolean) {
    const message = errorText(cause)
    into.value = { error: new Error(message), filtered }
    log.error({ action: 'summary_table:query_failed', tag: 'connectSummaryTableRows', table, error: message })
  }

  class RowsClient extends MosaicClient {
    /** Where the next query starts: past the fetched rows when paging, else at the first row. */
    #nextOffset = 0
    /** The offset of each query sent and not answered yet, oldest first. */
    #sent: number[] = []
    #sort: SummaryTableSort | undefined
    #categoryColumns: ReadonlySet<string> = new Set(params.categoryColumns)

    // A page of rows cannot be pre-aggregated; saying so also keeps Mosaic
    // from calling `query()` for anything but a query it sends.
    override get filterStable() {
      return false
    }

    override async prepare() {
      const described = await coordinator.query(`DESCRIBE ${table}`) as FlechetteTable
      const all = described.toArray().map(column => ({ name: String(column.column_name), type: String(column.column_type) }))
      columns.value = all.filter(column => column.name !== searchColumn && column.name !== rowColumn)
      searchable.value = all.some(column => column.name === searchColumn)
    }

    // Every query Mosaic sends comes from here, including the one it sends on
    // its own when the filters change, which starts from the first row.
    override query(filter?: FilterExpr | null) {
      const offset = this.#nextOffset
      this.#nextOffset = 0
      this.#sent.push(offset)
      // Empty cells last either way: NULL, and an empty string or NaN, which
      // DuckDB would sort among the values. Rows that tie stay in file order,
      // by the row column: DuckDB picks tied rows afresh for each page, so
      // without it one page repeats rows another leaves out. The sort names
      // its column with the table: an ORDER BY reads a bare name as the
      // select's alias first, which for a cell read as text is its text.
      const sort = this.#sort
      const sorted = sort && columns.value.find(({ name }) => name === sort.column)
      return Query.from(table)
        .select(...columns.value.map(cell => cellOf(cell, this.#categoryColumns)))
        .where(filter ?? [])
        .orderby(sort && sorted
          ? [
              asc(isEmptyCell(column(sort.column, table), sorted.type)),
              (sort.descending ? desc : asc)(column(sort.column, table)),
              ...rowColumn ? [asc(column(rowColumn))] : [],
            ]
          : [])
        .limit(ROWS_PAGE_SIZE)
        .offset(offset)
    }

    override queryResult(data: unknown) {
      const offset = this.#sent.shift() ?? 0
      const page = (data as FlechetteTable).toArray()
      rows.value = offset === 0 ? page : [...rows.value, ...page]
      rowsError.value = undefined
      return this
    }

    override queryError(cause: Error) {
      this.#sent.shift()
      fail(rowsError, cause, isFiltering())
      return this
    }

    loadMore() {
      if (this.#sent.length > 0 || total.value === undefined || rows.value.length >= total.value)
        return
      this.#nextOffset = rows.value.length
      void this.requestQuery()
    }

    sortBy(sort: SummaryTableSort | undefined) {
      this.#sort = sort
      this.#nextOffset = 0
      void this.requestQuery()
    }

    drawAsCategories(categoryColumns: string[]) {
      const next = new Set(categoryColumns)
      // Only a floating-point column's cells are drawn otherwise as categories.
      const changes = columns.value.some(({ name, type }) =>
        isFloatingType(type) && next.has(name) !== this.#categoryColumns.has(name))
      this.#categoryColumns = next
      if (!changes)
        return false
      this.#nextOffset = 0
      void this.requestQuery()
      return true
    }
  }

  class CountClient extends MosaicClient {
    destroyed = false

    // Mosaic does not catch a failed `prepare()`; one that fails once the
    // table is gone has nothing to tell anyone.
    override async prepare() {
      try {
        const counted = await coordinator.query(Query.from(table).select({ count: count() })) as FlechetteTable
        rowsInTable.value = Number(counted.toArray()[0]?.count ?? 0)
      }
      catch (cause) {
        if (!this.destroyed)
          fail(tableCountError, cause as Error, false)
      }
    }

    override destroy() {
      this.destroyed = true
      super.destroy()
    }

    override query(filter?: FilterExpr | null) {
      return Query.from(table).select({ count: count() }).where(filter ?? [])
    }

    override queryResult(data: unknown) {
      total.value = Number((data as FlechetteTable).toArray()[0]?.count ?? 0)
      countError.value = undefined
      return this
    }

    // A failed pre-aggregated query is followed by the standard one.
    override queryError(cause: Error) {
      if (!isRetriedByMosaic(coordinator, cause))
        fail(countError, cause, isFiltering())
      return this
    }
  }

  const rowsClient = new RowsClient(selection)
  const countClient = new CountClient(selection)
  coordinator.connect(rowsClient)
  coordinator.connect(countClient)

  return {
    columns,
    searchable,
    rows,
    total,
    rowsInTable,
    error,
    errorFiltered,
    loadMore: () => rowsClient.loadMore(),
    sortBy: sort => rowsClient.sortBy(sort),
    drawAsCategories: categoryColumns => rowsClient.drawAsCategories(categoryColumns),
    destroy: () => {
      rowsClient.destroy()
      countClient.destroy()
    },
  }
}
