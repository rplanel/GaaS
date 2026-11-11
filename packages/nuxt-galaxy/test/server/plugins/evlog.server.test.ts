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
  // The real `drainPlugin` stays: the injected shape must match what evlog
  // extracts from the slot.
  ...(await importOriginal<object>()),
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
// file-config slot's plugins — and its drain, enrich and keep wrapped into one
// `evlog-config` plugin — through `plugins`, as `evlogFileConfigPlugins()`
// extracts them. Its call is queued as a microtask continuation before ours
// runs — Nitro executes the plugin list without awaiting it.
function fakeEvlogPlugin() {
  return Promise.resolve().then(() => {
    const slot = (globalThis as unknown as Record<symbol, { drain?: unknown, enrich?: unknown, keep?: unknown, plugins?: unknown[] }>)[SLOT]
    const hooks = slot?.drain || slot?.enrich || slot?.keep
      ? [{ name: 'evlog-config', drain: slot.drain, enrich: slot.enrich, keep: slot.keep }]
      : []
    mockInitLogger({
      enabled: true,
      minLevel: 'debug',
      plugins: [...(slot?.plugins ?? []), ...hooks],
    })
  })
}

/**
 * A nitroApp whose hook registry is inspectable: the plugin under test must
 * register nothing. The request-side `evlog:drain` hook is gone — the plugin
 * runner drains request events too, and a re-added hook would write every
 * request event to the file twice.
 */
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

  it('hands the drain to evlog\'s own initLogger, which runs last', async () => {
    mockUseRuntimeConfig.mockReturnValue({
      galaxy: { logs: { file: fileConfig } },
      evlog: { enabled: true },
    })
    const evlogSettled = fakeEvlogPlugin()
    const nitroApp = fakeNitroApp()

    plugin(nitroApp as unknown as Parameters<typeof plugin>[0])
    await evlogSettled

    // The startup-window call is ours; evlog's lands last and carries our
    // drain through its file-config plugins — no second initLogger resets
    // the app's own `evlog.config.ts` settings behind it.
    expect(mockInitLogger).toHaveBeenCalledTimes(2)
    const startupCall = mockInitLogger.mock.calls[0]?.[0] as { drain?: unknown }
    const evlogCall = mockInitLogger.mock.calls.at(-1)?.[0] as { plugins?: Array<{ name: string, drain?: unknown }>, drain?: unknown }
    expect(startupCall.drain).toBeTypeOf('function')
    expect(evlogCall.plugins).toEqual([{ name: 'nuxt-galaxy-file', drain: startupCall.drain }])
    expect(evlogCall.drain).toBeUndefined()
    expect(nitroApp.registered.has('evlog:drain')).toBe(false)
  })

  it('composes with an app config that declares its own drain', async () => {
    mockUseRuntimeConfig.mockReturnValue({
      galaxy: { logs: { file: fileConfig } },
      evlog: { enabled: true },
    })
    const appDrain = vi.fn()
    ;(globalThis as unknown as Record<symbol, unknown>)[SLOT] = { service: 'my-app', drain: appDrain }
    const evlogSettled = fakeEvlogPlugin()

    plugin(fakeNitroApp() as unknown as Parameters<typeof plugin>[0])
    await evlogSettled

    // The app's drain rides in the `evlog-config` plugin evlog wraps its own
    // drain, enrich and keep into; ours is the named plugin the slot carries.
    const evlogCall = mockInitLogger.mock.calls.at(-1)?.[0] as { plugins?: Array<{ name?: string, drain?: unknown }> }
    expect(evlogCall.plugins).toEqual([
      { name: 'nuxt-galaxy-file', drain: expect.any(Function) },
      { name: 'evlog-config', drain: appDrain, enrich: undefined, keep: undefined },
    ])
  })

  it('sets the startup-window drain synchronously, before any await', () => {
    mockUseRuntimeConfig.mockReturnValue({
      galaxy: { logs: { file: fileConfig } },
      evlog: { enabled: true },
    })

    plugin(fakeNitroApp() as unknown as Parameters<typeof plugin>[0])

    // The migrations plugin's warning emits during the un-awaited plugin
    // loop, so the global drain must be in place before the body returns.
    expect(mockInitLogger).toHaveBeenCalledTimes(1)
    expect(mockInitLogger.mock.calls[0]?.[0]).toMatchObject({ drain: expect.any(Function) })
  })

  it('touches nothing when file logging is off', () => {
    mockUseRuntimeConfig.mockReturnValue({
      galaxy: { logs: { file: false } },
    })

    plugin(fakeNitroApp() as unknown as Parameters<typeof plugin>[0])

    expect(mockInitLogger).not.toHaveBeenCalled()
    expect(mockCreateFsDrain).not.toHaveBeenCalled()
    expect((globalThis as unknown as Record<symbol, unknown>)[SLOT]).toBeUndefined()
  })
})
