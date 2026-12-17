import type { SummaryTableLayout } from '../../types/summaryTable'

/**
 * The lines of a CSV or TSV file a summary table loads with a layout
 * (`SummaryTableLayout`): its comments and header row are found and taken
 * out here, in the page, before DuckDB reads its rows.
 */

const HASH = 0x23
const QUOTE = 0x22
const NEWLINE = 0x0A
const RETURN = 0x0D

/** A file's rows, and what the lines before its first row say. */
export interface FileRows {
  /** The file's rows: what follows its header row, comments taken out. */
  bytes: Uint8Array
  /** The fields of the header row, when the file has one. */
  header?: string[]
  /**
   * The fields of the last `#` line before the first row, without its `#`,
   * when that line can be a header: it has more than one field, or it is the
   * file's first and only `#` line. A one-field `#` line after other `#`
   * lines is a note, and leaves this unset. Whether it names the columns
   * depends on the table's width too (`commentNames`).
   */
  headerComment?: string[]
  /** The fields of the widest row, header row included. */
  columnCount: number
  /** Whether the file has a row. */
  hasData: boolean
}

/**
 * Take a file's comments and header row out of it, and count the fields of
 * its widest row, as `layout` says (see `SummaryTableLayout`):
 *
 * - Every `#` line and blank line before the first other line is a comment.
 *   The last `#` line is kept as `headerComment` when it can be a header:
 *   it has more than one field, or it is the file's first and only `#` line.
 * - With `headerRow`, the header row is found there: with `first`, the first
 *   line that is not a comment; with `comment-or-first`, `headerComment`
 *   when it has more than one field, however many the first other line
 *   has, or when both have one (`commentNames`); else the first other line.
 *   Read `quoted`, the header row ends where its record ends, so a quoted
 *   cell's line break stays inside it. With `detect`, the first other line
 *   is the header row only when it reads as no row of the layout's types
 *   (`readsAsHeader`) and those types are one per column of the file.
 * - Read `split`, every line after it is cut at every delimiter, and one
 *   starting with `#`, or blank, is a comment too.
 * - Read `quoted`, what follows is handed to DuckDB as it is, and its fields
 *   are counted the way DuckDB and Python's `csv` module read a well-formed
 *   file: a `"` opens a quoted cell only at the start of a cell. A malformed
 *   quote that DuckDB reads otherwise fails the load.
 *
 * DuckDB's own `comment` option cuts a line at any `#`, and its sniffer
 * sizes the table on the first rows; neither is used.
 */
export function rowsOf(bytes: Uint8Array, layout: SummaryTableLayout, delim: string): FileRows {
  const quoted = layout.reading === 'quoted'
  const decoder = new TextDecoder()
  const text = (line: Uint8Array) => decoder.decode(line).replace(/\r?\n$/, '')
  const fieldsOf = (line: string) => (quoted ? quotedFields(line, delim) : line.split(delim)).map(field => field.trim())

  let from = 0
  let lastComment: string[] | undefined
  let commentLines = 0
  while (from < bytes.length) {
    const end = lineEnd(bytes, from)
    const line = bytes.subarray(from, end)
    if (line[0] === HASH) {
      lastComment = fieldsOf(text(line.subarray(1)))
      commentLines++
    }
    else if (!isBlank(line)) {
      break
    }
    from = end
  }
  // The last `#` line, when it can be a header: it has more than one field
  // (a tab-separated `#chrom start end`, after `##` lines or not), or it is
  // the file's first and only `#` line. A lone field after other `#` lines
  // is a note.
  const headerComment = (lastComment?.length ?? 0) > 1 || (commentLines === 1 && bytes[0] === HASH)
    ? lastComment
    : undefined

  const rowsFrom = (start: number) => quoted ? quotedRows(bytes, start, delim) : splitRows(bytes, start, delim)

  let header: string[] | undefined
  const firstLine = from
  if (layout.headerRow && from < bytes.length) {
    const end = quoted ? recordEnd(bytes, from, delim) : lineEnd(bytes, from)
    const first = fieldsOf(text(bytes.subarray(from, end)))
    const named = layout.headerRow === 'comment-or-first' ? commentNames(headerComment, first.length) : undefined
    if (named) {
      header = named
    }
    else if (layout.headerRow !== 'detect' || readsAsHeader(first, layout.types)) {
      header = first
      from = end
    }
  }

  let body = rowsFrom(from)
  // Types that are not one per column are wrong about the file (#295): they
  // say nothing of its first line, which is a row again.
  if (layout.headerRow === 'detect' && header && layout.types?.length !== Math.max(header.length, body.columnCount)) {
    header = undefined
    body = rowsFrom(firstLine)
  }
  return {
    ...body,
    header,
    headerComment,
    columnCount: Math.max(header?.length ?? 0, body.columnCount),
  }
}

/**
 * A cell Galaxy's `Tabular.set_meta` reads as a number: what Python's `int`
 * or `float` takes, underscores refused, and `na`, which it takes for a
 * float.
 */
