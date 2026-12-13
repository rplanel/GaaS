/**
 * DuckDB-WASM's Node build, for component tests of the summary table (#281).
 *
 * The test process cannot load `@duckdb/duckdb-wasm/dist/duckdb-node.cjs`
 * itself: Vitest's `threads` pool runs each file in a worker thread, and that
 * build's Worker polyfill, seeing a non-main thread at import, starts acting
 * as the worker and crashes on missing `workerData`. So the test process uses
 * the package's browser build (aliased in `vitest.config.ts`), whose
 * `AsyncDuckDB` only talks to a worker, and that worker is a real
 * `worker_threads` Worker running the Node build's own worker script.
 *
 * The Node runtime has no HTTP file protocol, so a file the summary table
 * registers by URL is answered from a local fixture instead: the one message
 * that registers it is rewritten to a local path. Every SQL statement still
 * runs, unchanged, in DuckDB.
 */
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Worker as NodeWorker } from 'node:worker_threads'
import { AsyncDuckDB, DuckDBDataProtocol, VoidLogger } from '@duckdb/duckdb-wasm'
import { setExtensionRepository } from '../app/composables/summaryTable/duckdb'

const require = createRequire(import.meta.url)
const nodeBuild = require.resolve('@duckdb/duckdb-wasm/dist/duckdb-node.cjs')
const dist = dirname(nodeBuild)
const extensions = join(dirname(fileURLToPath(import.meta.url)), '../public/duckdb-extensions')

interface WorkerRequest {
  messageId: number
  type: string
  data: unknown
}

/** The Web Worker surface `AsyncDuckDB` uses, over a `worker_threads` Worker. */
class NodeWorkerAdapter extends EventTarget {
  readonly #worker: NodeWorker
  readonly #files: Record<string, string>

  constructor(files: Record<string, string>) {
    super()
    this.#files = files
    // The Node build, started as a worker thread, loads the worker script
    // named by `workerData.mod`.
    this.#worker = new NodeWorker(nodeBuild, {
      workerData: { mod: join(dist, 'duckdb-node-base.worker.cjs') },
    })
    this.#worker.on('message', (data: unknown) => {
      this.dispatchEvent(new MessageEvent('message', { data }))
    })
    this.#worker.on('error', (error: Error) => {
      this.dispatchEvent(Object.assign(new Event('error'), { error, message: error.message }))
    })
  }

  postMessage(message: WorkerRequest, transfer: Transferable[] = []) {
    this.#worker.postMessage(this.#localFile(message), transfer as never)
  }

  terminate() {
    void this.#worker.terminate()
  }

  #localFile(message: WorkerRequest): WorkerRequest {
    if (message.type !== 'REGISTER_FILE_URL')
      return message
    const [name, url, , directIO] = message.data as [string, string, DuckDBDataProtocol, boolean]
    const path = this.#files[url]
    if (!path)
      throw new Error(`No fixture for ${url}`)
    return { ...message, data: [name, path, DuckDBDataProtocol.NODE_FS, directIO] }
  }
}

/**
 * Start a DuckDB on the Node build. `files` maps each URL the code under test
 * may register to the local file that answers it.
 */
export async function createNodeDuckDB(files: Record<string, string> = {}): Promise<AsyncDuckDB> {
  const worker = new NodeWorkerAdapter(files) as unknown as Worker
  const db = new AsyncDuckDB(new VoidLogger(), worker)
  await db.instantiate(join(dist, 'duckdb-base.wasm'))
  // Extensions come from the copies the layer serves, as in the app, so the
  // tests reach no network, and a DuckDB upgrade that asks for a version the
  // layer does not hold fails them.
  await setExtensionRepository(db, extensions)
  return db
}
