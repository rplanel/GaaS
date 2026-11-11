import { beforeEach, describe, expect, it, vi } from 'vitest'

const mockInitLogger = vi.hoisted(() => vi.fn())
const mockUseRuntimeConfig = vi.hoisted(() => vi.fn())

vi.mock('evlog', () => ({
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

  it('sets the drain on evlog\'s file-config slot', () => {
    const drain = vi.fn()

    injectEvlogFileDrain(drain)

    expect(slotValue()).toEqual({ drain })
  })

  it('keeps the rest of an app config that declares no drain of its own', () => {
    const enrich = vi.fn()
    ;(globalThis as unknown as Record<symbol, unknown>)[SLOT] = { service: 'my-app', enrich }

    const drain = vi.fn()
    injectEvlogFileDrain(drain)

    expect(slotValue()).toEqual({ service: 'my-app', enrich, drain })
  })

  it('leaves an app config that declares its own drain untouched', () => {
    const appDrain = vi.fn()
    ;(globalThis as unknown as Record<symbol, unknown>)[SLOT] = { service: 'my-app', drain: appDrain }

    injectEvlogFileDrain(vi.fn())

    expect(slotValue()).toEqual({ service: 'my-app', drain: appDrain })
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
})
