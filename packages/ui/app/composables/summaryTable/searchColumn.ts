import { column, contains, literal, lower, Query, sql } from '@uwdata/mosaic-sql'
import { isFloatingType, isTextType } from './columnTypes'
import { freeName, sqlIdentifier } from './sqlText'

/**
 * The column a summary table searches holds the lower-cased text of each
 * row's text columns, joined by a separator taken out of every value first,
 * so no match can span two columns (`searchPredicate`). It is named
 * `SEARCH_COLUMN` then its table's name, or that name with a `_2`, `_3`, …
 * suffix when a column of the file holds it (`freeName`), and no summary
 * shows it. No two tables share the name, as none share their row column's
 * (`PageEngine.load`): a table with no row column is filtered by its search
 * column, and that filter fails any other table filtered by the same
 * selection rather than search it for the same text.
 */
const SEARCH_COLUMN = '__gaas_search'

/** What joins the columns of a search column: U+001F, the unit separator. */
const SEARCH_SEPARATOR = '\u001F'

/**
 * Whether a row's search column `searchColumn` (`PageEngine.load`) holds
 * `text`, ignoring case: `contains` matches it literally, `%`, `_` and `\`
 * included. The text is lower-cased by DuckDB, as the column was, and loses
 * its separators, as the values did.
 */
export function searchPredicate(searchColumn: string, text: string) {
  return contains(column(searchColumn), lower(literal(text.replaceAll(SEARCH_SEPARATOR, ''))))
}

/**
 * The hits of a search for `text` in the loaded table `table`: the row
 * column `rowColumn` of each row whose search column `searchColumn` holds it
 * (`searchPredicate`). Derived once per text (`PageEngine.derive`), they are
 * what every query filtered by the search reads (`hitsPredicate`), so the
 * search column is scanned once, not once per query (#303).
 */
export function searchHitsQuery(table: string, searchColumn: string, rowColumn: string, text: string) {
  return Query.from(table).select(rowColumn).where(searchPredicate(searchColumn, text)).toString()
}

/** Whether a row's row column `rowColumn` is among the hits `hits` (`searchHitsQuery`). */
export function hitsPredicate(rowColumn: string, hits: string) {
  return sql`${column(rowColumn)} IN (SELECT ${column(rowColumn)} FROM ${hits})`
}

/** The columns a search column holds beyond, or short of, every text column. */
export interface SearchedColumns {
  include?: string[]
  exclude?: string[]
}

/** A search column to add to a table: its name, and the SQL that computes it. */
export interface SearchColumn {
  column: string
  sql: string
}

/**
 * The text a column is searched by: its own for a text column, else DuckDB's
 * text of it. A floating-point column's NaN is no text, as its cell draws
 * none (#318); `concat_ws` skips it.
 */
function searchedText({ name, type }: { name: string, type: string }) {
  const field = sqlIdentifier(name)
  if (isTextType(type))
    return field
  if (isFloatingType(type))
    return `CASE WHEN isnan(${field}) THEN NULL ELSE CAST(${field} AS VARCHAR) END`
  return `CAST(${field} AS VARCHAR)`
}

/**
 * The search column of the table `table`, whose columns are `columns`: its
 * name and its SQL over the columns searched, or nothing when none is. The
 * table's row column `rowColumn` is never searched.
 */
export function searchColumnOf(table: string, columns: { name: string, type: string }[], { include = [], exclude = [] }: SearchedColumns, rowColumn?: string): SearchColumn | undefined {
  const texts = columns
    .filter(column => column.name !== rowColumn)
    .filter(column => include.includes(column.name) || (isTextType(column.type) && !exclude.includes(column.name)))
    .map(column => searchedText(column))
  if (texts.length === 0)
    return undefined
  const separator = `chr(${SEARCH_SEPARATOR.charCodeAt(0)})`
  return {
    column: freeName(`${SEARCH_COLUMN}_${table}`, columns.map(column => column.name)),
    sql: `lower(concat_ws(${separator}, ${texts.map(text => `replace(${text}, ${separator}, '')`).join(', ')}))`,
  }
}
