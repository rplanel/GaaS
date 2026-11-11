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

vi.mock('evlog', () => ({
  initLogger: mockInitLogger,
}))

vi.mock('evlog/fs', () => ({
  createFsDrain: mockCreateFsDrain,
}))

const plugin = (await import('../../../src/runtime/server/plugins/evlog.server')).default

const SLOT = Symbol.for('evlog.config.file')
const fileConfig = { dir: '.evlog/logs', maxFiles: 7, pretty: true }

// evlog's own Nitro plugin, as 2.35.1 behaves: an async plugin that awaits its
// config resolution and then calls initLogger without a drain, carrying the
// file-config slot's drain, enrich and keep through `plugins`. Its call is
// queued as a microtask continuation before ours runs — Nitro executes the
// plugin list without awaiting it.
function fakeEvlogPlugin() {
  return Promise.resolve().then(() => {
    const slot = (globalThis as unknown as Record<symbol, { drain?: unknown }>)[SLOT]
    mockInitLogger({
      enabled: true,
      minLevel: 'debug',
      plugins: slot?.drain ? [{ name: 'evlog-config', drain: slot.drain }] : [],
    })
  })
}

describe('evlog.server plugin', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    delete (globalThis as unknown as Record<symbol, unknown>)[SLOT]
  })

  it('hands the drain to evlog\'s own initLogger, which runs last', async () => {
    mockUseRuntimeConfig.mockReturnValue({
      galaxy: { logs: { file: fileConfig } },
      evlog: { enabled: true },
    })
    const evlogSettled = fakeEvlogPlugin()

    plugin({} as Parameters<typeof plugin>[0])
    await evlogSettled

    // The startup-window call is ours; evlog's lands last and carries our
    // drain through its file-config plugins — no second initLogger resets
    // the app's own `evlog.config.ts` settings behind it.
    expect(mockInitLogger).toHaveBeenCalledTimes(2)
    const startupCall = mockInitLogger.mock.calls[0]?.[0] as { drain?: unknown }
    const evlogCall = mockInitLogger.mock.calls.at(-1)?.[0] as { plugins?: Array<{ name: string, drain?: unknown }>, drain?: unknown }
    expect(startupCall.drain).toBeTypeOf('function')
    expect(evlogCall.plugins).toEqual([{ name: 'evlog-config', drain: startupCall.drain }])
    expect(evlogCall.drain).toBeUndefined()
  })

  it('sets the startup-window drain synchronously, before any await', () => {
    mockUseRuntimeConfig.mockReturnValue({
      galaxy: { logs: { file: fileConfig } },
      evlog: { enabled: true },
    })

    plugin({} as Parameters<typeof plugin>[0])

    // The migrations plugin's warning emits during the un-awaited plugin
    // loop, so the global drain must be in place before the body returns.
    expect(mockInitLogger).toHaveBeenCalledTimes(1)
    expect(mockInitLogger.mock.calls[0]?.[0]).toMatchObject({ drain: expect.any(Function) })
  })

  it('touches nothing when file logging is off', () => {
    mockUseRuntimeConfig.mockReturnValue({
      galaxy: { logs: { file: false } },
    })

    plugin({} as Parameters<typeof plugin>[0])

    expect(mockInitLogger).not.toHaveBeenCalled()
    expect(mockCreateFsDrain).not.toHaveBeenCalled()
    expect((globalThis as unknown as Record<symbol, unknown>)[SLOT]).toBeUndefined()
  })
})
