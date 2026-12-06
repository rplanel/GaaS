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
 * Every line is read as `reading` says, and a row may have any number of
 * fields: the table has as many columns as the widest row, header row
 * included, and a shorter row is padded with empty cells. A `#` line or a
 * blank line before the header row (or the first row) is a comment, never a
 * row. A column's title comes from `titles`, else from the header row,
 * else, with no header row, from the last `#` line before the first row
 * when that line has more than one field, or when it is the file's first
 * and only `#` line and the table has one column (a `#` line of one field
 * after other `#` lines is a note); a column named by none is `c1`, `c2`, …
 * by position. A file with no row is a table with no rows, keeping its
 * titles.
 */
export interface SummaryTableLayout {
  /**
   * How a line is read, as Galaxy reads the dataset's format:
   *
   * - `split` (the default), as `Tabular.set_meta` reads `tabular`, `bed`,
   *   `interval`, …: a line is a row, cut at every delimiter, and a `"` is
   *   text like any other character. A line starting with `#`, or a blank
   *   line, is a comment wherever it is.
   * - `quoted`, as `BaseCSV.set_meta` reads `csv` and `tsv`, with Python's
   *   `csv` module: a cell may be quoted with `"`, and a quoted cell may hold
   *   the delimiter, line breaks and `""` for a `"`. Only the comments before
   *   the header row (or the first row) are taken out: after it every line
   *   is data, one starting with `#` included, and only a blank line between
   *   rows is skipped.
   */
  reading?: 'split' | 'quoted'
  /**
   * Which line is the header row, never a row itself:
   *
   * - `first`: the first line that is not a comment.
   * - `comment-or-first`, for column names read off the file's first line
   *   when it starts with `#`: the last `#` line before the first line that
   *   is not a comment (blank lines may come between them), its `#` taken
   *   off, when it has more than one field, however many that line has, or
   *   when it is the file's first and only `#` line and both have one field;
   *   else the first line that is not a comment.
   *
   * With none, every line that is not a comment is a row.
   */
  headerRow?: 'first' | 'comment-or-first'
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
