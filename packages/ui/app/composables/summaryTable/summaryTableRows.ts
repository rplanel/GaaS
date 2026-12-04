import type { Coordinator, Selection } from '@uwdata/mosaic-core'
import type { FilterExpr } from '@uwdata/mosaic-sql'
import type { Ref, ShallowRef } from 'vue'
import { MosaicClient } from '@uwdata/mosaic-core'
import { count, Query } from '@uwdata/mosaic-sql'
import { log } from 'evlog/client'
import { ref, shallowRef } from 'vue'
import { isRetriedByMosaic } from '../usePageEngine'
import { errorText } from './errorText'

/** Rows fetched per query as the reader scrolls. */
export const ROWS_PAGE_SIZE = 100

export type SummaryTableRow = Record<string, unknown>

/** A column of a loaded table. */
export interface SummaryTableColumn {
  name: string
  /** Its DuckDB type, as `DESCRIBE` names it. */
  type: string
}

/** The part of a Mosaic query result, a Flechette table, read here. */
interface FlechetteTable {
  toArray: () => SummaryTableRow[]
}

export interface SummaryTableRows {
  /** The table's columns, in table order. */
  columns: ShallowRef<SummaryTableColumn[]>
  /** The rows fetched so far, from the first one on. */
  rows: ShallowRef<SummaryTableRow[]>
  /** How many rows the filters leave, once counted. */
  total: Ref<number | undefined>
  /** How many rows the table has, once counted. */
  rowsInTable: Ref<number | undefined>
  error: Ref<Error | undefined>
  /** Fetch the next page of rows, unless one is on its way or none is left. */
  loadMore: () => void
  destroy: () => void
}

/**
 * Connect the rows of a loaded table to the page's Coordinator: one Mosaic
 * client fetches them a page at a time, another counts them. Both are
 * filtered by `selection`; the rows start again from the first when it changes.
 */
export function connectSummaryTableRows(params: {
  coordinator: Coordinator
  table: string
  selection: Selection
}): SummaryTableRows {
  const { coordinator, table, selection } = params
  const columns = shallowRef<SummaryTableColumn[]>([])
  const rows = shallowRef<SummaryTableRow[]>([])
  const total = ref<number>()
  const rowsInTable = ref<number>()
  const error = ref<Error>()

  function fail(cause: Error) {
    const message = errorText(cause)
    error.value = new Error(message)
    log.error({ action: 'summary_table:query_failed', tag: 'connectSummaryTableRows', table, error: message })
  }

  class RowsClient extends MosaicClient {
    /** Where the next query starts: past the fetched rows when paging, else at the first row. */
    #nextOffset = 0
    /** The offset of each query sent and not answered yet, oldest first. */
    #sent: number[] = []

    // A page of rows cannot be pre-aggregated; saying so also keeps Mosaic
    // from calling `query()` for anything but a query it sends.
    override get filterStable() {
      return false
    }

    override async prepare() {
      const described = await coordinator.query(`DESCRIBE ${table}`) as FlechetteTable
      columns.value = described.toArray().map(column => ({ name: String(column.column_name), type: String(column.column_type) }))
    }

    // Every query Mosaic sends comes from here, including the one it sends on
    // its own when the filters change, which starts from the first row.
    override query(filter?: FilterExpr | null) {
      const offset = this.#nextOffset
      this.#nextOffset = 0
      this.#sent.push(offset)
      return Query.from(table)
        .select('*')
        .where(filter ?? [])
        .limit(ROWS_PAGE_SIZE)
        .offset(offset)
    }

    override queryResult(data: unknown) {
      const offset = this.#sent.shift() ?? 0
      const page = (data as FlechetteTable).toArray()
      rows.value = offset === 0 ? page : [...rows.value, ...page]
      error.value = undefined
      return this
    }

    override queryError(cause: Error) {
      this.#sent.shift()
      fail(cause)
      return this
    }

    loadMore() {
      if (this.#sent.length > 0 || total.value === undefined || rows.value.length >= total.value)
        return
      this.#nextOffset = rows.value.length
      void this.requestQuery()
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
          fail(cause as Error)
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
      return this
    }

    // A failed pre-aggregated query is followed by the standard one.
    override queryError(cause: Error) {
      if (!isRetriedByMosaic(coordinator, cause))
        fail(cause)
      return this
    }
  }

  const rowsClient = new RowsClient(selection)
  const countClient = new CountClient(selection)
  coordinator.connect(rowsClient)
  coordinator.connect(countClient)

  return {
    columns,
    rows,
    total,
    rowsInTable,
    error,
    loadMore: () => rowsClient.loadMore(),
    destroy: () => {
      rowsClient.destroy()
      countClient.destroy()
    },
  }
}
