import { beforeEach, describe, expect, it, vi } from 'vitest'

const mockInitLogger = vi.hoisted(() => vi.fn())
const mockUseRuntimeConfig = vi.hoisted(() => vi.fn())
const mockCreateFsDrain = vi.hoisted(() => vi.fn(() => vi.fn()))

vi.mock('nitropack/runtime', () => ({
  defineNitroPlugin: vi.fn(fn => fn),
}))

vi.mock('#imports', () => ({
  useRuntimeConfig: mockUseRuntimeConfig,
}))

vi.mock('evlog', async importOriginal => ({
  ...(await importOriginal<object>()),
  initLogger: mockInitLogger,
}))

vi.mock('evlog/fs', () => ({
  createFsDrain: mockCreateFsDrain,
}))

const plugin = (await import('../../../src/runtime/server/plugins/evlog.server')).default

const SLOT = Symbol.for('evlog.config.file')
const fileConfig = { dir: '.evlog/logs', maxFiles: 7, pretty: true }

/** A nitroApp whose hook registry is inspectable. */
function fakeNitroApp() {
  const registered = new Map<string, Array<(arg?: unknown) => unknown>>()
  return {
    registered,
    hooks: {
      hook(name: string, handler: (arg?: unknown) => unknown) {
        const list = registered.get(name) ?? []
        list.push(handler)
        registered.set(name, list)
      },
    },
  }
}

describe('evlog.server plugin', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    delete (globalThis as unknown as Record<symbol, unknown>)[SLOT]
  })

  it('wires one file drain to standalone loggers and to request events', () => {
    mockUseRuntimeConfig.mockReturnValue({
      galaxy: { logs: { file: fileConfig } },
      evlog: { enabled: true },
    })
    const nitroApp = fakeNitroApp()

    plugin(nitroApp as unknown as Parameters<typeof plugin>[0])

    // Standalone loggers (the sync task's, the migrations warning) drain only
    // through initLogger's global drain, which evlog's own Nitro plugin keeps
    // since 2.36.0. Request events skip it: evlog's plugin drains them through
    // the `evlog:drain` hook. One drain, so one file writer for both paths.
    expect(mockCreateFsDrain).toHaveBeenCalledTimes(1)
    expect(mockCreateFsDrain).toHaveBeenCalledWith(fileConfig)
    const drain = mockCreateFsDrain.mock.results[0]?.value
    expect(mockInitLogger).toHaveBeenCalledTimes(1)
    expect(mockInitLogger.mock.calls[0]?.[0]).toMatchObject({ enabled: true, drain })
    expect(nitroApp.registered.get('evlog:drain')).toEqual([drain])
  })

  it('leaves evlog\'s file-config slot to the app\'s evlog.config.ts', () => {
    mockUseRuntimeConfig.mockReturnValue({
      galaxy: { logs: { file: fileConfig } },
      evlog: { enabled: true },
    })
    const appConfig = { service: 'my-app', drain: vi.fn() }
    ;(globalThis as unknown as Record<symbol, unknown>)[SLOT] = appConfig

    plugin(fakeNitroApp() as unknown as Parameters<typeof plugin>[0])

    expect((globalThis as unknown as Record<symbol, unknown>)[SLOT]).toBe(appConfig)
    expect(appConfig).toEqual({ service: 'my-app', drain: expect.any(Function) })
  })

  it('touches nothing when file logging is off', () => {
    mockUseRuntimeConfig.mockReturnValue({
      galaxy: { logs: { file: false } },
    })
    const nitroApp = fakeNitroApp()

    plugin(nitroApp as unknown as Parameters<typeof plugin>[0])

    expect(mockInitLogger).not.toHaveBeenCalled()
    expect(mockCreateFsDrain).not.toHaveBeenCalled()
    expect(nitroApp.registered.size).toBe(0)
    expect((globalThis as unknown as Record<symbol, unknown>)[SLOT]).toBeUndefined()
  })
})
