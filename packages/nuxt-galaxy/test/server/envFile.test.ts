import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const runtimeDir = fileURLToPath(new URL('../../src/runtime', import.meta.url))
const CODE = /\.(?:[cm]?[jt]s|vue)$/
// An import or require of dotenv or one of its entries, or Node's own loader.
const LOADS_ENV_FILE = /['"]dotenv(?:\/[\w-]+)?['"]|\bloadEnvFile\b/

describe('the module runtime', () => {
  // Nuxt loads .env in dev and when it builds; a built server takes its
  // environment from where it runs. Until #202, two server files loaded the
  // working directory's .env when they were imported (R3 on !208).
  it('loads no .env file', () => {
    const files = readdirSync(runtimeDir, { recursive: true, encoding: 'utf8' })
      .filter(file => CODE.test(file))

    // The walk reached the runtime: a wrong path would find nothing to flag.
    expect(files).toContain(join('server', 'utils', 'drizzle.ts'))
    expect(files.filter(file => LOADS_ENV_FILE.test(readFileSync(join(runtimeDir, file), 'utf8')))).toEqual([])
  })
})
