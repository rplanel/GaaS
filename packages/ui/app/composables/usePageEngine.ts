import type { AsyncDuckDB } from '@duckdb/duckdb-wasm'
import type { ArrowQueryRequest, Connector, ConnectorQueryRequest } from '@uwdata/mosaic-core'
import type { SummaryTableColumnType, SummaryTableFormat, SummaryTableLayout } from '../types/summaryTable'
import { DuckDBDataProtocol } from '@duckdb/duckdb-wasm'
import { Coordinator, QueryError, wasmConnector } from '@uwdata/mosaic-core'
import { column, contains, isTableRef, literal, loadCSV, lower, Query, sql, walk } from '@uwdata/mosaic-sql'
import { log } from 'evlog/client'
import { isNumbersType, isTextType } from './summaryTable/columnTypes'
import { errorText } from './summaryTable/errorText'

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
 * The column a summary table searches holds the lower-cased text of each
 * row's text columns, joined by a separator taken out of every value first,
 * so no match can span two columns (`searchPredicate`). It is named
 * `SEARCH_COLUMN`, or that name with a `_2`, `_3`, … suffix when a column of
 * the file holds it (`freeName`), and no summary shows it.
 */
const SEARCH_COLUMN = '__gaas_search'

/**
 * The column that numbers a loaded table's rows in file order, from 0, so
 * that rows tied by a sort keep one order from page to page. It is named
 * like the search column (`freeName`), and no summary shows it.
 */
const ROW_COLUMN = '__gaas_row'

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
 * DuckDB, booted on first use. A failed boot is not kept: the next use boots
 * again, so a table that met the failure recovers without being remounted.
 */
