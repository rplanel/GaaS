import { beforeEach, describe, expect, it, vi } from 'vitest'

// blendtype's `makeGalaxyLayer` is doubled, since which config keys the two
// callers pass it is what these tests are about; `vi.mock('blendtype', …)`
// lists the package's exports by hand, from the real module.
const mockMakeGalaxyLayer = vi.hoisted(() => vi.fn(() => ({})))

vi.mock('blendtype', async () => ({
  ...await vi.importActual<typeof import('blendtype')>('blendtype'),
  makeGalaxyLayer: mockMakeGalaxyLayer,
}))

// Reset the module-level singletons between tests
let galaxyModule: typeof import('../../../src/runtime/server/utils/galaxy')

describe('useGalaxyLayer', () => {
  beforeEach(async () => {
    vi.resetModules()
    // Re-import to reset the singleton
    galaxyModule = await import('../../../src/runtime/server/utils/galaxy')
    mockMakeGalaxyLayer.mockClear()
  })

  it('should return a Layer', () => {
    const layer = galaxyModule.useGalaxyLayer()
    expect(layer).toBeDefined()
  })

  it('should return the same layer instance on subsequent calls (singleton)', () => {
    const layer1 = galaxyModule.useGalaxyLayer()
    const layer2 = galaxyModule.useGalaxyLayer()
    expect(layer1).toBe(layer2)
  })

  it('builds the request handlers\' layer with no per-call time limit (#238)', () => {
    galaxyModule.useGalaxyLayer()

    // The handlers' layer names no `callTimeoutMs` at all: a limit for
    // their calls is a separate decision, not one the sync's limit makes
    // for them.
    expect(mockMakeGalaxyLayer).toHaveBeenCalledTimes(1)
    expect(mockMakeGalaxyLayer).toHaveBeenCalledWith({ apiKey: 'test-api-key', url: 'https://galaxy.example.com' })
  })
})

describe('useSyncGalaxyLayer', () => {
  beforeEach(async () => {
    vi.resetModules()
    // Re-import to reset the per-timeout layer cache
    galaxyModule = await import('../../../src/runtime/server/utils/galaxy')
    mockMakeGalaxyLayer.mockClear()
  })

  it('builds the sync\'s layer with the per-call time limit (#238)', () => {
    galaxyModule.useSyncGalaxyLayer(60_000)

    expect(mockMakeGalaxyLayer).toHaveBeenCalledWith({
      apiKey: 'test-api-key',
      url: 'https://galaxy.example.com',
      callTimeoutMs: 60_000,
    })
  })

  it('caches one layer per time limit, so a runtime override gets its own', () => {
    const layerAt60s = galaxyModule.useSyncGalaxyLayer(60_000)

    expect(galaxyModule.useSyncGalaxyLayer(60_000)).toBe(layerAt60s)
    galaxyModule.useSyncGalaxyLayer(30_000)

    // Two limits, two layers: `NUXT_GALAXY_SYNC_CALL_TIMEOUT_SECONDS` can
    // change the limit under a built server without a rebuild.
    expect(mockMakeGalaxyLayer).toHaveBeenCalledTimes(2)
  })

  it('leaves the request handlers\' singleton alone', () => {
    const syncLayer = galaxyModule.useSyncGalaxyLayer(60_000)
    const handlerLayer = galaxyModule.useGalaxyLayer()

    expect(syncLayer).not.toBe(handlerLayer)
    expect(handlerLayer).toBeDefined()
  })
})
