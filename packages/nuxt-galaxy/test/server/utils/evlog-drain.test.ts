import { beforeEach, describe, expect, it, vi } from 'vitest'

const mockInitLogger = vi.hoisted(() => vi.fn())
const mockUseRuntimeConfig = vi.hoisted(() => vi.fn())

vi.mock('evlog', () => ({
  initLogger: mockInitLogger,
}))

vi.mock('#imports', () => ({
  useRuntimeConfig: mockUseRuntimeConfig,
}))

const { initEvlogFileDrain } = await import('../../../src/runtime/server/utils/evlog-drain')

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
