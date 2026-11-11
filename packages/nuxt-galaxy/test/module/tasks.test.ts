import { describe, expect, it } from 'vitest'
import { withFixtureNuxt } from './loadFixture'

/**
 * One load per distinct configuration, shared by the tests that ask about
 * it: a whole Nuxt per assertion buys nothing but seconds.
 */
const loaded = new Map<string, ReturnType<typeof loadNitroConfig>>()

function loadNitroConfig(galaxyOverrides: Record<string, unknown>) {
  return withFixtureNuxt(options => options.nitro, { galaxy: galaxyOverrides })
}

function loadModuleConfig(galaxyOverrides: Record<string, unknown> = {}) {
  const key = JSON.stringify(galaxyOverrides)
  const already = loaded.get(key)
  if (already) {
    return already
  }
  const loading = loadNitroConfig(galaxyOverrides)
  loaded.set(key, loading)
  return loading
}

describe('module task registration', () => {
  it('enables nitro experimental tasks', async () => {
    const nitro = await loadModuleConfig()
    expect(nitro.experimental?.tasks).toBe(true)
  })

  it('registers scheduled task every 30 seconds', async () => {
    const nitro = await loadModuleConfig()
    expect(nitro.scheduledTasks).toHaveProperty('*/30 * * * * *')
  })

  it('registers the plugin that interrupts the scheduled tasks on close', async () => {
    const nitro = await loadModuleConfig()
    expect(nitro.plugins?.some(plugin => String(plugin).includes('syncShutdown.server'))).toBe(true)
  })

  it('gives the sync the decided defaults when the app sets none of them', async () => {
    // The lease, the batch, its concurrency, the two limits and the
    // backoff caps are decisions of #238 and #239, and the module is
    // where they come from when the app sets none (R6 of the !255 first
    // review): a runtime config read straight from the fixture, which
    // asks for no sync options of its own.
    const sync = await withFixtureNuxt(options => options.runtimeConfig.galaxy.sync)
    expect(sync).toEqual({
      lockTtlSeconds: 420,
      batchSize: 20,
      concurrency: 4,
      callTimeoutSeconds: 60,
      analysisTimeoutSeconds: 300,
      retryBaseDelayMs: 200,
      retryMaxDelayMs: 2000,
    })
  })

  it('does not register legacy /sync route', async () => {
    const nitro = await loadModuleConfig()
    expect(nitro.handlers?.some((h: any) => h.route === '/sync')).toBeFalsy()
  })

  it('rejects non-positive syncBatchSize', async () => {
    await expect(loadModuleConfig({ syncBatchSize: 0 })).rejects.toThrow('syncBatchSize must be positive')
  })

  it('rejects a syncConcurrency below 1', async () => {
    // #239: a page asked to run no syncs at once, or a negative number of
    // them, has no meaning.
    await expect(loadModuleConfig({ syncConcurrency: 0 })).rejects.toThrow('syncConcurrency must be an integer of at least 1')
  })

  it('rejects a non-integer syncConcurrency', async () => {
    // #239: 2.5 syncs at once is no number of fibers.
    await expect(loadModuleConfig({ syncConcurrency: 1.5 })).rejects.toThrow('syncConcurrency must be an integer of at least 1')
  })

  it('accepts a syncConcurrency of 1, the sequential setting', async () => {
    // R3 of !264's first review: the issue asks for an integer of at
    // least 1, so 1 — one sync at a time, on purpose — must load, not
    // only the non-1 values be refused.
    const nitro = await loadModuleConfig({ syncConcurrency: 1 })
    expect(nitro.experimental?.tasks).toBe(true)
  })

  it('reads the app\'s syncConcurrency into the runtime config the task reads', async () => {
    // R2 of !264's first review: without the option reaching the runtime
    // config, an app that asks for 8 at a time still gets the default 4
    // and no test says so.
    const sync = await withFixtureNuxt(options => options.runtimeConfig.galaxy.sync, { galaxy: { syncConcurrency: 8 } })
    expect(sync).toEqual({
      lockTtlSeconds: 420,
      batchSize: 20,
      concurrency: 8,
      callTimeoutSeconds: 60,
      analysisTimeoutSeconds: 300,
      retryBaseDelayMs: 200,
      retryMaxDelayMs: 2000,
    })
  })

  it('rejects non-positive syncLockTtlSeconds', async () => {
    await expect(loadModuleConfig({ syncLockTtlSeconds: 0 })).rejects.toThrow('syncLockTtlSeconds must be positive')
  })

  it('rejects non-positive syncCallTimeoutSeconds', async () => {
    // Effect reads a duration of zero or less as zero, so a non-positive
    // limit would fail every call at once (#238).
    await expect(loadModuleConfig({ syncCallTimeoutSeconds: 0 })).rejects.toThrow('syncCallTimeoutSeconds must be positive')
  })

  it('rejects non-positive syncAnalysisTimeoutSeconds', async () => {
    await expect(loadModuleConfig({ syncAnalysisTimeoutSeconds: 0 })).rejects.toThrow('syncAnalysisTimeoutSeconds must be positive')
  })

  it('rejects a syncAnalysisTimeoutSeconds that reaches the lease', async () => {
    // A sync that outlived its lease would release a lock another sync now
    // holds (#238), so the analysis timeout must stay below it.
    await expect(loadModuleConfig({ syncLockTtlSeconds: 300, syncAnalysisTimeoutSeconds: 300 })).rejects.toThrow('syncAnalysisTimeoutSeconds must be below syncLockTtlSeconds')
  })

  it('rejects a syncCallTimeoutSeconds above the analysis timeout', async () => {
    await expect(loadModuleConfig({ syncCallTimeoutSeconds: 301, syncAnalysisTimeoutSeconds: 300 })).rejects.toThrow('syncCallTimeoutSeconds must not exceed syncAnalysisTimeoutSeconds')
  })

  it('accepts a syncCallTimeoutSeconds equal to the analysis timeout', async () => {
    const nitro = await loadModuleConfig({ syncCallTimeoutSeconds: 300, syncAnalysisTimeoutSeconds: 300 })
    expect(nitro.experimental?.tasks).toBe(true)
  })

  it('rejects negative syncRetryBaseDelayMs', async () => {
    await expect(loadModuleConfig({ syncRetryBaseDelayMs: -1 })).rejects.toThrow('syncRetryBaseDelayMs must be non-negative')
  })

  it('rejects syncRetryMaxDelayMs less than syncRetryBaseDelayMs', async () => {
    await expect(loadModuleConfig({ syncRetryBaseDelayMs: 1000, syncRetryMaxDelayMs: 500 })).rejects.toThrow('syncRetryMaxDelayMs must be >= syncRetryBaseDelayMs')
  })
})
