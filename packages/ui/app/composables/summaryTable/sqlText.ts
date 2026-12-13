/** Names and strings written into the SQL a summary table's load sends. */

/**
 * The name of a column added to a table whose columns are `names` (the
 * search column, the row column): `base`, or it with a `_2`, `_3`, … suffix,
 * the first that names none of them. Names are compared ignoring case, as
 * DuckDB compares them: a name it took for a column's would have it rename
 * the added column.
 */
export function freeName(base: string, names: string[]) {
  const taken = new Set(names.map(name => name.toLowerCase()))
  let name = base
  for (let n = 2; taken.has(name); n++)
    name = `${base}_${n}`
  return name
}

export function sqlString(value: string) {
  return `'${value.replaceAll('\'', '\'\'')}'`
}

export function sqlIdentifier(value: string) {
  return `"${value.replaceAll('"', '""')}"`
}
