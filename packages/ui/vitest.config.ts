import { createRequire } from 'node:module'
import { defineVitestConfig } from '@nuxt/test-utils/config'

const require = createRequire(import.meta.url)

export default defineVitestConfig({
  // any custom Vitest config you require
  test: {
    // The summary table's tests run DuckDB-WASM's Node build in a worker
    // thread of their own (`test/nodeDuckDB.ts`). The test process itself
    // takes the browser build: the Node build cannot be imported from a
    // `threads`-pool worker. Mosaic is inlined so its own import of the
    // package takes the alias too, and `test/setup/worker.ts` gives happy-dom
    // the `Worker` global the browser build reads at import.
    alias: [{ find: /^@duckdb\/duckdb-wasm$/, replacement: require.resolve('@duckdb/duckdb-wasm/dist/duckdb-browser.mjs') }],
    server: { deps: { inline: ['@uwdata/mosaic-core'] } },
    setupFiles: ['./test/setup/worker.ts'],
    // Use threads pool to avoid forks-pool IPC write failures (errno -122 / EDQUOT)
    // in this runtime environment.
    pool: 'threads',
    environment: 'nuxt',
    hookTimeout: 30000,
    environmentOptions: {
      nuxt: {
        overrides: {
          // The layer's `$production` does not apply under Vitest (`NODE_ENV`
          // is `test`), and without an override the Nuxt environment hits
          // nuxt-studio's missing-repository throw (#200). `false` skips the
          // module.
          studio: false,
        },
      },
    },
  },

})
