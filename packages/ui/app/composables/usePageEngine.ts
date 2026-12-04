import type { AsyncDuckDB } from '@duckdb/duckdb-wasm'
import type { ArrowQueryRequest, Connector, ConnectorQueryRequest } from '@uwdata/mosaic-core'
import type { SummaryTableColumnType, SummaryTableFormat, SummaryTableLayout } from '../types/summaryTable'
import { DuckDBDataProtocol } from '@duckdb/duckdb-wasm'
import { Coordinator, QueryError, wasmConnector } from '@uwdata/mosaic-core'
import { isTableRef, loadCSV, loadParquet, walk } from '@uwdata/mosaic-sql'
import { log } from 'evlog/client'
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
}

export interface PageEngine {
  coordinator: Coordinator
  /**
   * Load a file into the table `name`, replacing any table of that name.
   * Parquet is attached in place and read over HTTP range requests; CSV and
   * TSV are downloaded whole, then loaded.
   */
  load: (name: string, source: EngineSource) => Promise<void>
  /**
   * Drop the table `name`, the file behind it and the tables Mosaic
   * pre-aggregated over it, if loaded.
   */
  drop: (name: string) => Promise<void>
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
  /** What each loaded name is in DuckDB, and the file registered for it. */
  const loaded = new Map<string, { kind: 'TABLE' | 'VIEW', file: string }>()
  /** The last load or drop of each name: operations on one name run in turn. */
  const queue = new Map<string, Promise<unknown>>()
  /** The tables Mosaic pre-aggregated over each loaded name, which it never drops itself. */
  const preaggregated = new Map<string, Set<string>>()
  let names = 0

