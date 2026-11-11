import { beforeEach, describe, expect, it, vi } from 'vitest'

const mockInitLogger = vi.hoisted(() => vi.fn())
const mockUseRuntimeConfig = vi.hoisted(() => vi.fn())

vi.mock('evlog', async importOriginal => ({
  // The real `drainPlugin` stays: the injected shape must match what evlog
  // extracts from the slot.
  ...(await importOriginal<object>()),
  initLogger: mockInitLogger,
}))

vi.mock('#imports', () => ({
  useRuntimeConfig: mockUseRuntimeConfig,
}))

const { initEvlogFileDrain, injectEvlogFileDrain } = await import('../../../src/runtime/server/utils/evlog-drain')

const SLOT = Symbol.for('evlog.config.file')
const slotValue = () => (globalThis as unknown as Record<symbol, unknown>)[SLOT]

describe('injectEvlogFileDrain', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    delete (globalThis as unknown as Record<symbol, unknown>)[SLOT]
  })

  it('adds the file drain to the slot as a named plugin', () => {
    const drain = vi.fn()

    injectEvlogFileDrain(drain)

    expect(slotValue()).toEqual({ plugins: [{ name: 'nuxt-galaxy-file', drain }] })
  })

  it('keeps the rest of an app config that declares no drain of its own', () => {
    const enrich = vi.fn()
    ;(globalThis as unknown as Record<symbol, unknown>)[SLOT] = { service: 'my-app', enrich }

    const drain = vi.fn()
    injectEvlogFileDrain(drain)

    expect(slotValue()).toEqual({ service: 'my-app', enrich, plugins: [{ name: 'nuxt-galaxy-file', drain }] })
  })

  it('runs beside an app config that declares its own drain', () => {
    const appDrain = vi.fn()
    ;(globalThis as unknown as Record<symbol, unknown>)[SLOT] = { service: 'my-app', drain: appDrain }

    const drain = vi.fn()
    injectEvlogFileDrain(drain)

    expect(slotValue()).toEqual({ service: 'my-app', drain: appDrain, plugins: [{ name: 'nuxt-galaxy-file', drain }] })
  })

  it('keeps the plugins an app config already declares', () => {
    const appPlugin = { name: 'app-plugin', drain: vi.fn() }
    ;(globalThis as unknown as Record<symbol, unknown>)[SLOT] = { service: 'my-app', plugins: [appPlugin] }

    const drain = vi.fn()
    injectEvlogFileDrain(drain)

    expect(slotValue()).toEqual({ service: 'my-app', plugins: [appPlugin, { name: 'nuxt-galaxy-file', drain }] })
  })

  it('replaces its own earlier entry instead of stacking one per injection', () => {
    injectEvlogFileDrain(vi.fn())

    const drain = vi.fn()
    injectEvlogFileDrain(drain)

    expect(slotValue()).toEqual({ plugins: [{ name: 'nuxt-galaxy-file', drain }] })
  })
})

describe('initEvlogFileDrain', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('applies the drain through initLogger with the app evlog config', () => {
    mockUseRuntimeConfig.mockReturnValue({
      evlog: { enabled: true, env: { service: 'my-app' }, pretty: true, minLevel: 'debug', redact: false },
    })
    const drain = vi.fn()

    initEvlogFileDrain(drain)

    expect(mockInitLogger).toHaveBeenCalledWith({
      enabled: true,
      env: { service: 'my-app' },
      pretty: true,
      minLevel: 'debug',
      redact: false,
      drain,
    })
  })

  it('defaults enabled to true when the evlog config is absent', () => {
    mockUseRuntimeConfig.mockReturnValue({})
    const drain = vi.fn()

    initEvlogFileDrain(drain)

    expect(mockInitLogger).toHaveBeenCalledWith({
      enabled: true,
      env: undefined,
      pretty: undefined,
      minLevel: undefined,
      redact: undefined,
      drain,
    })
  })

  it('passes an explicit enabled: false through to initLogger', () => {
    mockUseRuntimeConfig.mockReturnValue({ evlog: { enabled: false } })
    const drain = vi.fn()

    initEvlogFileDrain(drain)

    expect(mockInitLogger).toHaveBeenCalledWith({
      enabled: false,
      env: undefined,
      pretty: undefined,
      minLevel: undefined,
      redact: undefined,
      drain,
    })
  })
})
