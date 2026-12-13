import type { SummaryTableColumnType } from '../../types/summaryTable'

/**
 * The SQL by which a summary table reads a text cell as a number when its
 * table is loaded, and what a column of whole numbers is stored as (#317).
 */

/** `value` read as a DOUBLE, or NULL: a value reads as a number when it reads as one. */
export function tryDouble(value: string) {
  return `TRY_CAST(${value} AS DOUBLE)`
}

/** `value` read as `type`, or NULL. */
export function tryCast(value: string, type: WholeStorage) {
  return `TRY_CAST(${value} AS ${type})`
}

/**
 * `value` read as a HUGEINT, then that HUGEINT read as a DOUBLE through its
 * digits, or NULL. Through its digits, since DuckDB's cast of a HUGEINT to a
 * DOUBLE can land on another DOUBLE than its digits read as: the HUGEINT
 * −4611686018427389440 casts to −4611686018427389000, its digits read as
 * −4611686018427390000 (!314 R1).
 */
function hugeintAsDouble(value: string) {
  return `TRY_CAST(TRY_CAST(${tryCast(value, 'HUGEINT')} AS VARCHAR) AS DOUBLE)`
}

/**
 * Whether `value` reads as a whole number: as the same number as a HUGEINT
 * and as a DOUBLE (`hugeintAsDouble`). DuckDB rounds `3.5` to the HUGEINT 4,
 * reads `1e20` as the HUGEINT 10²⁰, 2¹²⁸ as no HUGEINT, and `0x10` as the
 * HUGEINT 16 but as no DOUBLE, so as no number.
 */
export function isWholeNumber(value: string) {
  return `coalesce(${hugeintAsDouble(value)} = ${tryDouble(value)}, false)`
}

/**
 * What a column of whole numbers is stored as (#317): `BIGINT`, 8 bytes a
 * value; `HUGEINT`, 16, when one of its values does not fit `BIGINT`; and
 * `DOUBLE`, rounded, when one does not fit `HUGEINT` either.
 */
export type WholeStorage = 'BIGINT' | 'HUGEINT' | 'DOUBLE'

/**
 * SQL that aggregates the text values `value` of a column of whole numbers
 * into what it is stored as (`WholeStorage`). Only a value that reads as
 * a whole number widens it: a word, an infinity or NaN, which reads as no
 * whole number, reads as empty whatever the column is stored as.
 */
export function wholeStorageOf(value: string) {
  const pastBigint = `${tryCast(value, 'BIGINT')} IS NULL AND ${tryCast(value, 'HUGEINT')} IS NOT NULL`
  const pastHugeint = `${tryCast(value, 'HUGEINT')} IS NULL AND isfinite(${tryDouble(value)})`
  return `CASE WHEN bool_or(coalesce(${pastHugeint}, false)) THEN 'DOUBLE' WHEN bool_or(coalesce(${pastBigint}, false)) THEN 'HUGEINT' ELSE 'BIGINT' END`
}

/**
 * A text cell read as `type`, and an `integer` one as stored as `storage`
 * (`wholeStorageOf`): a cell that does not read as it is empty (NULL), as
 * is an infinity or NaN in an `integer` column stored as `DOUBLE`. A cell
 * that fits `HUGEINT` reads as that HUGEINT whatever the column is stored
 * as, so `3.5` reads as 4 and `0x10` as 16 in a `DOUBLE` one too (!314 R4).
 */
export function castTo(cell: string, type: SummaryTableColumnType, storage: WholeStorage = 'BIGINT') {
  if (type === 'integer') {
    return storage === 'DOUBLE'
      ? `coalesce(${hugeintAsDouble(cell)}, CASE WHEN isfinite(${tryDouble(cell)}) THEN ${tryDouble(cell)} END)`
      : tryCast(cell, storage)
  }
  if (type === 'decimal')
    return tryDouble(cell)
  return cell
}

/** The SQL type a column of `type` is stored as. */
export function sqlType(type: SummaryTableColumnType) {
  return type === 'integer' ? 'BIGINT' : type === 'decimal' ? 'DOUBLE' : 'VARCHAR'
}
