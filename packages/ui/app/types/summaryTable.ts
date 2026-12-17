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
   * - `detect`, for a file whose columns were typed from the lines after
   *   its header row, as Galaxy's `Tabular.set_meta` types a `tabular`
   *   dataset whose first line is not a comment:
   *   the first line that is not a comment, when it reads as no row of
   *   `types`. That is when `types` are one per column of the file, at
   *   least one is `integer` or `decimal`, and in every such column the
   *   line's cell is filled and reads as no number (`na`, in any case, reads
   *   as one, as it does for Galaxy). Else the file has no header row: a
   *   file of text columns alone never has one.
   *
   * With none, every line that is not a comment is a row.
   */
  headerRow?: 'first' | 'comment-or-first' | 'detect'
  /**
   * The title of each column, by position. Titles that are not one per
   * column of the file are wrong about it, and none is used (#295).
   */
  titles?: string[]
  /**
   * The type of each column, by position; a column with none is text. Types
   * that are not one per column of the file are wrong about it: none is
   * used, and each column's type is read from its cells instead, `integer`
   * when its cells all read as whole numbers, `decimal` when they all read
   * as numbers, else `text`, empty cells aside (#295).
   */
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

/**
 * A column kind: a column of numbers is summarised by a histogram, a column
 * of categories by its categories.
 */
export type SummaryTableColumnKind = 'numbers' | 'categories'

/** How the developer presents one column of a summary table. */
export interface SummaryTableColumnConfig {
  /** The title drawn in its header; its name in the table by default. */
  title?: string
  /**
   * Whether it is left out of the drawn columns. A hidden column is still
   * loaded, a filter on it set in the shared filter state still narrows the
   * rows, and the search box still searches it when it is searchable: give
   * it `searchable: false` too to leave it out.
   */
  hidden?: boolean
  /**
   * Where it is drawn: columns with an `order` come first, from the lowest
   * up, then the others in the table's order.
   */
  order?: number
  /**
   * Its kind, over the one its type gives (Galaxy's column type, a Parquet
   * schema or CSV detection). A column of text or of true/false made
   * `numbers` is read as numbers when the table is loaded: as whole numbers
   * if every value that reads as a number is one, else as decimal numbers,
   * and a cell that reads as no number is empty; a column of another type,
   * such as dates, stays categories, with a warning logged. A column made `categories` keeps its
   * type.
   */
  kind?: SummaryTableColumnKind
  /**
   * Whether the search box searches it, drawn or hidden. By default text
   * columns are, and others are not; another column turned on is searched
   * in DuckDB's text form of its values.
   */
  searchable?: boolean
}

/**
 * The columns configuration of a summary table, by column name: the name the
 * table gives the column (Galaxy's column name, the header row's title, or
 * `c1`, `c2`, …). A column it does not name is drawn as the table has it.
 */
export type SummaryTableColumns = Record<string, SummaryTableColumnConfig>
