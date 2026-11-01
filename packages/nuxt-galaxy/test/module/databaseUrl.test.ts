import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { withFixtureNuxt } from './loadFixture'

const LOCAL_SUPABASE_URL = 'postgresql://postgres:postgres@127.0.0.1:54322/postgres'
const OPTION_URL = 'postgresql://galaxy:secret@db.option.example:6543/galaxy'
const ENV_URL = 'postgresql://postgres:postgres@env.example:5432/postgres'

/**
 * The URL the server's requests and the migrations plugin both connect with:
 * since #202 they read it from the runtime config, so this is where the
 * option and its default have to land (R1 and R2 on !208).
 */
function runtimeDatabaseUrl(galaxy: Record<string, unknown> = {}) {
  return withFixtureNuxt(options => options.runtimeConfig.galaxy.drizzle.databaseUrl, { galaxy })
}

describe('the databaseUrl option', () => {
  let withNoOption: string

  // The module's defaults read GALAXY_DRIZZLE_DATABASE_URL once, when
  // module.ts is imported, so it is unset before the first load.
  beforeAll(async () => {
    vi.stubEnv('GALAXY_DRIZZLE_DATABASE_URL', undefined)
    withNoOption = await runtimeDatabaseUrl()
  })

  afterAll(() => {
    vi.unstubAllEnvs()
  })

  it('defaults to local Supabase when GALAXY_DRIZZLE_DATABASE_URL is unset', () => {
    expect(withNoOption).toBe(LOCAL_SUPABASE_URL)
  })

  it('reaches the runtime config as the app sets it, over GALAXY_DRIZZLE_DATABASE_URL', async () => {
    vi.stubEnv('GALAXY_DRIZZLE_DATABASE_URL', ENV_URL)

    expect(await runtimeDatabaseUrl({ databaseUrl: OPTION_URL })).toBe(OPTION_URL)
  })
})
