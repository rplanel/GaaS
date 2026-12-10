import type { GalaxyEventStreamItem } from 'blendtype'
import { useRuntimeConfig } from '#imports'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('nitropack/runtime', () => ({
  defineNitroPlugin: (plugin: unknown) => plugin,
}))

const mockRunTask = vi.hoisted(() => vi.fn(async () => ({})))
vi.mock('nitropack/runtime/task', () => ({
  runTask: mockRunTask,
}))

/** What the fake Galaxy was asked for, by path. */
const galaxyCalls = vi.hoisted(() => [] as string[])
const galaxy = vi.hoisted(() => ({ offersEvents: true }))
const streamOpened = vi.hoisted(() => vi.fn())
/** What the fake stream sends after its `Ready`, before it stays open. */
const streamItems = vi.hoisted(() => [] as GalaxyEventStreamItem[])

// The request itself is pinned against Postgres in
// `test/server/db/galaxyEventSyncRequest.test.ts`: here every history is an
// analysis's whose last sync succeeded.
vi.mock('../../../src/runtime/server/utils/grizzle/analyses.js', async () => {
  const { Effect } = await vi.importActual<typeof import('effect')>('effect')
  return {
    requestSyncForGalaxyHistories: (ids: ReadonlyArray<string>) => Effect.succeed(ids.length),
  }
})

vi.mock('../../../src/runtime/server/utils/galaxy.js', async () => {
  const { GalaxyFetch } = await vi.importActual<typeof import('blendtype')>('blendtype')
  const { Layer } = await vi.importActual<typeof import('effect')>('effect')
  return {
    useGalaxyLayer: () => Layer.succeed(GalaxyFetch, (async (path: string) => {
      galaxyCalls.push(path)
      return path === 'api/configuration' ? { enable_sse_updates: galaxy.offersEvents } : {}
    }) as never),
  }
})

// The stream itself is blendtype's, pinned in blendtype's own tests: here it
// is one that registers and then stays open, so the case can see whether it
// was opened at all.
vi.mock('blendtype', async () => {
  const actual = await vi.importActual<typeof import('blendtype')>('blendtype')
  const { Effect, Stream } = await vi.importActual<typeof import('effect')>('effect')
  return {
    ...actual,
    streamGalaxyEventsEffect: () => Stream.fromEffect(Effect.sync(() => {
      streamOpened()
      return { _tag: 'Ready' } as GalaxyEventStreamItem
    })).pipe(
      Stream.concat(Stream.suspend(() => Stream.fromIterable([...streamItems]))),
      Stream.concat(Stream.never),
    ),
  }
})

/** The plugin and the state it writes, on fresh modules. */
async function loadPlugin() {
  vi.resetModules()
  const [{ default: plugin }, { galaxyEventsState }] = await Promise.all([
    import('../../../src/runtime/server/plugins/galaxyEvents.server'),
    import('../../../src/runtime/server/utils/galaxyEventsState'),
  ])
  return { plugin: plugin as unknown as (nitroApp: unknown) => void, galaxyEventsState }
}

/** Installs the plugin on a Nitro stand-in and answers its `close` hook. */
async function install() {
  const { plugin, galaxyEventsState } = await loadPlugin()
  const hook = vi.fn()
  plugin({ hooks: { hook } })
  expect(hook).toHaveBeenCalledWith('close', expect.any(Function))
  const close = hook.mock.calls[0]![1] as () => Promise<void>
  return { close, galaxyEventsState }
}

/** The tests' runtime config with the `galaxyEvents` option set. */
function withEventsOption(enabled: boolean) {
  const config = (useRuntimeConfig as unknown as () => { galaxy: Record<string, unknown> })()
  vi.mocked(useRuntimeConfig).mockReturnValue({
    ...config,
    galaxy: { ...config.galaxy, events: { enabled } },
  } as never)
}

describe('the galaxyEvents plugin', () => {
  afterEach(() => {
    galaxyCalls.length = 0
    galaxy.offersEvents = true
    streamOpened.mockClear()
    streamItems.length = 0
    mockRunTask.mockClear()
  })

  it('opens no connection, and asks Galaxy nothing, when the module option turns events off', async () => {
    withEventsOption(false)
    const { close, galaxyEventsState } = await install()

    await new Promise(resolve => setTimeout(resolve, 20))
    await close()

    expect(galaxyCalls).toEqual([])
    expect(streamOpened).not.toHaveBeenCalled()
    expect(galaxyEventsState.take().galaxyEvents).toBe('off')
  })

  it('opens no connection when Galaxy does not offer its events', async () => {
    withEventsOption(true)
    galaxy.offersEvents = false
    const { close, galaxyEventsState } = await install()

    await vi.waitFor(() => expect(galaxyCalls).toEqual(['api/configuration']))
    await close()

    expect(streamOpened).not.toHaveBeenCalled()
    expect(galaxyEventsState.take().galaxyEvents).toBe('off')
  })

  it('holds the connection when Galaxy offers its events, and closes it when Nitro closes', async () => {
    withEventsOption(true)
    const { close, galaxyEventsState } = await install()

    await vi.waitFor(() => expect(galaxyEventsState.status).toBe('connected'))
    expect(streamOpened).toHaveBeenCalledTimes(1)
    await close()

    expect(galaxyEventsState.status).toBe('off')
  })

  it('wakes the task for the stored requests alone, not the whole batch', async () => {
    // A payload naming no analysis takes up only the rows with a stored
    // request, unless the schedule fell due since the last batch (#308): an
    // event must not bring every running analysis's sync forward.
    withEventsOption(true)
    streamItems.push({ _tag: 'HistoryUpdate', historyIds: ['h1'] })
    const { close, galaxyEventsState } = await install()

    await vi.waitFor(() => expect(mockRunTask).toHaveBeenCalled())
    await close()

    expect(mockRunTask).toHaveBeenCalledWith('galaxy:sync-analyses', { payload: { analysisIds: [] } })
    expect(galaxyEventsState.take().galaxyEventRequests).toBe(1)
  })
})
