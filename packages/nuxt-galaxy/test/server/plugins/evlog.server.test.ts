import { beforeEach, describe, expect, it, vi } from 'vitest'

const mockCreateFsDrain = vi.hoisted(() => vi.fn(() => vi.fn()))
const mockInitLogger = vi.hoisted(() => vi.fn())
const mockUseRuntimeConfig = vi.hoisted(() => vi.fn())

vi.mock('nitropack/runtime', () => ({
  defineNitroPlugin: vi.fn(fn => fn),
}))

vi.mock('#imports', () => ({
  useRuntimeConfig: mockUseRuntimeConfig,
}))

vi.mock('evlog', () => ({
  initLogger: mockInitLogger,
}))

vi.mock('evlog/fs', () => ({
  createFsDrain: mockCreateFsDrain,
}))

const plugin = (await import('../../../src/runtime/server/plugins/evlog.server')).default

const fileConfig = { dir: '.evlog/logs', maxFiles: 7, pretty: true }

describe('evlog.server plugin', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockCreateFsDrain.mockImplementation(() => vi.fn())
  })

  it('registers the request hook and re-applies the drain after evlog settles', async () => {
    mockUseRuntimeConfig.mockReturnValue({
      galaxy: { logs: { file: fileConfig } },
      evlog: { enabled: true, minLevel: 'debug', pretty: true },
    })
    const hook = vi.fn()
    const nitroApp = { hooks: { hook } } as any

    // evlog's own Nitro plugin runs first and calls initLogger() without a
    // drain once its config resolution settles — a microtask, since a bundled
    // app has the build-time-inlined __EVLOG_CONFIG__.
    await Promise.resolve()
    mockInitLogger({ enabled: true, _suppressDrainWarning: true })

    await plugin(nitroApp)

    expect(hook).toHaveBeenCalledWith('evlog:drain', expect.any(Function))
    // The plugin's call is the LAST one, so its drain survives.
    expect(mockInitLogger).toHaveBeenCalledTimes(2)
    const lastCall = mockInitLogger.mock.calls.at(-1)?.[0]
    expect(lastCall).toMatchObject({ enabled: true, drain: expect.any(Function) })
    expect(mockCreateFsDrain).toHaveBeenCalledWith(fileConfig)
  })

  it('applies the drain after a macrotask, past every pending microtask', async () => {
    mockUseRuntimeConfig.mockReturnValue({
      galaxy: { logs: { file: fileConfig } },
      evlog: { enabled: true },
    })
    const nitroApp = { hooks: { hook: vi.fn() } } as any

    // No initLogger call before the plugin's macrotask fires: an earlier
    // synchronous call would lose the race to evlog's late one.
    const synchronous = plugin(nitroApp)
    expect(mockInitLogger).not.toHaveBeenCalled()
    await synchronous
    expect(mockInitLogger).toHaveBeenCalledTimes(1)
  })

  it('touches neither the hook nor initLogger when file logging is off', async () => {
    mockUseRuntimeConfig.mockReturnValue({
      galaxy: { logs: { file: false } },
    })
    const hook = vi.fn()
    const nitroApp = { hooks: { hook } } as any

    await plugin(nitroApp)

    expect(hook).not.toHaveBeenCalled()
    expect(mockInitLogger).not.toHaveBeenCalled()
  })
})