const GALAXY_NUMBER = /^(?:[+-]?(?:(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?|inf(?:inity)?|nan)|na)$/i

/**
 * Whether the fields of a file's first line are a header row, going by the
 * types of its columns (`SummaryTableLayout.headerRow`, `detect`): at least
 * one column is typed as numbers, and in every such column the line's cell
 * is filled and reads as no number. Galaxy types a `tabular` dataset's
 * columns from the lines after the first, so its number columns say nothing
 * of the first line, and text there is the trace of a header row.
 */
function readsAsHeader(first: string[], types: SummaryTableLayout['types']) {
  const numbers = (types ?? []).flatMap((type, i) => type === 'text' ? [] : [i])
  return numbers.length > 0 && numbers.every(i => !!first[i] && !GALAXY_NUMBER.test(first[i]))
}

/**
 * The names a `#` line kept as `FileRows.headerComment` gives the columns of
 * rows `width` fields wide: with more than one field, it names them however
 * many fields the rows have (the table is as wide as the wider of the two);
 * a lone field names them only when the rows have one field too.
 */
export function commentNames(headerComment: string[] | undefined, width: number) {
  return headerComment && (headerComment.length > 1 || width === 1) ? headerComment : undefined
}

/**
 * The end of the quoted record starting at `from`, its line break included:
 * a line break inside a quoted cell does not end it.
 */
function recordEnd(bytes: Uint8Array, from: number, delim: string) {
  const delimiter = delim.charCodeAt(0)
  let inQuotes = false
  let cellStart = true
  for (let i = from; i < bytes.length; i++) {
    const byte = bytes[i]
    if (inQuotes) {
      if (byte === QUOTE) {
        if (bytes[i + 1] === QUOTE)
          i++
        else
          inQuotes = false
      }
      continue
    }
    if (byte === NEWLINE)
      return i + 1
    inQuotes = byte === QUOTE && cellStart
    cellStart = byte === delimiter
  }
  return bytes.length
}

/** The end of the line starting at `from`, its line break included. */
function lineEnd(bytes: Uint8Array, from: number) {
  const newline = bytes.indexOf(NEWLINE, from)
  return newline === -1 ? bytes.length : newline + 1
}

function isBlank(line: Uint8Array) {
  return line.length === 0 || line[0] === NEWLINE || (line[0] === RETURN && (line.length === 1 || line[1] === NEWLINE))
}

/**
 * The rows of a split file from `from` on: every line but those starting
 * with `#` and blank ones, each cut at every delimiter (`Tabular.set_meta`).
 */
function splitRows(bytes: Uint8Array, from: number, delim: string): Pick<FileRows, 'bytes' | 'columnCount' | 'hasData'> {
  const delimiter = delim.charCodeAt(0)
  const kept: Uint8Array[] = []
  let length = 0
  let columnCount = 0
  while (from < bytes.length) {
    const end = lineEnd(bytes, from)
    const line = bytes.subarray(from, end)
    from = end
    if (line[0] === HASH || isBlank(line))
      continue
    let fields = 1
    for (let at = line.indexOf(delimiter); at !== -1; at = line.indexOf(delimiter, at + 1))
      fields++
    columnCount = Math.max(columnCount, fields)
    kept.push(line)
    length += line.length
  }
  if (length === bytes.length)
    return { bytes, columnCount, hasData: length > 0 }
  const out = new Uint8Array(length)
  let at = 0
  for (const line of kept) {
    out.set(line, at)
    at += line.length
  }
  return { bytes: out, columnCount, hasData: length > 0 }
}

/**
 * The rows of a quoted file from `from` on, left whole, and the fields of the
 * widest. A blank line between rows is no row; DuckDB skips it too.
 */
function quotedRows(bytes: Uint8Array, from: number, delim: string): Pick<FileRows, 'bytes' | 'columnCount' | 'hasData'> {
  const delimiter = delim.charCodeAt(0)
  let columnCount = 0
  let fields = 1
  let inQuotes = false
  let cellStart = true
  let blank = true
  for (let i = from; i <= bytes.length; i++) {
    const byte = i < bytes.length ? bytes[i] : NEWLINE
    if (inQuotes) {
      if (byte === QUOTE) {
        if (bytes[i + 1] === QUOTE)
          i++
        else
          inQuotes = false
      }
      continue
    }
    if (byte === NEWLINE) {
      if (!blank)
        columnCount = Math.max(columnCount, fields)
      fields = 1
      cellStart = true
      blank = true
    }
    else if (byte === delimiter) {
      fields++
      cellStart = true
      blank = false
    }
    else if (byte !== RETURN) {
      inQuotes = byte === QUOTE && cellStart
      cellStart = false
      blank = false
    }
  }
  // A quote still open at the end is one last row, as Python's `csv` module
  // reads it; DuckDB reads it too, or fails the load.
  if (inQuotes)
    columnCount = Math.max(columnCount, fields)
  return { bytes: from === 0 ? bytes : bytes.slice(from), columnCount, hasData: columnCount > 0 }
}

/** The cells of one line of a quoted file, unquoted. */
function quotedFields(line: string, delim: string): string[] {
  const fields: string[] = []
  let field = ''
  let inQuotes = false
  let cellStart = true
  for (let i = 0; i < line.length; i++) {
    const char = line[i]!
    if (inQuotes) {
      if (char !== '"')
        field += char
      else if (line[i + 1] === '"')
        field += line[++i]
      else
        inQuotes = false
    }
    else if (char === delim) {
      fields.push(field)
      field = ''
      cellStart = true
      continue
    }
    else if (char === '"' && cellStart) {
      inQuotes = true
    }
    else {
      field += char
    }
    cellStart = false
  }
  fields.push(field)
  return fields
}

/** Titles made distinct, a repeated one taking a `_2`, `_3`, … suffix: they name the table's columns. */
export function uniqueTitles(titles: string[]): string[] {
  const seen = new Set<string>()
  return titles.map((title) => {
    let unique = title
    for (let n = 2; seen.has(unique.toLowerCase()); n++)
      unique = `${title}_${n}`
    seen.add(unique.toLowerCase())
    return unique
  })
}
