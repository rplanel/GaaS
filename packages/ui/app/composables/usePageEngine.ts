import type { AsyncDuckDB } from '@duckdb/duckdb-wasm'
import type { ArrowQueryRequest, Connector, ConnectorQueryRequest } from '@uwdata/mosaic-core'
import type { SummaryTableFormat } from '../types/summaryTable'
import { DuckDBDataProtocol } from '@duckdb/duckdb-wasm'
import { Coordinator, wasmConnector } from '@uwdata/mosaic-core'
import { loadCSV, loadParquet } from '@uwdata/mosaic-sql'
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
}

export interface PageEngine {
  coordinator: Coordinator
  /**
   * Load a file into the table `name`, replacing any table of that name.
   * Parquet is attached in place and read over HTTP range requests; CSV and
   * TSV are downloaded whole, then loaded.
   */
  load: (name: string, source: EngineSource) => Promise<void>
  /** Drop the table `name` and the file behind it, if loaded. */
  drop: (name: string) => Promise<void>
  /** A table name no other table of the page has had. */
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
  let names = 0

  function inTurn<T>(name: string, operation: () => Promise<T>): Promise<T> {
    const result = (queue.get(name) ?? Promise.resolve()).catch(() => {}).then(operation)
    queue.set(name, result)
    return result
  }

  async function dropNow(name: string) {
    const table = loaded.get(name)
    if (!table)
      return
    loaded.delete(name)
    await coordinator.exec(`DROP ${table.kind} IF EXISTS ${name}`)
    // Mosaic pre-aggregates into tables of its own schema, which it never
    // drops. They are rebuilt on the next brush.
    await coordinator.preaggregator.dropSchema()
    await (await db()).dropFile(table.file)
    // Mosaic caches results by SQL text, which a table loaded again under
    // the same name would answer from.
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
    await duckdb.registerFileBuffer(file, new Uint8Array(await response.arrayBuffer()))
    loaded.set(name, { kind: 'TABLE', file })
    await coordinator.exec(loadCSV(name, file, { delim: source.format === 'tsv' ? '\t' : ',' }))
  }

  return {
    coordinator,
    load: (name, source) => inTurn(name, () => loadNow(name, source)),
    drop: name => inTurn(name, () => dropNow(name)),
    newTableName: () => `summary_table_${++names}`,
  }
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
