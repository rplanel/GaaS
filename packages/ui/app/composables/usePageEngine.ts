import type { AsyncDuckDB } from '@duckdb/duckdb-wasm'
import type { SummaryTableColumnType, SummaryTableFormat, SummaryTableLayout } from '../types/summaryTable'
import type { FileRows } from './summaryTable/fileRows'
import type { WholeStorage } from './summaryTable/numberCasts'
import type { SearchColumn, SearchedColumns } from './summaryTable/searchColumn'
import { DuckDBDataProtocol } from '@duckdb/duckdb-wasm'
import { Coordinator } from '@uwdata/mosaic-core'
import { isTableRef, loadCSV, walk } from '@uwdata/mosaic-sql'
import { log } from 'evlog/client'
import { isNumbersType } from './summaryTable/columnTypes'
import { bootingConnector, retryingBoot } from './summaryTable/duckdb'
import { errorText } from './summaryTable/errorText'
import { commentNames, rowsOf, uniqueTitles } from './summaryTable/fileRows'
import { castTo, isWholeNumber, sqlType, tryCast, tryDouble, wholeStorageOf } from './summaryTable/numberCasts'
import { searchColumnOf } from './summaryTable/searchColumn'
import { freeName, sqlIdentifier, sqlString } from './summaryTable/sqlText'

/**
 * The page engine of summary tables (ADR 0011): one DuckDB-WASM and one Mosaic
 * Coordinator for the whole page, shared by every summary table and sibling
 * plot on it. It is created on first use, in the browser only.
 */

/** A file to load into a named table, at a URL the browser can read. */
export interface EngineSource {
  url: string
  format: SummaryTableFormat
  /** How a CSV or TSV file is laid out, when its header row does not say it. */
  layout?: SummaryTableLayout
  /**
   * The columns of the table's search column (`SEARCH_COLUMN`), when it
   * gets one: every text column, unless `exclude` names it, and every column
   * `include` names, in DuckDB's text form. `{}` searches the text columns;
   * with none, or none to search, the table gets no search column.
   */
  search?: SearchedColumns
  /**
   * Columns of text or of true/false to read as numbers: whole numbers when
   * every value that reads as a number is one, else decimal numbers. A value
   * that reads as no number is empty (NULL). A column of any other type, or
   * that the table does not have, is left as it is.
   */
  numbers?: string[]
}

/**
 * The column that numbers a loaded table's rows in file order, from 0, so
 * that rows tied by a sort keep one order from page to page, and a search
 * filters by its hits' numbers. No summary shows it.
 */
const ROW_COLUMN = '__gaas_row'

/**
 * The name of the row column of the table `table`, whose columns are
 * `names`: `ROW_COLUMN` then the table's name, made free like the search
 * column's (`freeName`). No two tables share it, so a search of one, which
 * filters by row number, fails any other table filtered by the same
 * selection, as a filter on a column it lacks does, rather than leave it the
 * rows numbered as the hits are.
 */
function rowColumnOf(table: string, names: string[]) {
  return freeName(`${ROW_COLUMN}_${table}`, names)
}

/** The columns `PageEngine.load` added to a table, besides the file's own. */
export interface LoadedTable {
  /** Its search column, when `EngineSource.search` gave it one. */
  searchColumn?: string
  /**
   * Its row column, which numbers its rows in file order. A Parquet file
   * holding a column named `file_row_number` gets none: that column hides the
   * row number DuckDB reads Parquet rows by.
   */
  rowColumn?: string
  /**
   * The parts of the source's layout that do not fit its file, and that the
   * load therefore left out (#295). None for a source with no layout.
   */
  mismatches: LayoutMismatch[]
}

/**
 * Titles or types of a layout that are not one per column of the file it
 * lays out: the layout is wrong about the file, so the load leaves them out
 * (`SummaryTableLayout`).
 */
export interface LayoutMismatch {
  field: 'titles' | 'types'
  /** How many the layout gave. */
  given: number
  /** How many columns the file has. */
  read: number
}

