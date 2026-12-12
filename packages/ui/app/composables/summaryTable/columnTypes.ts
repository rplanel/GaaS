import type { ExprNode } from '@uwdata/mosaic-sql'
import { isNaN, isNull, or, sql } from '@uwdata/mosaic-sql'

/**
 * What a summary table reads off a column's DuckDB type, as `DESCRIBE` names
 * it. Imported by the page engine and by the summaries alike, so it imports
 * neither.
 */

/** DuckDB's numeric types. */
const NUMERIC_TYPE = /^(?:U?(?:TINY|SMALL|BIG|HUGE)?INT(?:EGER)?|FLOAT|DOUBLE|REAL|DECIMAL\b.*)$/i
/** The floating-point types, whose columns can hold NaN and infinities. */
const FLOATING_TYPE = /^(?:FLOAT|DOUBLE|REAL)$/i

/** Whether a column of this DuckDB type is summarised as numbers. */
export function isNumbersType(type: string) {
  return NUMERIC_TYPE.test(type)
}

/** Whether a column of this DuckDB type can hold NaN and infinities. */
export function isFloatingType(type: string) {
  return FLOATING_TYPE.test(type)
}

/** Whether a column of this DuckDB type holds text: its empty string is empty too. */
export function isTextType(type: string) {
  return /^VARCHAR$/i.test(type)
}

/**
 * Whether a column of this DuckDB type holds dates, times or durations (DATE,
 * TIME, TIMESTAMP and their variants, `TIMESTAMP_NS` or `WITH TIME ZONE`, and
 * INTERVAL), whose cells read as DuckDB writes them as text. Arrow would hand
 * them over as instants or counts, which the browser shows in the reader's
 * time zone or as bare numbers.
 */
export function isTemporalType(type: string) {
  return /^(?:DATE|TIME|INTERVAL)/i.test(type)
}

/**
 * Whether `value`, a cell of a column of DuckDB type `type`, is empty: NULL,
 * an empty string in a column of text, or NaN in a column of floating-point
 * numbers.
 */
export function isEmptyCell(value: ExprNode, type: string): ExprNode {
  if (isTextType(type))
    return or(isNull(value), sql`${value} = ''`)
  if (isFloatingType(type))
    return or(isNull(value), isNaN(value))
  return isNull(value)
}
