import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createMockRequestLogger } from '../setup'

const mockRunMigrations = vi.hoisted(() => vi.fn())
const mockUseRuntimeConfig = vi.hoisted(() => vi.fn())
const mockCreateRequestLogger = vi.hoisted(() => vi.fn(() => createMockRequestLogger()))

vi.mock('nitropack/runtime', () => ({
  defineNitroPlugin: vi.fn(fn => fn),
}))

vi.mock('#imports', () => ({
  useRuntimeConfig: mockUseRuntimeConfig,
}))

vi.mock('../../../src/runtime/server/lib/migrate', () => ({
  runMigrations: mockRunMigrations,
}))

vi.mock('evlog', () => ({
  createRequestLogger: mockCreateRequestLogger,
}))

const plugin = (await import('../../../src/runtime/server/plugins/migrations.server')).default

// The plugin ignores its NitroApp argument, but the signature still demands one.
const nitroApp = {} as Parameters<typeof plugin>[0]

describe('migrations.server plugin', () => {
  beforeEach(() => {
    mockUseRuntimeConfig.mockClear().mockReturnValue({
      galaxy: {
        drizzle: {
          databaseUrl: 'postgres://localhost/db',
        },
      },
    })
    mockRunMigrations.mockClear().mockResolvedValue(undefined)
    mockCreateRequestLogger.mockClear().mockReturnValue(createMockRequestLogger())
  })

  it('creates a request logger for the migration operation', async () => {
    const log = createMockRequestLogger()
    mockCreateRequestLogger.mockReturnValue(log)

    await plugin(nitroApp)
    expect(mockCreateRequestLogger).toHaveBeenCalledWith(expect.objectContaining({ requestId: expect.any(String) }))
    expect(log.set).toHaveBeenCalledWith({ operation: 'migrations' })
  })

  it('logs startup, success, and emits status 200 when migrations complete', async () => {
    const log = createMockRequestLogger()
    mockCreateRequestLogger.mockReturnValue(log)

    await plugin(nitroApp)

    expect(log.info).toHaveBeenCalledWith('Running database migrations on startup')
    expect(log.info).toHaveBeenCalledWith('Database migrations applied successfully')
    expect(log.emit).toHaveBeenCalledWith({ status: 200 })
  })

  it('logs a warning naming what a built server reads, and emits without status, when database URL is missing', async () => {
    // Nitro turns an unset runtime config value into ''.
    mockUseRuntimeConfig.mockReturnValue({ galaxy: { drizzle: { databaseUrl: '' } } })
    const log = createMockRequestLogger()
    mockCreateRequestLogger.mockReturnValue(log)

    await plugin(nitroApp)

    expect(mockRunMigrations).not.toHaveBeenCalled()
    // GALAXY_DRIZZLE_DATABASE_URL is read when the app is built, so naming it
    // here would send the operator to a setting that changes nothing (R5 on !208).
    expect(log.warn).toHaveBeenCalledWith(
      'Cannot run migrations — the databaseUrl option is empty. Set NUXT_GALAXY_DRIZZLE_DATABASE_URL where the server runs, or databaseUrl in nuxt.config.',
    )
    expect(log.emit).toHaveBeenCalledWith()
  })

  it('logs an error and emits status 500 when migrations fail', async () => {
    mockRunMigrations.mockRejectedValue(new Error('connection refused'))
    const log = createMockRequestLogger()
    mockCreateRequestLogger.mockReturnValue(log)

    await plugin(nitroApp)

    expect(log.error).toHaveBeenCalledWith(
      'Migration failed on startup',
      expect.objectContaining({ error: 'connection refused' }),
    )
    expect(log.emit).toHaveBeenCalledWith({ status: 500 })
  })
})