function retryingBoot(): () => Promise<AsyncDuckDB> {
  let booting: Promise<AsyncDuckDB> | undefined
  return () => booting ??= bootDuckDB(extensionRepository()).catch((cause) => {
    booting = undefined
    throw cause
  })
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
      const rowColumn = names.some(column => column.toLowerCase() === 'file_row_number') ? undefined : freeName(ROW_COLUMN, names)
      const numbered = rowColumn ? `(SELECT *, file_row_number AS ${sqlIdentifier(rowColumn)} FROM ${parquet})` : parquet
      const read = await asNumbers(numbered, source.numbers)
      const search = source.search ? await searchExpression(read, source.search, rowColumn) : undefined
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
    const rowColumn = freeName(ROW_COLUMN, names)
    const ownRowid = names.find(column => column.toLowerCase() === 'rowid')
    let all = '*'
    if (ownRowid) {
      const aside = freeName(`${ROW_COLUMN}_rowid`, [...names, rowColumn])
      await coordinator.exec(`ALTER TABLE ${name} RENAME COLUMN ${sqlIdentifier(ownRowid)} TO ${sqlIdentifier(aside)}`)
      all = `* RENAME (${sqlIdentifier(aside)} AS ${sqlIdentifier(ownRowid)})`
    }
    const read = await asNumbers(`(SELECT ${all}, rowid AS ${sqlIdentifier(rowColumn)} FROM ${name})`, source.numbers)
    const search = source.search ? await searchExpression(read, source.search, rowColumn) : undefined
    await coordinator.exec(`CREATE OR REPLACE TABLE ${name} AS ${selectAll(read, search)}`)
    return { searchColumn: search?.column, rowColumn, mismatches }
  }

  /**
   * The search column of `from`, a table or a table function: its name and
   * its SQL over the searched columns of `from`, or nothing when it has none.
   * Its row column `rowColumn` is never searched.
   */
  async function searchExpression(from: string, { include = [], exclude = [] }: SearchedColumns, rowColumn?: string): Promise<SearchColumn | undefined> {
    const columns = await describeColumns(from)
    const texts = columns
      .filter(column => column.name !== rowColumn)
      .filter(column => include.includes(column.name) || (isTextType(column.type) && !exclude.includes(column.name)))
      .map(column => isTextType(column.type) ? sqlIdentifier(column.name) : `CAST(${sqlIdentifier(column.name)} AS VARCHAR)`)
    if (texts.length === 0)
      return undefined
    const separator = `chr(${SEARCH_SEPARATOR.charCodeAt(0)})`
    return {
      column: freeName(SEARCH_COLUMN, columns.map(column => column.name)),
      sql: `lower(concat_ws(${separator}, ${texts.map(text => `replace(${text}, ${separator}, '')`).join(', ')}))`,
    }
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

const HASH = 0x23
const QUOTE = 0x22
const NEWLINE = 0x0A
const RETURN = 0x0D

/** A file's rows, and what the lines before its first row say. */
interface FileRows {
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
 *   cell's line break stays inside it.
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
function rowsOf(bytes: Uint8Array, layout: SummaryTableLayout, delim: string): FileRows {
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

  let header: string[] | undefined
  if (layout.headerRow && from < bytes.length) {
    const end = quoted ? recordEnd(bytes, from, delim) : lineEnd(bytes, from)
    const first = fieldsOf(text(bytes.subarray(from, end)))
    const named = layout.headerRow === 'comment-or-first' ? commentNames(headerComment, first.length) : undefined
    if (named) {
      header = named
    }
    else {
      header = first
      from = end
    }
  }

  const body = quoted ? quotedRows(bytes, from, delim) : splitRows(bytes, from, delim)
  return {
    ...body,
    header,
    headerComment,
    columnCount: Math.max(header?.length ?? 0, body.columnCount),
  }
}

/**
 * The names a `#` line kept as `FileRows.headerComment` gives the columns of
 * rows `width` fields wide: with more than one field, it names them however
 * many fields the rows have (the table is as wide as the wider of the two);
 * a lone field names them only when the rows have one field too.
 */
function commentNames(headerComment: string[] | undefined, width: number) {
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
function uniqueTitles(titles: string[]): string[] {
  const seen = new Set<string>()
  return titles.map((title) => {
    let unique = title
    for (let n = 2; seen.has(unique.toLowerCase()); n++)
      unique = `${title}_${n}`
    seen.add(unique.toLowerCase())
    return unique
  })
}

/** `value` read as a DOUBLE, or NULL: a value reads as a number when it reads as one. */
function tryDouble(value: string) {
  return `TRY_CAST(${value} AS DOUBLE)`
}

/** `value` read as `type`, or NULL. */
function tryCast(value: string, type: WholeStorage) {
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
function isWholeNumber(value: string) {
  return `coalesce(${hugeintAsDouble(value)} = ${tryDouble(value)}, false)`
}

/**
 * What a column of whole numbers is stored as (#317): `BIGINT`, 8 bytes a
 * value; `HUGEINT`, 16, when one of its values does not fit `BIGINT`; and
 * `DOUBLE`, rounded, when one does not fit `HUGEINT` either.
 */
type WholeStorage = 'BIGINT' | 'HUGEINT' | 'DOUBLE'

/**
 * SQL that aggregates the text values `value` of a column of whole numbers
 * into what it is stored as (`WholeStorage`). Only a value that reads as
 * a whole number widens it: a word, an infinity or NaN, which reads as no
 * whole number, reads as empty whatever the column is stored as.
 */
function wholeStorageOf(value: string) {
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
function castTo(cell: string, type: SummaryTableColumnType, storage: WholeStorage = 'BIGINT') {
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
function sqlType(type: SummaryTableColumnType) {
  return type === 'integer' ? 'BIGINT' : type === 'decimal' ? 'DOUBLE' : 'VARCHAR'
}

/** A search column to add to a table: its name, and the SQL that computes it. */
interface SearchColumn {
  column: string
  sql: string
}

/**
 * The name of a column added to a table whose columns are `names` (the
 * search column, the row column): `base`, or it with a `_2`, `_3`, … suffix,
 * the first that names none of them. Names are compared ignoring case, as
 * DuckDB compares them: a name it took for a column's would have it rename
 * the added column.
 */
function freeName(base: string, names: string[]) {
  const taken = new Set(names.map(name => name.toLowerCase()))
  let name = base
  for (let n = 2; taken.has(name); n++)
    name = `${base}_${n}`
  return name
}

/** Every column of `from`, then the search column `search`, if given. */
function selectAll(from: string, search?: SearchColumn) {
  return `SELECT *${search ? `, ${search.sql} AS ${sqlIdentifier(search.column)}` : ''} FROM ${from}`
}

function sqlString(value: string) {
  return `'${value.replaceAll('\'', '\'\'')}'`
}

function sqlIdentifier(value: string) {
  return `"${value.replaceAll('"', '""')}"`
}

/**
 * Whether `cause` is the failure of a query Mosaic sent to a table it
 * pre-aggregated. Mosaic logs it and sends the client's own query in its
 * place, so it is no failure of the client's.
 */
export function isRetriedByMosaic(coordinator: Coordinator, cause: Error) {
  return cause instanceof QueryError && cause.sql.includes(`FROM "${coordinator.preaggregator.schema}".`)
}

/**
 * A Mosaic connector over a DuckDB that may still be booting: queries wait for
 * it. Mosaic's `wasmConnector` is handed the instance, so it never boots one of
 * its own (which it would fetch from jsDelivr).
 */
function bootingConnector(db: () => Promise<AsyncDuckDB>): Connector {
  const connectors = new WeakMap<AsyncDuckDB, ReturnType<typeof wasmConnector>>()
  return {
    query: (async (request: ConnectorQueryRequest) => {
      const duckdb = await db()
      let connector = connectors.get(duckdb)
      if (!connector) {
        connector = wasmConnector({ duckdb })
        connectors.set(duckdb, connector)
      }
      return connector.query(request as ArrowQueryRequest)
    }) as Connector['query'],
  }
}

/**
 * Where DuckDB installs extensions from: the layer's `public/duckdb-extensions`,
 * served by the app. This build has no Parquet reader built in and would
 * otherwise fetch it from extensions.duckdb.org on the first Parquet query.
 */
function extensionRepository() {
  const { app } = useRuntimeConfig()
  return new URL(`${app.baseURL}duckdb-extensions`, window.location.origin).href
}

/**
 * Boot DuckDB-WASM from the package's own files, which the app serves from its
 * own origin; nothing is fetched from a CDN. The base bundle needs no
 * cross-origin isolation, which the threads bundle would.
 */
async function bootDuckDB(extensions: string): Promise<AsyncDuckDB> {
  const [duckdb, { default: wasmUrl }, { default: workerUrl }] = await Promise.all([
    import('@duckdb/duckdb-wasm'),
    import('@duckdb/duckdb-wasm/dist/duckdb-base.wasm?url'),
    import('@duckdb/duckdb-wasm/dist/duckdb-browser-base.worker.js?url'),
  ])
  const db = new duckdb.AsyncDuckDB(new duckdb.VoidLogger(), new Worker(workerUrl))
  try {
    await db.instantiate(wasmUrl)
    // This build forces whole-file HTTP reads by default, which would download
    // a Parquet source rather than read it by range requests.
    await db.open({ filesystem: { forceFullHTTPReads: false } })
    await setExtensionRepository(db, extensions)
  }
  catch (cause) {
    // The next use boots again: this worker, and the heap it may hold, goes.
    await db.terminate().catch(() => {})
    throw cause
  }
  return db
}

/**
 * Point DuckDB's extension installs at `repository`, a URL or a local
 * directory laid out as `<version>/<platform>/<name>.duckdb_extension.wasm`.
 */
export async function setExtensionRepository(db: AsyncDuckDB, repository: string) {
  const connection = await db.connect()
  try {
    await connection.query(`SET GLOBAL custom_extension_repository = '${repository.replaceAll('\'', '\'\'')}'`)
  }
  finally {
    await connection.close()
  }
}
