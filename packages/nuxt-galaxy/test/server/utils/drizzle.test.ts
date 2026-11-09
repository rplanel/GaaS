import { Effect } from 'effect'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// The database the module's runtime config names, and a different one in the
// environment variable the server used to read alone (#202).
const CONFIG_URL = 'postgresql://galaxy:secret@db.config.example:6543/galaxy'
const ENV_URL = 'postgresql://postgres:postgres@env.example:5432/postgres'

const mocks = vi.hoisted(() => ({
  useRuntimeConfig: vi.fn(),
  postgres: vi.fn((url: string) => ({ url })),
}))

vi.mock('#imports', () => ({
  useRuntimeConfig: mocks.useRuntimeConfig,
}))

vi.mock('postgres', () => ({
  default: mocks.postgres,
}))

vi.mock('drizzle-orm/postgres-js', () => ({
  drizzle: vi.fn(({ client }: { client: unknown }) => ({ client })),
}))

async function importDrizzle() {
  return await import('../../../src/runtime/server/utils/drizzle')
}

describe('useDrizzle and Drizzle.layer', () => {
  beforeEach(() => {
    vi.resetModules()
    vi.stubEnv('GALAXY_DRIZZLE_DATABASE_URL', ENV_URL)
    mocks.postgres.mockClear()
    mocks.useRuntimeConfig.mockReset().mockReturnValue({
      galaxy: { drizzle: { databaseUrl: CONFIG_URL } },
    })
  })

  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('connects with the runtime config\'s database URL, not GALAXY_DRIZZLE_DATABASE_URL', async () => {
    const { Drizzle } = await importDrizzle()

    const db = Effect.runSync(Drizzle.pipe(Effect.provide(Drizzle.layer)))

    expect(mocks.postgres).toHaveBeenCalledOnce()
    expect(mocks.postgres).toHaveBeenCalledWith(CONFIG_URL)
    expect(db).toEqual({ client: { url: CONFIG_URL } })
  })

  it('builds no client when the file is imported', async () => {
    await importDrizzle()

    expect(mocks.postgres).not.toHaveBeenCalled()
    expect(mocks.useRuntimeConfig).not.toHaveBeenCalled()
  })

  it('builds one client for the process, however often it is used', async () => {
    const { Drizzle, useDrizzle } = await importDrizzle()

    const first = useDrizzle()
    const fromLayer = Effect.runSync(Drizzle.pipe(Effect.provide(Drizzle.layer)))
    const again = useDrizzle()

    expect(mocks.postgres).toHaveBeenCalledOnce()
    expect(fromLayer).toBe(first)
    expect(again).toBe(first)
  })

  // Nitro sets an empty NUXT_GALAXY_DRIZZLE_DATABASE_URL as ''. postgres.js
  // reads '' as no URL and connects to localhost:5432, while the migrations
  // plugin skips: the two would part again, as in #202 (R4 on !208).
  it('refuses an empty database URL, naming the settings that fill it', async () => {
    mocks.useRuntimeConfig.mockReturnValue({ galaxy: { drizzle: { databaseUrl: '' } } })
    const { Drizzle, useDrizzle } = await importDrizzle()

    expect(() => useDrizzle()).toThrow(/databaseUrl.*NUXT_GALAXY_DRIZZLE_DATABASE_URL/)
    expect(() => Effect.runSync(Drizzle.pipe(Effect.provide(Drizzle.layer)))).toThrow(/databaseUrl/)
    expect(mocks.postgres).not.toHaveBeenCalled()
  })
})
