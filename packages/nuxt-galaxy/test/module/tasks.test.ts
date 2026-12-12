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
    // The lease, the batch and the two limits are decisions of #238, the
    // concurrency of #239, the backoff cap of #240, the safety net of
    // #311 (ADR 0012's 5 min), and the module is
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
      backoffMaxSeconds: 600,
      safetyNetSeconds: 300,
    })
  })

  it('registers the plugin that holds the Galaxy events connection (#309)', async () => {
    const nitro = await loadModuleConfig()
    expect(nitro.plugins?.some(plugin => String(plugin).includes('galaxyEvents.server'))).toBe(true)
  })

  it('turns Galaxy events on unless the app sets galaxyEvents to false (#309)', async () => {
    expect(await withFixtureNuxt(options => options.runtimeConfig.galaxy.events)).toEqual({ enabled: true })
    expect(await withFixtureNuxt(options => options.runtimeConfig.galaxy.events, { galaxy: { galaxyEvents: false } })).toEqual({ enabled: false })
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
      backoffMaxSeconds: 600,
      safetyNetSeconds: 300,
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

  it('rejects a syncBackoffMaxSeconds below one tick of the schedule', async () => {
    // A cap below the tick caps nothing: a failing analysis would be due
    // again on the very next tick — the bug #240 fixes.
    await expect(loadModuleConfig({ syncBackoffMaxSeconds: 1 })).rejects.toThrow('syncBackoffMaxSeconds must be finite and at least one tick of the sync schedule')
  })

  it('rejects a non-finite syncBackoffMaxSeconds', async () => {
    // `Infinity` never caps the doubling: once the failures pile up the
    // delay leaves Date's range and the backoff write itself throws.
    await expect(loadModuleConfig({ syncBackoffMaxSeconds: Number.POSITIVE_INFINITY })).rejects.toThrow('syncBackoffMaxSeconds must be finite and at least one tick of the sync schedule')
  })

  it('accepts a syncBackoffMaxSeconds of exactly one tick', async () => {
    // The tick is the floor: one tick is the smallest cap that still caps
    // something — a failure waits at least it, so none is due on the
    // next tick.
    const sync = await withFixtureNuxt(options => options.runtimeConfig.galaxy.sync, { galaxy: { syncBackoffMaxSeconds: 30 } })
    expect(sync.backoffMaxSeconds).toBe(30)
  })

  it('passes an app-set syncBackoffMaxSeconds into the runtime config', async () => {
    // The task reads the cap from `galaxy.sync`, so an app's own value
    // must reach it (R1 of the !263 review): nothing else would notice
    // the module hardcoding its default here.
    const sync = await withFixtureNuxt(options => options.runtimeConfig.galaxy.sync, { galaxy: { syncBackoffMaxSeconds: 120 } })
    expect(sync.backoffMaxSeconds).toBe(120)
  })

  it('rejects a syncSafetyNetSeconds below one tick of the schedule (#311)', async () => {
    // A safety net shorter than the tick slows nothing: the schedule
    // would read every unfinished analysis at every tick anyway.
    await expect(loadModuleConfig({ syncSafetyNetSeconds: 1 })).rejects.toThrow('syncSafetyNetSeconds must be between one tick of the sync schedule (30 s) and one day (86400 s)')
  })

  it('rejects a non-finite syncSafetyNetSeconds (#311)', async () => {
    // An infinite safety net leaves `Date`'s range, so the successful
    // sync's own write would throw.
    await expect(loadModuleConfig({ syncSafetyNetSeconds: Number.POSITIVE_INFINITY })).rejects.toThrow('syncSafetyNetSeconds must be between one tick of the sync schedule (30 s) and one day (86400 s)')
  })

  it.each([86_401, 1e13])('rejects a syncSafetyNetSeconds of %s, over one day (#311, R3)', async (seconds) => {
    // 1e13 s passed a finite-only check, then put the successful sync's
    // `next_sync_at` out of `Date`'s range, so every connected sync threw.
    await expect(loadModuleConfig({ syncSafetyNetSeconds: seconds })).rejects.toThrow('syncSafetyNetSeconds must be between one tick of the sync schedule (30 s) and one day (86400 s)')
  })

  it('accepts a syncSafetyNetSeconds of exactly one day (#311)', async () => {
    const sync = await withFixtureNuxt(options => options.runtimeConfig.galaxy.sync, { galaxy: { syncSafetyNetSeconds: 86_400 } })
    expect(sync.safetyNetSeconds).toBe(86_400)
  })

  it('accepts a syncSafetyNetSeconds of exactly one tick (#311)', async () => {
    const sync = await withFixtureNuxt(options => options.runtimeConfig.galaxy.sync, { galaxy: { syncSafetyNetSeconds: 30 } })
    expect(sync.safetyNetSeconds).toBe(30)
  })

  it('passes an app-set syncSafetyNetSeconds into the runtime config (#311)', async () => {
    const sync = await withFixtureNuxt(options => options.runtimeConfig.galaxy.sync, { galaxy: { syncSafetyNetSeconds: 900 } })
    expect(sync.safetyNetSeconds).toBe(900)
  })
})
