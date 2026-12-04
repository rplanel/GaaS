// happy-dom has no `Worker`, and DuckDB-WASM's browser build reads the global
// at import. Nothing constructs one: `test/nodeDuckDB.ts` hands DuckDB a
// worker of its own.
if (typeof globalThis.Worker === 'undefined') {
  globalThis.Worker = class {
    constructor() {
      throw new Error('happy-dom has no Worker; start DuckDB with createNodeDuckDB()')
    }
  } as unknown as typeof Worker
}
