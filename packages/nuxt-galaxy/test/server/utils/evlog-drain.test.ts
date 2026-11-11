import { beforeEach, describe, expect, it, vi } from 'vitest'

const mockCreateFsDrain = vi.hoisted(() => vi.fn(() => vi.fn()))
const mockInitLogger = vi.hoisted(() => vi.fn())
const mockUseRuntimeConfig = vi.hoisted(() => vi.fn())

vi.mock('evlog/fs', () => ({
  createFsDrain: mockCreateFsDrain,
}))

vi.mock('evlog', () => ({
  initLogger: mockInitLogger,
}))

vi.mock('#imports', () => ({
  useRuntimeConfig: mockUseRuntimeConfig,
}))

const { initEvlogFileDrain, registerEvlogFsDrain } = await import('../../../src/runtime/server/utils/evlog-drain')

describe('registerEvlogFsDrain', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('registers createFsDrain on evlog:drain when file logging is enabled', () => {
    const hook = vi.fn()
    const nitroApp = { hooks: { hook } } as any

    registerEvlogFsDrain(nitroApp, { dir: 'logs/test', maxFiles: 3, pretty: true })

    expect(hook).toHaveBeenCalledWith('evlog:drain', expect.any(Function))
    expect(mockCreateFsDrain).toHaveBeenCalledWith({ dir: 'logs/test', maxFiles: 3, pretty: true })
  })
})

describe('initEvlogFileDrain', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockCreateFsDrain.mockImplementation(() => vi.fn())
  })

  it('applies the drain through initLogger with the app evlog config', () => {
    mockUseRuntimeConfig.mockReturnValue({
      evlog: { enabled: true, env: { service: 'my-app' }, pretty: true, minLevel: 'debug', redact: false },
    })

    const applied = initEvlogFileDrain({ dir: '.evlog/logs', maxFiles: 7, pretty: true })

    expect(applied).toBe(true)
    expect(mockInitLogger).toHaveBeenCalledWith({
      enabled: true,
      env: { service: 'my-app' },
      pretty: true,
      minLevel: 'debug',
      redact: false,
      drain: expect.any(Function),
    })
    expect(mockCreateFsDrain).toHaveBeenCalledWith({ dir: '.evlog/logs', maxFiles: 7, pretty: true })
  })

  it('defaults enabled to true when the evlog config is absent', () => {
    mockUseRuntimeConfig.mockReturnValue({})

    initEvlogFileDrain({ dir: '.evlog/logs', maxFiles: 7, pretty: false })

    expect(mockInitLogger).toHaveBeenCalledWith({
      enabled: true,
      env: undefined,
      pretty: undefined,
      minLevel: undefined,
      redact: undefined,
      drain: expect.any(Function),
    })
  })

  it('applies nothing when file logging is off', () => {
    const applied = initEvlogFileDrain(false)

    expect(applied).toBe(false)
    expect(mockInitLogger).not.toHaveBeenCalled()
    expect(mockCreateFsDrain).not.toHaveBeenCalled()
  })

  it('applies nothing when the file options are missing', () => {
    const applied = initEvlogFileDrain(undefined)

    expect(applied).toBe(false)
    expect(mockInitLogger).not.toHaveBeenCalled()
  })
})