  // Every summary table on the page pre-aggregates into Mosaic's one schema.
  // Each table built is noted against the loaded tables it reads, so that
  // dropping one table leaves every other table's brush its own.
  const { preaggregator } = coordinator
  const request = preaggregator.request.bind(preaggregator)
  preaggregator.request = (client, selection, clause) => {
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

  async function dropNow(name: string) {
    const table = loaded.get(name)
    if (!table)
      return
    loaded.delete(name)
    await coordinator.exec(`DROP ${table.kind} IF EXISTS ${name}`)
    const tables = preaggregated.get(name) ?? []
    preaggregated.delete(name)
    for (const preaggregate of tables)
      await coordinator.exec(`DROP TABLE IF EXISTS ${preaggregate}`)
    await (await db()).dropFile(table.file)
    // Mosaic caches results by SQL text: what it cached for this table can
    // no longer be asked for, and takes the page's memory.
    coordinator.manager.cache().clear()
  }

  async function loadNow(name: string, source: EngineSource) {
    if (!TABLE_NAME.test(name))
      throw new Error(`Not a table name: ${name}`)
    await dropNow(name)
    const duckdb = await db()
    const file = `${name}.${source.format}`
    if (source.format === 'parquet') {
      await duckdb.registerFileURL(file, source.url, DuckDBDataProtocol.HTTP, false)
      loaded.set(name, { kind: 'VIEW', file })
      await coordinator.exec(loadParquet(name, file, { view: true }))
      return
    }
    const response = await fetch(source.url)
    if (!response.ok)
      throw new Error(`Download failed: ${response.status} ${response.statusText}`)
    const bytes = new Uint8Array(await response.arrayBuffer())
    const delim = source.format === 'tsv' ? '\t' : ','
    // Read before registering: the buffer is transferred to DuckDB's worker.
    const rows = source.layout ? rowsOf(bytes, !!source.layout.headerRow) : undefined
    await duckdb.registerFileBuffer(file, rows?.bytes ?? bytes)
    loaded.set(name, { kind: 'TABLE', file })
    if (source.layout && rows)
      await loadLaidOut(name, file, delim, rows, source.layout)
    else
      await coordinator.exec(loadCSV(name, file, { delim }))
  }

  /**
   * Load a CSV or TSV file with no header row DuckDB can detect: every cell
   * is read as text, then each column is cast to its type and titled as
   * `layout` says (see `SummaryTableLayout`).
   */
  async function loadLaidOut(name: string, file: string, delim: string, lines: FileRows, layout: SummaryTableLayout) {
    const headerTitles = lines.header?.split(delim).map(title => title.trim())
    const commentTitles = lines.lastComment?.split(delim).map(title => title.trim())
    const titleOf = (i: number, columnCount: number) =>
      layout.titles?.[i] || headerTitles?.[i] || (commentTitles?.length === columnCount ? commentTitles[i] : undefined) || `c${i + 1}`
    if (!lines.hasData) {
      const columnCount = layout.titles?.length || headerTitles?.length || 1
      const titles = uniqueTitles(Array.from({ length: columnCount }, (_, i) => titleOf(i, -1)))
      const columns = titles.map((title, i) => `${sqlIdentifier(title)} ${sqlType(layout.types?.[i] ?? 'text')}`)
      await coordinator.exec(`CREATE TABLE ${name} (${columns.join(', ')})`)
      return
    }
    const staged = `${name}_text`
    await coordinator.exec(`CREATE OR REPLACE TEMP TABLE ${staged} AS SELECT * FROM read_csv(${sqlString(file)}, delim = ${sqlString(delim)}, header = false, all_varchar = true)`)
    try {
      const described = await coordinator.query(`DESCRIBE ${staged}`)
      const fileColumns = described.toArray().map(column => String(column.column_name))
      const titles = uniqueTitles(fileColumns.map((_, i) => titleOf(i, fileColumns.length)))
      const select = fileColumns.map((column, i) =>
        `${castTo(sqlIdentifier(column), layout.types?.[i] ?? 'text')} AS ${sqlIdentifier(titles[i]!)}`,
      )
      // Cast from a table, not from `read_csv`: DuckDB 2.0 pushes a cast on
      // the reader's output down into the reader, `TRY_CAST` included, and
      // fails on the first cell that does not read as the type.
      await coordinator.exec(`CREATE TABLE ${name} AS SELECT ${select.join(', ')} FROM ${staged}`)
    }
    finally {
      await coordinator.exec(`DROP TABLE IF EXISTS ${staged}`)
    }
  }

  return {
    coordinator,
    load: (name, source) => inTurn(name, () => loadNow(name, source)),
    drop: name => inTurn(name, () => dropNow(name)),
    newTableName: () => `summary_table_${++names}`,
  }
}

/** A file's rows, and what the lines before its first row say. */
interface FileRows {
  /** The file without its comment lines, blank lines and header row. */
  bytes: Uint8Array
  /** The header row, when the file has one. */
  header?: string
  /** The text of the last comment line before the first row, without its `#`. */
  lastComment?: string
  /** Whether the file has a row. */
  hasData: boolean
}

/**
 * Take a file's comment lines, blank lines and header row out of it. A line
 * starting with `#`, or a blank line, is a comment wherever it is, as Galaxy
 * counts one (`Tabular.set_meta`); a `#` further on in a line is text. With
 * `headerRow`, the first other line is the header row.
 *
 * DuckDB's own `comment` option cuts a line at any `#`, and its sniffer
 * fails on a file whose `#` lines have fewer fields than its rows.
 */
function rowsOf(bytes: Uint8Array, headerRow: boolean): FileRows {
  const decoder = new TextDecoder()
  const kept: Uint8Array[] = []
  const rows: Omit<FileRows, 'bytes'> = { hasData: false }
  let length = 0
  for (let from = 0; from < bytes.length;) {
    const newline = bytes.indexOf(0x0A, from)
    const end = newline === -1 ? bytes.length : newline + 1
    const line = bytes.subarray(from, end)
    from = end
    if (line[0] === 0x23) {
      if (!rows.hasData)
        rows.lastComment = decoder.decode(line.subarray(1)).replace(/\r?\n$/, '')
    }
    else if (line[0] === 0x0A || (line[0] === 0x0D && line[1] === 0x0A)) {
      // A blank line.
    }
    else if (headerRow && rows.header === undefined) {
      rows.header = decoder.decode(line).replace(/\r?\n$/, '')
    }
    else {
      rows.hasData = true
      kept.push(line)
      length += line.length
    }
  }
  if (length === bytes.length)
    return { ...rows, bytes }
  const out = new Uint8Array(length)
  let at = 0
  for (const line of kept) {
    out.set(line, at)
    at += line.length
  }
  return { ...rows, bytes: out }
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

/** A text cell read as `type`: one that does not read as it is empty (NULL). */
function castTo(cell: string, type: SummaryTableColumnType) {
  if (type === 'integer')
    return `TRY_CAST(${cell} AS BIGINT)`
  if (type === 'decimal')
    return `TRY_CAST(${cell} AS DOUBLE)`
  return cell
}

/** The SQL type a column of `type` is stored as. */
function sqlType(type: SummaryTableColumnType) {
  return type === 'integer' ? 'BIGINT' : type === 'decimal' ? 'DOUBLE' : 'VARCHAR'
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
