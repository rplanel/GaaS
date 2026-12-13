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

/**
 * Whether a column of this DuckDB type holds 64- or 128-bit integers, which
 * can pass 2⁵³: BIGINT, UBIGINT, HUGEINT and UHUGEINT. Mosaic hands a query's
 * results over through flechette, which reads such an integer as a JavaScript
 * number and throws past 2⁵³ (#294, #299), so they are read as text or as
 * DOUBLE, whatever the column holds.
 */
export function isBigIntegerType(type: string) {
  return /^U?(?:BIG|HUGE)INT$/i.test(type)
}

/** Whether a column of this DuckDB type holds text: its empty string is empty too. */
export function isTextType(type: string) {
  return /^VARCHAR$/i.test(type)
}

/**
 * Whether a cell of a column of this DuckDB type reaches the page as the
 * value it is: text, true/false, a 64-bit floating-point number, or an
 * integer of 32 bits or fewer. A cell of any other type is read as DuckDB
 * writes it, since what Arrow hands over is drawn as another value, or as
 * none:
 *
 * - a date, time or duration as an instant or a count, which the browser
 *   shows in the reader's time zone or as a bare number (#296);
 * - a 64- or 128-bit integer, or a decimal, as a JavaScript number, rounded
 *   past 2⁵³ (#294) and without its trailing zeros;
 * - a list, a struct, a map or a blob as an object, drawn `a,b`,
 *   `[object Object]` or `97,98`, where its column summary says `[a, b]`;
 * - a 32-bit floating-point number widened to 64 bits, 1.1 drawn
 *   `1.100000023841858` (`isSingleFloatType`).
 */
export function isReadAsItIs(type: string) {
  return /^(?:VARCHAR|BOOLEAN|DOUBLE|U?(?:TINYINT|SMALLINT|INTEGER))$/i.test(type)
}

/**
 * Whether a column of this DuckDB type holds 32-bit floating-point numbers.
 * The 64-bit number that DuckDB's text of one reads as is the number DuckDB
 * writes, so its cells stay numbers, as a DOUBLE column's are.
 */
export function isSingleFloatType(type: string) {
  return /^(?:FLOAT|REAL)$/i.test(type)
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
