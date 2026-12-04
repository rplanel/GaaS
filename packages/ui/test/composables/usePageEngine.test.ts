import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * How the page engine boots DuckDB in the browser. The Worker is a stub and
 * `AsyncDuckDB`'s calls into it are replaced, so these tests see what the boot
 * asks of DuckDB, not DuckDB itself (the summary-table tests run a real one).
 */

class StubWorker extends EventTarget {
  static made: StubWorker[] = []
  terminated = false
  constructor() {
    super()
    StubWorker.made.push(this)
  }

  postMessage() {}
  terminate() {
    this.terminated = true
  }
}

beforeEach(() => {
  StubWorker.made = []
  vi.stubGlobal('Worker', StubWorker)
  // A fresh engine, and a fresh DuckDB module to spy on, for each test.
  vi.resetModules()
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

async function freshEngine() {
  const duckdb = await import('@duckdb/duckdb-wasm')
  const { usePageEngine } = await import('../../app/composables/usePageEngine')
  return { AsyncDuckDB: duckdb.AsyncDuckDB, engine: usePageEngine() }
}

const CSV = { url: 'http://storage.test/a.csv', format: 'csv' } as const

describe('usePageEngine in the browser', () => {
  it('boots DuckDB again after a failed boot, and lets the failed worker go', async () => {
    const { AsyncDuckDB, engine } = await freshEngine()
    vi.spyOn(AsyncDuckDB.prototype, 'instantiate').mockRejectedValue(new Error('The WASM could not be fetched'))

    await expect(engine.load('t', CSV)).rejects.toThrow('The WASM could not be fetched')
    await expect(engine.load('t', CSV)).rejects.toThrow('The WASM could not be fetched')

    expect(StubWorker.made).toHaveLength(2)
    expect(StubWorker.made.map(worker => worker.terminated)).toEqual([true, true])
  })

  it('reads Parquet by range requests and installs extensions from the app', async () => {
    const { AsyncDuckDB, engine } = await freshEngine()
    vi.spyOn(AsyncDuckDB.prototype, 'instantiate').mockResolvedValue(null)
    const open = vi.spyOn(AsyncDuckDB.prototype, 'open').mockImplementation(async () => {})
    const query = vi.fn(async () => undefined)
    vi.spyOn(AsyncDuckDB.prototype, 'connect').mockResolvedValue({ query, close: async () => {} } as never)
    // The boot is over by the time the CSV is fetched: stop there.
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('stop after the boot'))

    await expect(engine.load('t', CSV)).rejects.toThrow('stop after the boot')

    expect(open).toHaveBeenCalledWith({ filesystem: { forceFullHTTPReads: false } })
    expect(query).toHaveBeenCalledWith(`SET GLOBAL custom_extension_repository = '${window.location.origin}/duckdb-extensions'`)
    expect(StubWorker.made).toHaveLength(1)
    expect(StubWorker.made[0]!.terminated).toBe(false)
  })
})