export interface PageEngine {
  coordinator: Coordinator
  /**
   * Load a file into the table `name`, replacing any table of that name, and
   * answer the columns it added: the search column, when `source.search` gave
   * it one, and the row column. Parquet is attached in place and read over
   * HTTP range requests; CSV and TSV are downloaded whole, then loaded.
   */
  load: (name: string, source: EngineSource) => Promise<LoadedTable>
  /**
   * Drop the table `name`, the file behind it and the tables Mosaic
   * pre-aggregated over it, if loaded.
   */
  drop: (name: string) => Promise<void>
  /**
   * Create a table from `select`, a query over the loaded table `name`, and
   * answer its name. It goes with `name`: dropped when `name` is dropped or
   * loaded again. Fails when `name` is not loaded.
   */
  derive: (name: string, select: string) => Promise<string>
  /**
   * Drop `table`, a table derived from the loaded table `name` (`derive`),
   * before `name` itself is dropped. Does nothing when `table` is not one of
   * `name`'s, or is gone already.
   */
  dropDerived: (name: string, table: string) => Promise<void>
  /**
   * A table name no other table of the page has had. Load each file under a
   * new one: Mosaic keeps what it pre-aggregated, and the answers it cached,
   * by the SQL that reads them, which names the table.
   */
  newTableName: () => string
}

export interface PageEngineOptions {
  /**
   * An existing DuckDB-WASM instance, used instead of booting one. Tests pass
   * DuckDB-WASM's Node build; the app never passes one.
   */
  duckdb?: AsyncDuckDB
}

let engine: PageEngine | undefined

/** The DuckDB types a column made numbers (`EngineSource.numbers`) is cast from. */
const CASTS_TO_NUMBERS = /^(?:VARCHAR|BOOLEAN)$/i

/** A name DuckDB takes unquoted, so it can go into SQL as it is. */
const TABLE_NAME = /^[a-z_]\w*$/i

/** Get the page's engine, creating it on first use. */
export function usePageEngine(options: PageEngineOptions = {}): PageEngine {
  if (import.meta.server)
    throw new Error('The summary-table engine runs in the browser only')
  if (!engine) {
    const { duckdb } = options
    engine = createEngine(duckdb ? () => Promise.resolve(duckdb) : retryingBoot())
  }
  return engine
}

/**
 * Mosaic's own logging, which defaults to `console`: its errors go to evlog,
 * with the query string of any URL taken off (a failed range read names the
 * signed URL it read), and its debug output is dropped.
 */
function ignore() {}
const mosaicLogger = {
  error: (...args: unknown[]) => log.error({
    action: 'summary_table:mosaic_error',
    tag: 'usePageEngine',
    error: args.map(errorText).join(' '),
  }),
  warn: ignore,
  info: ignore,
  log: ignore,
  debug: ignore,
  group: ignore,
  groupCollapsed: ignore,
  groupEnd: ignore,
}

