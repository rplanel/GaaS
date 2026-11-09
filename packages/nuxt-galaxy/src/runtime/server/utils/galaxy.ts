import { useRuntimeConfig } from '#imports'
import { makeGalaxyLayer } from 'blendtype'

let _galaxyLayer: ReturnType<typeof makeGalaxyLayer> | null = null

/**
 * Returns the GalaxyFetch layer built from runtime config.
 *
 * The layer is created once (lazy singleton) and reused across all requests.
 * This replaces the old `initializeGalaxyClient()` + `runWithConfig()` pattern.
 */
export function useGalaxyLayer(): ReturnType<typeof makeGalaxyLayer> {
  if (!_galaxyLayer) {
    const { public: { galaxy: { url } }, galaxy: { apiKey } } = useRuntimeConfig()
    _galaxyLayer = makeGalaxyLayer({ apiKey, url })
  }
  return _galaxyLayer
}

// One layer per time limit, since `NUXT_GALAXY_SYNC_CALL_TIMEOUT_SECONDS`
// can change the limit under a built server without a rebuild.
const _syncGalaxyLayers = new Map<number, ReturnType<typeof makeGalaxyLayer>>()

/**
 * The sync's own Galaxy layer: the one caller that turns blendtype's
 * per-call timeout on (#238), with `callTimeoutMs` — the request handlers'
 * layer above carries none, since a limit for them is a separate decision.
 */
export function useSyncGalaxyLayer(callTimeoutMs: number): ReturnType<typeof makeGalaxyLayer> {
  let layer = _syncGalaxyLayers.get(callTimeoutMs)
  if (!layer) {
    const { public: { galaxy: { url } }, galaxy: { apiKey } } = useRuntimeConfig()
    layer = makeGalaxyLayer({ apiKey, url, callTimeoutMs })
    _syncGalaxyLayers.set(callTimeoutMs, layer)
  }
  return layer
}
