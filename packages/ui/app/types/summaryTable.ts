/**
 * The largest CSV or TSV source a summary table loads, by default, in bytes
 * (100 MB): such a source is downloaded whole into the page (ADR 0011).
 */
export const SUMMARY_TABLE_CEILING = 100_000_000

/** A file format a summary table reads. */
export type SummaryTableFormat = 'csv' | 'tsv' | 'parquet'

/**
 * How a column's values are read: as whole numbers, as decimal numbers, or
 * as text. Whole and decimal numbers give the column kind numbers, text the
 * kind categories. A cell that does not read as its column's type is empty.
 */
export type SummaryTableColumnType = 'integer' | 'decimal' | 'text'

/**
 * How a CSV or TSV source is laid out, when its file does not say it in a
 * header row DuckDB can detect, as a Galaxy tabular dataset does not.
 *
 * With a layout, a line starting with `#`, or a blank line, is a comment
 * wherever it is in the file, as Galaxy counts one: it is never loaded as a
 * row. With `headerRow`, the first other line is the header row, also never
 * a row. A column's title comes from `titles`, else from the header row,
 * else from the last `#` line before the first row when that line has as
 * many fields as the rows; a column named by none is `c1`, `c2`, … by
 * position. A file with no row is a table with no rows, keeping its titles.
 */
export interface SummaryTableLayout {
  /** Whether the first line that is not a comment is a header row. */
  headerRow?: boolean
  /** The title of each column, by position. */
  titles?: string[]
  /** The type of each column, by position; a column with none is text. */
  types?: SummaryTableColumnType[]
}

/**
 * A Storage object a summary table reads, through a signed URL created with
 * the current session. Its format is the one declared, else its extension's.
 */
export interface SummaryTableSource {
  bucket: string
  path: string
  format?: SummaryTableFormat
  /**
   * The object's size in bytes, checked against the table's ceiling before a
   * CSV or TSV source is downloaded. When it is not given, Storage is asked.
   */
  size?: number
  layout?: SummaryTableLayout
}