function createEngine(db: () => Promise<AsyncDuckDB>): PageEngine {
  const coordinator = new Coordinator(bootingConnector(db), { logger: mosaicLogger })
  /**
   * What each loaded name is in DuckDB: a table, which holds its rows, or a
   * view over the file registered for it, read in place.
   */
  const loaded = new Map<string, { kind: 'TABLE' } | { kind: 'VIEW', file: string }>()
  /** The last load or drop of each name: operations on one name run in turn. */
  const queue = new Map<string, Promise<unknown>>()
  /** The tables Mosaic pre-aggregated over each loaded name, which it never drops itself. */
  const preaggregated = new Map<string, Set<string>>()
  /** The tables derived from each loaded name (`derive`). */
  const derived = new Map<string, Set<string>>()
  let names = 0
  let derivedNames = 0

  // Every summary table on the page pre-aggregates into Mosaic's one schema.
  // Each table built is noted against the loaded tables it reads, so that
  // dropping one table leaves every other table's brush its own.
  //
  // A pick (a point clause: a category or the ∅ bar picked in a summary, or
  // a point filter a sibling plot sets) is answered by plain queries instead
  // (#304).
  // Mosaic would build one table per other summary at the moment of the pick,
  // one at a time, holding every other query back. On a table of 45 columns
  // and 2 million rows, the builds took 19.7 s of a 20 s redraw, and the
  // plain queries take 0.9 s (5 s for a pick keeping half the rows). A later
  // pick in the same column, which the tables would answer at once, pays for
  // its queries again. A brush keeps them: it builds on hover, and its many
  // moves read the tables.
  //
  // A selection that is reset ("Clear filters") has no active clause, and
  // Mosaic answers it with null and keeps its tables: the brush's next move,
  // its source unchanged, would read tables filtered by what was just
  // cleared (#313). They are cleared here too.
  const { preaggregator } = coordinator
  const request = preaggregator.request.bind(preaggregator)
  preaggregator.request = (client, selection, clause) => {
    if (!clause || clause.meta?.type === 'point') {
      // As Mosaic does when another clause becomes the active one: tables
      // built for a brush before this pick or reset were filtered by what
      // was set then, and must not answer that brush's next move.
      preaggregator.clear()
      return null
    }
    const info = request(client, selection, clause)
    if (info && 'create' in info) {
      walk(info.create, (node) => {
        if (isTableRef(node) && loaded.has(node.name)) {
          const tables = preaggregated.get(node.name) ?? new Set()
          preaggregated.set(node.name, tables.add(String(info.table)))
        }
      })
    }
    return info
  }

  function inTurn<T>(name: string, operation: () => Promise<T>): Promise<T> {
    const result = (queue.get(name) ?? Promise.resolve()).catch(() => {}).then(operation)
    queue.set(name, result)
    // Forgotten once settled: a page loads each file under a new name.
    const forget = () => {
      if (queue.get(name) === result)
        queue.delete(name)
    }
    result.then(forget, forget)
    return result
  }

  /**
   * Wait until every query sent so far has run. Mosaic holds a query for a
   * frame to consolidate it, but queues an exec at once, so a drop sent
   * without this can run before a query that reads what it drops. A query of
   * our own is answered in turn, after every query sent before it.
   */
  async function waitForQueriesSentSoFar() {
    await coordinator.query('SELECT 1', { cache: false })
  }

  async function dropNow(name: string) {
    const table = loaded.get(name)
    if (!table)
      return
    await waitForQueriesSentSoFar()
    // Still loaded while the queries before the drop run, so that a table
    // Mosaic pre-aggregates over it meanwhile is noted, and dropped below.
    loaded.delete(name)
    await coordinator.exec(`DROP ${table.kind} IF EXISTS ${name}`)
    const tables = preaggregated.get(name) ?? []
    preaggregated.delete(name)
    for (const preaggregate of tables)
      await coordinator.exec(`DROP TABLE IF EXISTS ${preaggregate}`)
    const derivedTables = derived.get(name) ?? []
    derived.delete(name)
    for (const derivedTable of derivedTables)
      await coordinator.exec(`DROP TABLE IF EXISTS ${derivedTable}`)
    if (table.kind === 'VIEW')
      await (await db()).dropFile(table.file)
    // Mosaic caches results by SQL text: what it cached for this table can
    // no longer be asked for, and takes the page's memory.
    coordinator.manager.cache().clear()
  }

  async function loadNow(name: string, source: EngineSource): Promise<LoadedTable> {
    if (!TABLE_NAME.test(name))
      throw new Error(`Not a table name: ${name}`)
    await dropNow(name)
    const duckdb = await db()
    const file = `${name}.${source.format}`
    if (source.format === 'parquet') {
      await duckdb.registerFileURL(file, source.url, DuckDBDataProtocol.HTTP, false)
      loaded.set(name, { kind: 'VIEW', file })
      // A view: the file is read in place, so its numbers, its search column
      // and its row column are computed as it is read rather than stored.
      // `file_row_number` is the row's position in the file, which DuckDB
      // reads off any Parquet file unless the file has a column of that name.
      const parquet = `read_parquet(${sqlString(file)})`
      const names = (await describeColumns(parquet)).map(column => column.name)
      const rowColumn = names.some(column => column.toLowerCase() === 'file_row_number') ? undefined : rowColumnOf(name, names)
      const numbered = rowColumn ? `(SELECT *, file_row_number AS ${sqlIdentifier(rowColumn)} FROM ${parquet})` : parquet
      const read = await asNumbers(numbered, source.numbers)
      const search = source.search ? searchColumnOf(name, await describeColumns(read), source.search, rowColumn) : undefined
      await coordinator.exec(`CREATE VIEW ${name} AS ${selectAll(read, search)}`)
      return { searchColumn: search?.column, rowColumn, mismatches: [] }
    }
    const response = await fetch(source.url)
    if (!response.ok)
      throw new Error(`Download failed: ${response.status} ${response.statusText}`)
    const bytes = new Uint8Array(await response.arrayBuffer())
    const delim = source.format === 'tsv' ? '\t' : ','
    // Read before registering: the buffer is transferred to DuckDB's worker.
    const rows = source.layout ? rowsOf(bytes, source.layout, delim) : undefined
    await duckdb.registerFileBuffer(file, rows?.bytes ?? bytes)
    loaded.set(name, { kind: 'TABLE' })
    let mismatches: LayoutMismatch[] = []
    try {
      if (source.layout && rows)
        mismatches = await loadLaidOut(name, file, delim, rows, source.layout)
      else
        await coordinator.exec(loadCSV(name, file, { delim }))
    }
    finally {
      // The table holds the rows now, or the load failed: either way the
      // file is not read again, and its bytes, up to the ceiling's worth,
      // would stay in DuckDB's memory until the table is dropped.
      await duckdb.dropFile(file)
    }
    // One rewrite of the table adds its row column, reads its numbers and
    // adds its search column. A table's `rowid` follows the order its rows
    // were inserted in, which is the file's: DuckDB keeps it by default. A
    // column of the file named `rowid` hides it, so it is renamed out of the
    // way for the rewrite, which gives it its name back.
    const names = (await describeColumns(name)).map(column => column.name)
    const rowColumn = rowColumnOf(name, names)
    const ownRowid = names.find(column => column.toLowerCase() === 'rowid')
    let all = '*'
    if (ownRowid) {
      const aside = freeName(`${ROW_COLUMN}_rowid`, [...names, rowColumn])
      await coordinator.exec(`ALTER TABLE ${name} RENAME COLUMN ${sqlIdentifier(ownRowid)} TO ${sqlIdentifier(aside)}`)
      all = `* RENAME (${sqlIdentifier(aside)} AS ${sqlIdentifier(ownRowid)})`
    }
    const read = await asNumbers(`(SELECT ${all}, rowid AS ${sqlIdentifier(rowColumn)} FROM ${name})`, source.numbers)
    const search = source.search ? searchColumnOf(name, await describeColumns(read), source.search, rowColumn) : undefined
    await coordinator.exec(`CREATE OR REPLACE TABLE ${name} AS ${selectAll(read, search)}`)
    return { searchColumn: search?.column, rowColumn, mismatches }
  }

  /** The columns of `from`, a table or a table function, with their DuckDB types. */
  async function describeColumns(from: string) {
    // Uncached: Mosaic caches an answer by its SQL text, and a table name
    // can hold another table by the time it is asked again.
    const described = await coordinator.query(`DESCRIBE SELECT * FROM ${from}`, { cache: false })
    return (described.toArray() as { column_name: unknown, column_type: unknown }[])
      .map(column => ({ name: String(column.column_name), type: String(column.column_type) }))
  }

  /**
   * `from`, a table or a table function, with the columns `names` read as
   * numbers (`EngineSource.numbers`): a subquery over it, or `from` itself
   * when no column of `names` is to be cast.
   */
  async function asNumbers(from: string, names: string[] = []): Promise<string> {
    if (names.length === 0)
      return from
    const types = new Map((await describeColumns(from)).map(column => [column.name, column.type]))
    // Only text and true/false: DuckDB refuses to cast a date or a list to a
    // number, and a column of numbers is one already.
    const cast = [...new Set(names)].filter(name => CASTS_TO_NUMBERS.test(types.get(name) ?? ''))
    // A column of numbers already is one; any other (a date, a list) stays
    // categories (#298), which the developer is told.
    for (const name of new Set(names)) {
      const type = types.get(name)
      if (!cast.includes(name) && (type === undefined || !isNumbersType(type)))
        log.warn({ action: 'summary_table:numbers_ignored', tag: 'usePageEngine', column: name, type: type ?? 'no such column' })
    }
    if (cast.length === 0)
      return from
    // Whole numbers when every value that reads as a number is whole
    // (`isWholeNumber`), stored as wide as they need (`WholeStorage`). Only
    // a value that reads as a number widens the column: `0x10`, a HUGEINT
    // but no DOUBLE, reads as empty here, so it widens nothing (!314 R5).
    const asDouble = (name: string) => tryDouble(sqlIdentifier(name))
    const whole = cast.flatMap((name, i) => [
      `coalesce(bool_and(${asDouble(name)} IS NULL OR ${isWholeNumber(sqlIdentifier(name))}), true) AS whole_${i}`,
      `${wholeStorageOf(`CASE WHEN ${asDouble(name)} IS NOT NULL THEN ${sqlIdentifier(name)} END`)} AS storage_${i}`,
    ])
    const answer = await coordinator.query(`SELECT ${whole.join(', ')} FROM ${from}`, { cache: false })
    const found = (answer.toArray() as Record<string, unknown>[])[0] ?? {}
    const replaced = cast.map((name, i) => `${found[`whole_${i}`]
      ? `CASE WHEN ${asDouble(name)} IS NOT NULL THEN ${tryCast(sqlIdentifier(name), found[`storage_${i}`] as WholeStorage)} END`
      : asDouble(name)} AS ${sqlIdentifier(name)}`)
    return `(SELECT * REPLACE (${replaced.join(', ')}) FROM ${from})`
  }

  /**
   * Load a CSV or TSV file laid out as `layout` says (see
   * `SummaryTableLayout`), from its rows as `rowsOf` found them: every cell
   * is read as text into as many columns as the widest row has, then each
   * column is cast to its type and titled. Answers the titles and types of
   * `layout` left out for not fitting the file.
   */
  async function loadLaidOut(name: string, file: string, delim: string, rows: FileRows, layout: SummaryTableLayout): Promise<LayoutMismatch[]> {
    const { header, headerComment } = rows
    // Titles or types that are not one per column are wrong about the file
    // (#295). A file with no row and no header row says nothing to compare.
    const columnsRead = rows.columnCount
    const mismatches = (['titles', 'types'] as const)
      .filter(field => columnsRead > 0 && (layout[field]?.length ?? columnsRead) !== columnsRead)
      // Defined: a layout field it does not give fits any file.
      .map(field => ({ field, given: layout[field]!.length, read: columnsRead }))
    const fits = (field: LayoutMismatch['field']) => !mismatches.some(mismatch => mismatch.field === field)
    const givenTitles = fits('titles') ? layout.titles : undefined
    const givenTypes = fits('types') ? layout.types : undefined
    // A file with no row is as wide as what names its columns: Galaxy's
    // names, its header row, or a `#` line that can be one (R27).
    const columnCount = rows.hasData
      ? rows.columnCount
      : Math.max(rows.columnCount, givenTitles?.length ?? 0, header ? 0 : headerComment?.length ?? 0, 1)
    const commentTitles = header ? undefined : commentNames(headerComment, columnCount)
    const titles = uniqueTitles(Array.from({ length: columnCount }, (_, i) =>
      givenTitles?.[i] || header?.[i] || commentTitles?.[i] || `c${i + 1}`))
    if (!rows.hasData) {
      const columns = titles.map((title, i) => `${sqlIdentifier(title)} ${sqlType(givenTypes?.[i] ?? 'text')}`)
      await coordinator.exec(`CREATE TABLE ${name} (${columns.join(', ')})`)
      return mismatches
    }
    // Nothing is left to DuckDB's sniffer, which guesses quotes in a
    // tab-split file, takes `#` for a comment, and sizes the table on the
    // first rows. A row with fewer fields than `columns` is padded with NULL.
    const cells = titles.map((_, i) => `c${i + 1}`)
    const options = [
      `delim = ${sqlString(delim)}`,
      'header = false',
      'auto_detect = false',
      `columns = {${cells.map(cell => `${sqlString(cell)}: 'VARCHAR'`).join(', ')}}`,
      'null_padding = true',
      'comment = \'\'',
      // The parallel reader refuses `null_padding` over a quoted cell that
      // holds a line break.
      ...layout.reading === 'quoted' ? ['quote = \'"\'', 'escape = \'"\'', 'parallel = false'] : ['quote = \'\'', 'escape = \'\''],
    ]
    const staged = `${name}_text`
    await coordinator.exec(`CREATE OR REPLACE TEMP TABLE ${staged} AS SELECT * FROM read_csv(${sqlString(file)}, ${options.join(', ')})`)
    try {
      const { types, storage } = givenTypes
        ? { types: givenTypes, storage: await wholeStoragesOf(staged, cells, givenTypes) }
        : fits('types') ? { types: undefined, storage: [] } : await typesOfCells(staged, cells)
      const select = cells.map((cell, i) =>
        `${castTo(sqlIdentifier(cell), types?.[i] ?? 'text', storage[i])} AS ${sqlIdentifier(titles[i]!)}`,
      )
      // Cast from a table, not from `read_csv`: DuckDB 2.0 pushes a cast on
      // the reader's output down into the reader, `TRY_CAST` included, and
      // fails on the first cell that does not read as the type.
      await coordinator.exec(`CREATE TABLE ${name} AS SELECT ${select.join(', ')} FROM ${staged}`)
    }
    finally {
      await coordinator.exec(`DROP TABLE IF EXISTS ${staged}`)
    }
    return mismatches
  }

  /**
   * The types of the text columns `cells` of `table`, read from what they
   * hold, for a file whose layout gave no types that fit it (#295). Empty
   * cells (missing or blank) are left out: a column whose other cells all
   * read as whole numbers is `integer`, one whose other cells all read as
   * numbers is `decimal`, and any other column is `text`, one with no other
   * cell included. Answers too what each `integer` column is stored as
   * (`WholeStorage`), indexed as `cells`.
   */
  async function typesOfCells(table: string, cells: string[]): Promise<{ types: SummaryTableColumnType[], storage: WholeStorage[] }> {
    const tests = cells.flatMap((cell, i) => {
      const value = sqlIdentifier(cell)
      const empty = `(${value} IS NULL OR trim(${value}) = '')`
      return [
        `count(*) FILTER (WHERE NOT ${empty}) AS filled_${i}`,
        `coalesce(bool_and(${empty} OR ${tryDouble(value)} IS NOT NULL), true) AS number_${i}`,
        `coalesce(bool_and(${empty} OR ${isWholeNumber(value)}), true) AS whole_${i}`,
        `${wholeStorageOf(value)} AS storage_${i}`,
      ]
    })
    const answer = await coordinator.query(`SELECT ${tests.join(', ')} FROM ${table}`, { cache: false })
    const found = (answer.toArray() as Record<string, unknown>[])[0] ?? {}
    return {
      types: cells.map((_, i) => !Number(found[`filled_${i}`]) || !found[`number_${i}`]
        ? 'text'
        : found[`whole_${i}`] ? 'integer' : 'decimal'),
      storage: cells.map((_, i) => found[`storage_${i}`] as WholeStorage),
    }
  }

  /**
   * What each `integer` column is stored as (`WholeStorage`), for the text
   * columns `cells` of `table` typed `types`, indexed as `cells`. A column
   * of another type gets nothing; with no `integer` column, nothing is
   * queried.
   */
  async function wholeStoragesOf(table: string, cells: string[], types: SummaryTableColumnType[]): Promise<(WholeStorage | undefined)[]> {
    const tests = cells.flatMap((cell, i) => types[i] === 'integer' ? [`${wholeStorageOf(sqlIdentifier(cell))} AS storage_${i}`] : [])
    if (tests.length === 0)
      return []
    const answer = await coordinator.query(`SELECT ${tests.join(', ')} FROM ${table}`, { cache: false })
    const found = (answer.toArray() as Record<string, unknown>[])[0] ?? {}
    return cells.map((_, i) => found[`storage_${i}`] as WholeStorage | undefined)
  }

  return {
    coordinator,
    load: (name, source) => inTurn(name, () => loadNow(name, source)),
    drop: name => inTurn(name, () => dropNow(name)),
    derive: (name, select) => inTurn(name, async () => {
      if (!loaded.has(name))
        throw new Error(`Not a loaded table: ${name}`)
      // Not named `summary_table_…`: only a loaded table is.
      const table = `derived_table_${++derivedNames}`
      derived.set(name, (derived.get(name) ?? new Set()).add(table))
      await coordinator.exec(`CREATE TABLE ${table} AS ${select}`)
      return table
    }),
    dropDerived: (name, table) => inTurn(name, async () => {
      if (!derived.get(name)?.delete(table))
        return
      await waitForQueriesSentSoFar()
      await coordinator.exec(`DROP TABLE IF EXISTS ${table}`)
    }),
    newTableName: () => `summary_table_${++names}`,
  }
}

/** Every column of `from`, then the search column `search`, if given. */
function selectAll(from: string, search?: SearchColumn) {
  return `SELECT *${search ? `, ${search.sql} AS ${sqlIdentifier(search.column)}` : ''} FROM ${from}`
}
