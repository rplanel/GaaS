import type { AsyncDuckDB } from '@duckdb/duckdb-wasm'
import type { ArrowQueryRequest, Connector, ConnectorQueryRequest } from '@uwdata/mosaic-core'
import { wasmConnector } from '@uwdata/mosaic-core'

/**
 * The DuckDB-WASM the page engine runs on: booted from the app's own origin
 * on first use, and handed to Mosaic while it may still be booting.
 */

/**
 * DuckDB, booted on first use. A failed boot is not kept: the next use boots
 * again, so a table that met the failure recovers without being remounted.
 */
export function retryingBoot(): () => Promise<AsyncDuckDB> {
  let booting: Promise<AsyncDuckDB> | undefined
  return () => booting ??= bootDuckDB(extensionRepository()).catch((cause) => {
    booting = undefined
    throw cause
  })
}

/**
 * A Mosaic connector over a DuckDB that may still be booting: queries wait for
 * it. Mosaic's `wasmConnector` is handed the instance, so it never boots one of
 * its own (which it would fetch from jsDelivr).
 */
export function bootingConnector(db: () => Promise<AsyncDuckDB>): Connector {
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
