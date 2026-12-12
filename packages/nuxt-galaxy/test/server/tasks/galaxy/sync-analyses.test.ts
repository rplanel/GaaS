import type { SupabaseClient } from '@supabase/supabase-js'
import type { Database } from '../../../../src/runtime/types/database'
import { useRuntimeConfig } from '#imports'
import { GalaxyFetch } from 'blendtype'
import { Effect, Layer } from 'effect'
import { createRequestLogger } from 'evlog'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SyncLockHeld } from '../../../../src/runtime/server/utils/grizzle/sync/lock'
import { createMockRequestLogger } from '../../setup'

const mockCreateServiceRoleSupabaseClient = vi.hoisted(() => vi.fn())
const mockUseSyncGalaxyLayer = vi.hoisted(() => vi.fn())
const mockSyncAnalysisEffect = vi.hoisted(() => vi.fn())
const mockCreateRequestLogger = vi.hoisted(() => vi.fn())
const mockRunTask = vi.hoisted(() => vi.fn())
const mockLog = vi.hoisted(() => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
}))

vi.mock('evlog', () => ({
  log: mockLog,
  createRequestLogger: mockCreateRequestLogger,
}))

vi.mock('nitropack/runtime/task', () => ({
  defineTask: vi.fn(task => task),
  runTask: mockRunTask,
}))

vi.mock('../../../../src/runtime/server/utils/grizzle/supabase.js', () => ({
  createServiceRoleSupabaseClient: mockCreateServiceRoleSupabaseClient,
}))

vi.mock('../../../../src/runtime/server/utils/galaxy.js', () => ({
  useSyncGalaxyLayer: mockUseSyncGalaxyLayer,
}))

vi.mock('../../../../src/runtime/server/utils/grizzle/sync/analysis.js', () => ({
  SYNC_BACKOFF_BASE_MS: 30_000,
  SYNC_SAFETY_NET_MAX_SECONDS: 86_400,
  syncAnalysisEffect: mockSyncAnalysisEffect,
}))

/** A sync that scheduled no completion follow-up (#308). */
const noFollowUp = Effect.succeed({ followUpAt: null })

const mockGalaxyLayer = Layer.succeed(GalaxyFetch, (async () => ({})) as any)

const defaultSyncConfig = {
  lockTtlSeconds: 420,
  batchSize: 20,
  concurrency: 4,
  callTimeoutSeconds: 60,
  analysisTimeoutSeconds: 300,
  backoffMaxSeconds: 600,
  safetyNetSeconds: 300,
}

interface MockSupabaseTaskConfig {
  singleResult?: { data: { id: number, owner_id: string } | null, error: { message: string } | null }
  pageResults?: Array<{ data: Array<{ id: number, owner_id: string }> | null, error: { message: string } | null }>
}

function createMockSupabaseForTask(config: MockSupabaseTaskConfig = {}) {
  const calls: Record<string, unknown[]> = {}
  let pageCallCount = 0

  const chain: Record<string, any> = {}

  const recordCall = (method: string, ...args: unknown[]) => {
    if (!calls[method])
      calls[method] = []
    calls[method].push(args)
    return chain
  }

  Object.assign(chain, {
    schema: vi.fn(() => chain),
    from: vi.fn((table: string) => recordCall('from', table)),
    select: vi.fn((columns: string) => recordCall('select', columns)),
    eq: vi.fn((column: string, value: unknown) => recordCall('eq', column, value)),
    or: vi.fn((filter: string) => recordCall('or', filter)),
    gt: vi.fn((column: string, value: unknown) => recordCall('gt', column, value)),
    in: vi.fn((column: string, values: unknown[]) => recordCall('in', column, values)),
    order: vi.fn((column: string, options?: unknown) => recordCall('order', column, options)),
    limit: vi.fn((count: number) => {
      recordCall('limit', count)
      const result = config.pageResults?.[pageCallCount++] ?? { data: [], error: null }
      return {
        then: (resolve: (v: unknown) => unknown) => Promise.resolve(resolve(result)),
      }
    }),
    single: vi.fn(() => {
      recordCall('single')
      const result = config.singleResult ?? { data: null, error: null }
      return Promise.resolve(result)
    }),
  })

  return {
    mockClient: {
      schema: vi.fn(() => chain),
      from: vi.fn(() => chain),
    } as unknown as SupabaseClient<Database>,
    calls,
  }
}

async function loadTask() {
  const mod = await import('../../../../src/runtime/server/tasks/galaxy/sync-analyses')
  return mod.default
}

/**
 * A task and run holder on fresh modules: the shutdown tests below close
 * the holder for good, which is what they are about, and a fresh instance
 * keeps that from reaching any test that runs after them (#238).
 */
async function loadTaskWithFreshRunHolder() {
  vi.resetModules()
  const [{ interruptTaskRuns }, task] = await Promise.all([
    import('../../../../src/runtime/server/utils/taskRunRegistry'),
    import('../../../../src/runtime/server/tasks/galaxy/sync-analyses'),
  ])
  return { interruptTaskRuns, task: task.default }
}

describe('galaxy:sync-analyses task', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockCreateRequestLogger.mockReturnValue(createMockRequestLogger())
    mockLog.info.mockClear()
    mockLog.warn.mockClear()
    mockLog.error.mockClear()
    mockLog.debug.mockClear()
  })

  it('has correct meta', async () => {
    const task = await loadTask()
    expect(task.meta?.name).toBe('galaxy:sync-analyses')
  })

  it('creates a request logger for the task', async () => {
    const { mockClient } = createMockSupabaseForTask({
      pageResults: [{ data: [], error: null }],
    })
    mockCreateServiceRoleSupabaseClient.mockReturnValueOnce(Effect.succeed(mockClient))
    mockUseSyncGalaxyLayer.mockReturnValueOnce(mockGalaxyLayer)

    const task = await loadTask()
    await task.run({ name: 'galaxy:sync-analyses', payload: {}, context: {} })

    expect(createRequestLogger).toHaveBeenCalledWith({ operation: 'galaxy:sync-analyses', requestId: expect.any(String) })
    expect(mockCreateRequestLogger.mock.results[0]!.value.emit).toHaveBeenCalledWith({
      status: 200,
      synced: 0,
      failed: 0,
      skipped: 0,
      durationMs: expect.any(Number),
      errors: [],
      galaxyEvents: 'off',
      galaxyEventRequests: 0,
    })
  })

  it('says where Galaxy events stand, and how many Sync requests they made since the last run (#309)', async () => {
    const { galaxyEventsState } = await import('../../../../src/runtime/server/utils/galaxyEventsState')
    galaxyEventsState.status = 'connected'
    galaxyEventsState.countRequests(3)
    for (let run = 0; run < 2; run++) {
      const { mockClient } = createMockSupabaseForTask({ pageResults: [{ data: [], error: null }] })
      mockCreateServiceRoleSupabaseClient.mockReturnValueOnce(Effect.succeed(mockClient))
      mockUseSyncGalaxyLayer.mockReturnValueOnce(mockGalaxyLayer)
    }

    const task = await loadTask()
    await task.run({ name: 'galaxy:sync-analyses', payload: {}, context: {} })
    await task.run({ name: 'galaxy:sync-analyses', payload: {}, context: {} })
    galaxyEventsState.status = 'off'

    expect(mockCreateRequestLogger.mock.results[0]!.value.emit).toHaveBeenCalledWith(expect.objectContaining({
      galaxyEvents: 'connected',
      galaxyEventRequests: 3,
    }))
    // counted once: the next run reports the requests made since
    expect(mockCreateRequestLogger.mock.results[1]!.value.emit).toHaveBeenCalledWith(expect.objectContaining({
      galaxyEvents: 'connected',
      galaxyEventRequests: 0,
    }))
  })

  it('processes a requested analysisId', async () => {
    const { mockClient } = createMockSupabaseForTask({
      singleResult: { data: { id: 1, owner_id: 'owner-1' }, error: null },
    })
    mockCreateServiceRoleSupabaseClient.mockReturnValueOnce(Effect.succeed(mockClient))
    mockUseSyncGalaxyLayer.mockReturnValueOnce(mockGalaxyLayer)
    mockSyncAnalysisEffect.mockReturnValueOnce(noFollowUp)

    const task = await loadTask()
    const result = await task.run({ name: 'galaxy:sync-analyses', payload: { analysisId: 1 }, context: {} })

    expect(result.result).toEqual({ synced: 1, failed: 0, skipped: 0, errors: [] })
    // The sync's Galaxy layer is the one caller that carries the per-call
    // time limit (#238): the task asks for it with the call timeout in ms.
    expect(mockUseSyncGalaxyLayer).toHaveBeenCalledWith(60_000)
    expect(mockSyncAnalysisEffect).toHaveBeenCalledWith(1, 'owner-1', mockClient, mockGalaxyLayer, defaultSyncConfig)
  })

  it('returns failed when requested analysis is not found', async () => {
    const { mockClient } = createMockSupabaseForTask({
      singleResult: { data: null, error: { message: 'not found' } },
    })
    mockCreateServiceRoleSupabaseClient.mockReturnValueOnce(Effect.succeed(mockClient))
    mockUseSyncGalaxyLayer.mockReturnValueOnce(mockGalaxyLayer)

    const task = await loadTask()
    const result = await task.run({ name: 'galaxy:sync-analyses', payload: { analysisId: 99 }, context: {} })

    expect(result.result).toEqual({ synced: 0, failed: 1, skipped: 0, errors: [{ analysisId: 99, message: 'Analysis not found' }] })
    expect(mockSyncAnalysisEffect).not.toHaveBeenCalled()
  })

  it('pages through pending analyses when no analysisId is provided', async () => {
    // A full first page and an empty second one, so the keyset cursor's
    // move is pinned: the second page starts after the last `id` the
    // first returned (#239).
    const fullPage = Array.from({ length: defaultSyncConfig.batchSize }, (_, i) => ({
      id: i + 1,
      owner_id: `owner-${i + 1}`,
    }))
    const { mockClient, calls } = createMockSupabaseForTask({
      pageResults: [
        { data: fullPage, error: null },
        { data: [], error: null },
      ],
    })
    mockCreateServiceRoleSupabaseClient.mockReturnValueOnce(Effect.succeed(mockClient))
    mockUseSyncGalaxyLayer.mockReturnValueOnce(mockGalaxyLayer)
    mockSyncAnalysisEffect.mockReturnValue(noFollowUp)

    const task = await loadTask()
    const result = await task.run({ name: 'galaxy:sync-analyses', payload: {}, context: {} })

    expect(result.result).toEqual({ synced: defaultSyncConfig.batchSize, failed: 0, skipped: 0, errors: [] })
    // Keyset paging (#239): a page starts after the last `id` the page
    // before it returned, so an analysis that stops being due mid-run
    // shifts no other row out of reach.
    expect(calls.gt).toEqual([['id', 0], ['id', defaultSyncConfig.batchSize]])
    expect(calls.order).toContainEqual(['id', { ascending: true }])
    expect(calls.limit).toEqual([[defaultSyncConfig.batchSize], [defaultSyncConfig.batchSize]])
    // No offset paging anywhere.
    expect(calls.range).toBeUndefined()
    // #237: a row with a stored sync request is due whatever its is_sync,
    // state or next_sync_at say, so `sync_requested_at.not.is.null` heads
    // both groups.
    expect(calls.or).toContainEqual(['sync_requested_at.not.is.null,is_sync.eq.false,state.in.(new,requires_materialization,ready,scheduled,cancelling)'])
    expect(calls.or).toContainEqual([expect.stringMatching(/^sync_requested_at\.not\.is\.null,next_sync_at\.is\.null,next_sync_at\.lte\.\d{4}-\d{2}-\d{2}T/)])
    expect(mockSyncAnalysisEffect).toHaveBeenCalledTimes(defaultSyncConfig.batchSize)
    expect(mockSyncAnalysisEffect).toHaveBeenCalledWith(1, 'owner-1', mockClient, mockGalaxyLayer, defaultSyncConfig)
    expect(mockSyncAnalysisEffect).toHaveBeenCalledWith(defaultSyncConfig.batchSize, `owner-${defaultSyncConfig.batchSize}`, mockClient, mockGalaxyLayer, defaultSyncConfig)
  })

  it('ends the run on a page shorter than the batch size', async () => {
    // R4 of !264's first review: a short page is the last one. Code that
    // paged on while a page came back non-empty would send every run of
    // fewer due analyses than one page after one more page query, and no
    // test said so.
    const { mockClient, calls } = createMockSupabaseForTask({
      pageResults: [
        { data: [{ id: 1, owner_id: 'owner-1' }, { id: 2, owner_id: 'owner-2' }], error: null },
      ],
    })
    mockCreateServiceRoleSupabaseClient.mockReturnValueOnce(Effect.succeed(mockClient))
    mockUseSyncGalaxyLayer.mockReturnValueOnce(mockGalaxyLayer)
    mockSyncAnalysisEffect.mockReturnValue(noFollowUp)

    const task = await loadTask()
    const result = await task.run({ name: 'galaxy:sync-analyses', payload: {}, context: {} })

    expect(result.result).toEqual({ synced: 2, failed: 0, skipped: 0, errors: [] })
    // One page query only: 2 rows is shorter than the batch size of 20,
    // so the loop ended on the page itself, not on an empty page after
    // it.
    expect(calls.limit).toHaveLength(1)
    expect(calls.gt).toEqual([['id', 0]])
  })

  it('debug-logs its paging scalars, with the error message cut at 500 characters', async () => {
    // R5 of !264's first review: LOGGING-SPEC's sync trace allowlist lets
    // the page query's debug line carry `afterId`, `pageSize` and a
    // `errorMessage` truncated to 500 — a whole PostgREST error must not
    // reach the log.
    const { mockClient } = createMockSupabaseForTask({
      pageResults: [{ data: null, error: { message: 'x'.repeat(2000) } }],
    })
    mockCreateServiceRoleSupabaseClient.mockReturnValueOnce(Effect.succeed(mockClient))
    mockUseSyncGalaxyLayer.mockReturnValueOnce(mockGalaxyLayer)

    const task = await loadTask()
    const result = await task.run({ name: 'galaxy:sync-analyses', payload: {}, context: {} })

    // The run counts the failed page, with its own 500-character cut of
    // the same message.
    expect(result.result).toEqual({
      synced: 0,
      failed: 1,
      skipped: 0,
      errors: [{ analysisId: null, message: 'x'.repeat(500) }],
    })
    // The debug line carries the paging scalars inside its message: v4's
    // `logDebug` takes variadic message parts, and the evlog bridge
    // joins them into one string.
    const debug = mockCreateRequestLogger.mock.results[0]!.value.debug
    expect(debug).toHaveBeenCalledWith(
      `page query {"afterId":0,"pageSize":${defaultSyncConfig.batchSize},"rowCount":0,"errorMessage":"${'x'.repeat(500)}"}`,
      expect.objectContaining({ effectSpans: [] }),
    )
  })

  it('runs a page\'s syncs at the same time, up to syncConcurrency', async () => {
    // #239: the slow syncs of one page are in flight at once, so one slow
    // analysis delays none of its own page. The pages themselves still
    // run one at a time, each waiting for its slowest sync before the
    // next page is fetched — the forEach-per-page design the issue
    // prescribed, documented on the sync contract page (R6 of !264's
    // first review).
    const rows = Array.from({ length: 4 }, (_, i) => ({ id: i + 1, owner_id: `owner-${i + 1}` }))
    const { mockClient } = createMockSupabaseForTask({
      pageResults: [
        { data: rows, error: null },
        { data: [], error: null },
      ],
    })
    mockCreateServiceRoleSupabaseClient.mockReturnValueOnce(Effect.succeed(mockClient))
    mockUseSyncGalaxyLayer.mockReturnValueOnce(mockGalaxyLayer)
    let inFlight = 0
    let maxInFlight = 0
    mockSyncAnalysisEffect.mockImplementation(() =>
      Effect.sync(() => {
        inFlight++
        maxInFlight = Math.max(maxInFlight, inFlight)
      }).pipe(
        Effect.flatMap(() => Effect.sleep(30)),
        Effect.andThen(Effect.sync(() => {
          inFlight--
          return { followUpAt: null }
        })),
      ))

    const task = await loadTask()
    const result = await task.run({ name: 'galaxy:sync-analyses', payload: {}, context: {} })

    expect(result.result).toEqual({ synced: 4, failed: 0, skipped: 0, errors: [] })
    expect(maxInFlight).toBe(4)
  })

  it('runs no more syncs at once than syncConcurrency', async () => {
    // R1 of !264's first review: six rows against a concurrency of 2 pin
    // the cap. Code that ignored the option — `'unbounded'` above all —
    // would put all six in flight at once, and the test above, with as
    // many rows as the default cap, cannot tell.
    const rows = Array.from({ length: 6 }, (_, i) => ({ id: i + 1, owner_id: `owner-${i + 1}` }))
    const { mockClient } = createMockSupabaseForTask({
      pageResults: [
        { data: rows, error: null },
        { data: [], error: null },
      ],
    })
    mockCreateServiceRoleSupabaseClient.mockReturnValueOnce(Effect.succeed(mockClient))
    mockUseSyncGalaxyLayer.mockReturnValueOnce(mockGalaxyLayer)
    vi.mocked(useRuntimeConfig).mockReturnValueOnce({
      galaxy: {
        sync: {
          ...defaultSyncConfig,
          concurrency: 2,
        },
      },
    } as unknown as ReturnType<typeof useRuntimeConfig>)
    let inFlight = 0
    let maxInFlight = 0
    mockSyncAnalysisEffect.mockImplementation(() =>
      Effect.sync(() => {
        inFlight++
        maxInFlight = Math.max(maxInFlight, inFlight)
      }).pipe(
        Effect.flatMap(() => Effect.sleep(30)),
        Effect.andThen(Effect.sync(() => {
          inFlight--
          return { followUpAt: null }
        })),
      ))

    const task = await loadTask()
    const result = await task.run({ name: 'galaxy:sync-analyses', payload: {}, context: {} })

    expect(result.result).toEqual({ synced: 6, failed: 0, skipped: 0, errors: [] })
    expect(maxInFlight).toBe(2)
  })

  it('counts one failing sync without stopping the others of its page', async () => {
    // #239: `forEach` stops at the first failure it sees, so each attempt
    // settles its own outcome first and the page's other syncs — slow
    // ones, already in flight when the failure lands — still finish.
    const rows = [
      { id: 1, owner_id: 'owner-1' },
      { id: 2, owner_id: 'owner-2' },
      { id: 3, owner_id: 'owner-3' },
    ]
    const { mockClient } = createMockSupabaseForTask({
      pageResults: [
        { data: rows, error: null },
        { data: [], error: null },
      ],
    })
    mockCreateServiceRoleSupabaseClient.mockReturnValueOnce(Effect.succeed(mockClient))
    mockUseSyncGalaxyLayer.mockReturnValueOnce(mockGalaxyLayer)
    mockSyncAnalysisEffect
      .mockReturnValueOnce(Effect.fail(new Error('sync failed')))
      .mockReturnValue(Effect.sleep(30).pipe(Effect.as({ followUpAt: null })))

    const task = await loadTask()
    const result = await task.run({ name: 'galaxy:sync-analyses', payload: {}, context: {} })

    expect(result.result).toEqual({ synced: 2, failed: 1, skipped: 0, errors: [{ analysisId: 1, message: 'sync failed' }] })
  })

  it('counts failures when syncAnalysisEffect fails', async () => {
    const { mockClient } = createMockSupabaseForTask({
      pageResults: [
        { data: [{ id: 1, owner_id: 'owner-1' }, { id: 2, owner_id: 'owner-2' }], error: null },
        { data: [], error: null },
      ],
    })
    mockCreateServiceRoleSupabaseClient.mockReturnValueOnce(Effect.succeed(mockClient))
    mockUseSyncGalaxyLayer.mockReturnValueOnce(mockGalaxyLayer)
    mockSyncAnalysisEffect
      .mockReturnValueOnce(noFollowUp)
      .mockReturnValueOnce(Effect.fail(new Error('sync failed')))

    const task = await loadTask()
    const result = await task.run({ name: 'galaxy:sync-analyses', payload: {}, context: {} })

    expect(result.result).toEqual({ synced: 1, failed: 1, skipped: 0, errors: [{ analysisId: 2, message: 'sync failed' }] })
  })

  it('counts one analysis\'s crash as that analysis\'s failure and finishes the batch', async () => {
    // A crash in one analysis — a defect, not a typed failure — is that
    // analysis's failure, never the run's (R2 of the !255 first review):
    // the batch goes on to the analyses still due, and the event the
    // sync contract promises is still emitted, "without crashing the
    // batch".
    const { mockClient } = createMockSupabaseForTask({
      pageResults: [
        { data: [{ id: 1, owner_id: 'owner-1' }, { id: 2, owner_id: 'owner-2' }, { id: 3, owner_id: 'owner-3' }], error: null },
        { data: [], error: null },
      ],
    })
    mockCreateServiceRoleSupabaseClient.mockReturnValueOnce(Effect.succeed(mockClient))
    mockUseSyncGalaxyLayer.mockReturnValueOnce(mockGalaxyLayer)
    mockSyncAnalysisEffect
      .mockReturnValueOnce(Effect.die(new TypeError('boom')))
      .mockReturnValueOnce(noFollowUp)
      .mockReturnValueOnce(noFollowUp)

    const task = await loadTask()
    const result = await task.run({ name: 'galaxy:sync-analyses', payload: {}, context: {} })

    expect(result.result).toEqual({
      synced: 2,
      failed: 1,
      skipped: 0,
      errors: [{ analysisId: 1, message: 'Analysis crashed: boom' }],
    })
    // The analyses after the crash still ran.
    expect(mockSyncAnalysisEffect).toHaveBeenCalledTimes(3)
    expect(mockCreateRequestLogger.mock.results[0]!.value.emit).toHaveBeenCalledWith(expect.objectContaining({
      status: 500,
      synced: 2,
      failed: 1,
      skipped: 0,
      errors: [{ analysisId: 1, message: 'Analysis crashed: boom' }],
    }))
  })

  it('emits its event without naming an interrupt, and rethrows, when the run itself crashes', async () => {
    // A run-level defect — not a typed failure, not the shutdown's
    // interrupt — escapes the effect too (R2 of the !255 first review):
    // the event the sync contract promises is still written, it does not
    // masquerade as an interruption, and the error still rejects the run.
    mockCreateServiceRoleSupabaseClient.mockReturnValueOnce(Effect.die(new TypeError('the client crashed')))

    const task = await loadTask()
    await expect(task.run({ name: 'galaxy:sync-analyses', payload: {}, context: {} })).rejects.toThrow()

    const emit = mockCreateRequestLogger.mock.results[0]!.value.emit
    expect(emit).toHaveBeenCalledTimes(1)
    const [event] = emit.mock.calls[0] as [{ status: number, interrupted?: boolean, errors: Array<{ analysisId: number | null, message: string }> }]
    expect(event.status).toBe(500)
    expect(event).not.toHaveProperty('interrupted')
    // The exact message, not a fragment of it: `String(error)` adds the
    // error's class, and of v3's FiberFailure it carried the stack, with
    // server file paths (R11 of the !255 second review), which a
    // `stringContaining` would let through.
    expect(event.errors).toEqual([
      { analysisId: null, message: 'Task crashed: the client crashed' },
    ])
  })

  it('reports all failures when every analysis in the batch fails', async () => {
    const { mockClient } = createMockSupabaseForTask({
      pageResults: [
        { data: [{ id: 1, owner_id: 'owner-1' }, { id: 2, owner_id: 'owner-2' }, { id: 3, owner_id: 'owner-3' }], error: null },
        { data: [], error: null },
      ],
    })
    mockCreateServiceRoleSupabaseClient.mockReturnValueOnce(Effect.succeed(mockClient))
    mockUseSyncGalaxyLayer.mockReturnValueOnce(mockGalaxyLayer)
    mockSyncAnalysisEffect
      .mockReturnValueOnce(Effect.fail(new Error('lock held')))
      .mockReturnValueOnce(Effect.fail(new Error('galaxy unreachable')))
      .mockReturnValueOnce(Effect.fail(new Error('db write failed')))

    const task = await loadTask()
    const result = await task.run({ name: 'galaxy:sync-analyses', payload: {}, context: {} })

    // The current task contract always reports skipped as 0; failures are captured in failed/errors.
    expect(result.result).toEqual({
      synced: 0,
      failed: 3,
      skipped: 0,
      errors: [
        { analysisId: 1, message: 'lock held' },
        { analysisId: 2, message: 'galaxy unreachable' },
        { analysisId: 3, message: 'db write failed' },
      ],
    })
    expect(mockSyncAnalysisEffect).toHaveBeenCalledWith(1, 'owner-1', mockClient, mockGalaxyLayer, defaultSyncConfig)
    expect(mockSyncAnalysisEffect).toHaveBeenCalledWith(2, 'owner-2', mockClient, mockGalaxyLayer, defaultSyncConfig)
    expect(mockSyncAnalysisEffect).toHaveBeenCalledWith(3, 'owner-3', mockClient, mockGalaxyLayer, defaultSyncConfig)
  })

  it('fails when paginated query returns an error', async () => {
    const { mockClient } = createMockSupabaseForTask({
      pageResults: [{ data: null, error: { message: 'database error' } }],
    })
    mockCreateServiceRoleSupabaseClient.mockReturnValueOnce(Effect.succeed(mockClient))
    mockUseSyncGalaxyLayer.mockReturnValueOnce(mockGalaxyLayer)

    const task = await loadTask()
    const result = await task.run({ name: 'galaxy:sync-analyses', payload: {}, context: {} })

    expect(result.result).toMatchObject({ synced: 0, failed: 1, skipped: 0, errors: [{ analysisId: null, message: 'database error' }] })
  })

  it('counts a lock held elsewhere as skipped and continues the batch', async () => {
    const { mockClient } = createMockSupabaseForTask({
      pageResults: [
        { data: [{ id: 1, owner_id: 'owner-1' }, { id: 2, owner_id: 'owner-2' }], error: null },
        { data: [], error: null },
      ],
    })
    mockCreateServiceRoleSupabaseClient.mockReturnValueOnce(Effect.succeed(mockClient))
    mockUseSyncGalaxyLayer.mockReturnValueOnce(mockGalaxyLayer)
    mockSyncAnalysisEffect
      .mockReturnValueOnce(Effect.fail(new SyncLockHeld({ analysisId: '1' })))
      .mockReturnValueOnce(noFollowUp) // successful sync

    const task = await loadTask()
    const result = await task.run({ name: 'galaxy:sync-analyses', payload: {}, context: {} })

    expect(result.result).toEqual({ synced: 1, failed: 0, skipped: 1, errors: [] })
    expect(mockSyncAnalysisEffect).toHaveBeenCalledWith(1, 'owner-1', mockClient, mockGalaxyLayer, defaultSyncConfig)
    expect(mockSyncAnalysisEffect).toHaveBeenCalledWith(2, 'owner-2', mockClient, mockGalaxyLayer, defaultSyncConfig)
  })

  it('returns two successes with no failures or skips', async () => {
    const { mockClient } = createMockSupabaseForTask({
      pageResults: [
        { data: [{ id: 1, owner_id: 'owner-1' }, { id: 2, owner_id: 'owner-2' }], error: null },
        { data: [], error: null },
      ],
    })
    mockCreateServiceRoleSupabaseClient.mockReturnValueOnce(Effect.succeed(mockClient))
    mockUseSyncGalaxyLayer.mockReturnValueOnce(mockGalaxyLayer)
    mockSyncAnalysisEffect
      .mockReturnValueOnce(noFollowUp)
      .mockReturnValueOnce(noFollowUp)

    const task = await loadTask()
    const result = await task.run({ name: 'galaxy:sync-analyses', payload: {}, context: {} })

    expect(result.result).toEqual({ synced: 2, failed: 0, skipped: 0, errors: [] })
  })

  it('returns two failures with no successes or skips', async () => {
    const { mockClient } = createMockSupabaseForTask({
      pageResults: [
        { data: [{ id: 1, owner_id: 'owner-1' }, { id: 2, owner_id: 'owner-2' }], error: null },
        { data: [], error: null },
      ],
    })
    mockCreateServiceRoleSupabaseClient.mockReturnValueOnce(Effect.succeed(mockClient))
    mockUseSyncGalaxyLayer.mockReturnValueOnce(mockGalaxyLayer)
    mockSyncAnalysisEffect
      .mockReturnValueOnce(Effect.fail(new Error('sync failed 1')))
      .mockReturnValueOnce(Effect.fail(new Error('sync failed 2')))

    const task = await loadTask()
    const result = await task.run({ name: 'galaxy:sync-analyses', payload: {}, context: {} })

    expect(result.result).toEqual({
      synced: 0,
      failed: 2,
      skipped: 0,
      errors: [
        { analysisId: 1, message: 'sync failed 1' },
        { analysisId: 2, message: 'sync failed 2' },
      ],
    })
  })

  it('returns one success and one failure with no skips', async () => {
    const { mockClient } = createMockSupabaseForTask({
      pageResults: [
        { data: [{ id: 1, owner_id: 'owner-1' }, { id: 2, owner_id: 'owner-2' }], error: null },
        { data: [], error: null },
      ],
    })
    mockCreateServiceRoleSupabaseClient.mockReturnValueOnce(Effect.succeed(mockClient))
    mockUseSyncGalaxyLayer.mockReturnValueOnce(mockGalaxyLayer)
    mockSyncAnalysisEffect
      .mockReturnValueOnce(noFollowUp)
      .mockReturnValueOnce(Effect.fail(new Error('sync failed')))

    const task = await loadTask()
    const result = await task.run({ name: 'galaxy:sync-analyses', payload: {}, context: {} })

    expect(result.result).toEqual({
      synced: 1,
      failed: 1,
      skipped: 0,
      errors: [{ analysisId: 2, message: 'sync failed' }],
    })
  })

  it('refuses to run when a runtime override makes the analysis timeout reach the lease', async () => {
    // Setup refuses a `syncAnalysisTimeoutSeconds` not below the lease, but
    // `NUXT_GALAXY_SYNC_*` can override both at runtime, so the task
    // re-validates and refuses rather than sync past its lease (#238).
    vi.mocked(useRuntimeConfig).mockReturnValueOnce({
      galaxy: {
        sync: {
          ...defaultSyncConfig,
          lockTtlSeconds: 300,
          analysisTimeoutSeconds: 300,
        },
      },
    } as unknown as ReturnType<typeof useRuntimeConfig>)

    const task = await loadTask()
    const result = await task.run({ name: 'galaxy:sync-analyses', payload: {}, context: {} })

    expect(result.result).toEqual({
      synced: 0,
      failed: 0,
      skipped: 0,
      errors: [{
        analysisId: null,
        message: expect.stringContaining('Refusing to run'),
      }],
    })
    expect(mockCreateServiceRoleSupabaseClient).not.toHaveBeenCalled()
    expect(mockSyncAnalysisEffect).not.toHaveBeenCalled()
    expect(mockCreateRequestLogger.mock.results[0]!.value.emit).toHaveBeenCalledWith(
      expect.objectContaining({ status: 500, synced: 0, failed: 0, skipped: 0 }),
    )
  })

  it('refuses to run when a runtime override makes a time limit non-positive', async () => {
    // Effect reads a duration of zero or less as zero, so a `0` override
    // would fail every call and every analysis at once and save a backoff
    // each tick: the run refuses to start instead (#238).
    vi.mocked(useRuntimeConfig).mockReturnValueOnce({
      galaxy: {
        sync: {
          ...defaultSyncConfig,
          callTimeoutSeconds: 0,
        },
      },
    } as unknown as ReturnType<typeof useRuntimeConfig>)

    const task = await loadTask()
    const result = await task.run({ name: 'galaxy:sync-analyses', payload: {}, context: {} })

    expect(result.result).toEqual({
      synced: 0,
      failed: 0,
      skipped: 0,
      errors: [{
        analysisId: null,
        message: expect.stringContaining('must both be positive'),
      }],
    })
    expect(mockCreateServiceRoleSupabaseClient).not.toHaveBeenCalled()
    expect(mockSyncAnalysisEffect).not.toHaveBeenCalled()
  })

  it('refuses to run when a runtime override makes the backoff cap too small', async () => {
    // Setup refuses a cap below one tick, but `NUXT_GALAXY_SYNC_*` can
    // override it at runtime: a small cap leaves a failing analysis due
    // on every tick again — the bug #240 fixes. The run refuses to start.
    vi.mocked(useRuntimeConfig).mockReturnValueOnce({
      galaxy: {
        sync: {
          ...defaultSyncConfig,
          backoffMaxSeconds: 1,
        },
      },
    } as unknown as ReturnType<typeof useRuntimeConfig>)

    const task = await loadTask()
    const result = await task.run({ name: 'galaxy:sync-analyses', payload: {}, context: {} })

    expect(result.result).toEqual({
      synced: 0,
      failed: 0,
      skipped: 0,
      errors: [{
        analysisId: null,
        message: expect.stringContaining('syncBackoffMaxSeconds'),
      }],
    })
    expect(mockCreateServiceRoleSupabaseClient).not.toHaveBeenCalled()
    expect(mockSyncAnalysisEffect).not.toHaveBeenCalled()
  })

  it('refuses to run when a runtime override is not a number', async () => {
    // `NUXT_GALAXY_SYNC_BACKOFF_MAX_SECONDS=10m` reaches the task as a
    // string Nitro's `destr` did not coerce, so the delay is `NaN` and
    // the failure handler's own `toISOString` throws: no backoff, no
    // spent request. The run refuses to start instead (#240).
    vi.mocked(useRuntimeConfig).mockReturnValueOnce({
      galaxy: {
        sync: {
          ...defaultSyncConfig,
          backoffMaxSeconds: '10m',
        },
      },
    } as unknown as ReturnType<typeof useRuntimeConfig>)

    const task = await loadTask()
    const result = await task.run({ name: 'galaxy:sync-analyses', payload: {}, context: {} })

    expect(result.result).toEqual({
      synced: 0,
      failed: 0,
      skipped: 0,
      errors: [{
        analysisId: null,
        message: expect.stringContaining('syncBackoffMaxSeconds'),
      }],
    })
    expect(mockCreateServiceRoleSupabaseClient).not.toHaveBeenCalled()
    expect(mockSyncAnalysisEffect).not.toHaveBeenCalled()
  })

  it('refuses to run when a runtime override is not finite', async () => {
    // `NUXT_GALAXY_SYNC_BACKOFF_MAX_SECONDS=Infinity` is a number Nitro's
    // `destr` happily parses, so only the guard's `Number.isFinite` half
    // stops it: an infinite cap never caps the doubling, and once the
    // failures pile up the delay leaves `Date`'s range and the failure
    // handler's own `toISOString` throws. The run refuses to start (R7).
    vi.mocked(useRuntimeConfig).mockReturnValueOnce({
      galaxy: {
        sync: {
          ...defaultSyncConfig,
          backoffMaxSeconds: Number.POSITIVE_INFINITY,
        },
      },
    } as unknown as ReturnType<typeof useRuntimeConfig>)

    const task = await loadTask()
    const result = await task.run({ name: 'galaxy:sync-analyses', payload: {}, context: {} })

    expect(result.result).toEqual({
      synced: 0,
      failed: 0,
      skipped: 0,
      errors: [{
        analysisId: null,
        message: expect.stringContaining('syncBackoffMaxSeconds'),
      }],
    })
    expect(mockCreateServiceRoleSupabaseClient).not.toHaveBeenCalled()
    expect(mockSyncAnalysisEffect).not.toHaveBeenCalled()
  })

  it('runs with a runtime override of exactly one tick', async () => {
    // `30` is the floor setup accepts, so the task's own check must let it
    // run: a `>` in place of `>=` would refuse every run for the very
    // value the module can hand over, stopping all syncs (R7).
    const { mockClient } = createMockSupabaseForTask({
      pageResults: [{ data: [], error: null }],
    })
    mockCreateServiceRoleSupabaseClient.mockReturnValueOnce(Effect.succeed(mockClient))
    mockUseSyncGalaxyLayer.mockReturnValueOnce(mockGalaxyLayer)
    vi.mocked(useRuntimeConfig).mockReturnValueOnce({
      galaxy: {
        sync: {
          ...defaultSyncConfig,
          backoffMaxSeconds: 30,
        },
      },
    } as unknown as ReturnType<typeof useRuntimeConfig>)

    const task = await loadTask()
    const result = await task.run({ name: 'galaxy:sync-analyses', payload: {}, context: {} })

    expect(result.result).toEqual({ synced: 0, failed: 0, skipped: 0, errors: [] })
    expect(mockSyncAnalysisEffect).not.toHaveBeenCalled()
  })

  it.each([
    ['below one tick', 1],
    ['not a number', '5m'],
    ['not finite', Number.POSITIVE_INFINITY],
    ['over one day', 86_401],
    ['out of Date\'s range once added to now (R3)', 1e13],
  ])('refuses to run when a runtime override makes the safety net %s (#311)', async (_, safetyNetSeconds) => {
    // Setup refuses it, but `NUXT_GALAXY_SYNC_SAFETY_NET_SECONDS` can
    // override it at runtime: a value that is not a number, or so long
    // that now plus it leaves `Date`'s range, makes every successful
    // sync's own write throw while events flow, and one below the tick
    // slows nothing. The run refuses to start instead.
    vi.mocked(useRuntimeConfig).mockReturnValueOnce({
      galaxy: {
        sync: {
          ...defaultSyncConfig,
          safetyNetSeconds,
        },
      },
    } as unknown as ReturnType<typeof useRuntimeConfig>)

    const task = await loadTask()
    const result = await task.run({ name: 'galaxy:sync-analyses', payload: {}, context: {} })

    expect(result.result).toEqual({
      synced: 0,
      failed: 0,
      skipped: 0,
      errors: [{
        analysisId: null,
        message: expect.stringContaining('syncSafetyNetSeconds'),
      }],
    })
    expect(mockCreateServiceRoleSupabaseClient).not.toHaveBeenCalled()
    expect(mockSyncAnalysisEffect).not.toHaveBeenCalled()
  })

  it('runs with a runtime safety net of exactly one tick (#311)', async () => {
    const { mockClient } = createMockSupabaseForTask({
      pageResults: [{ data: [], error: null }],
    })
    mockCreateServiceRoleSupabaseClient.mockReturnValueOnce(Effect.succeed(mockClient))
    mockUseSyncGalaxyLayer.mockReturnValueOnce(mockGalaxyLayer)
    vi.mocked(useRuntimeConfig).mockReturnValueOnce({
      galaxy: {
        sync: {
          ...defaultSyncConfig,
          safetyNetSeconds: 30,
        },
      },
    } as unknown as ReturnType<typeof useRuntimeConfig>)

    const task = await loadTask()
    const result = await task.run({ name: 'galaxy:sync-analyses', payload: {}, context: {} })

    expect(result.result).toEqual({ synced: 0, failed: 0, skipped: 0, errors: [] })
  })

  it('runs with a runtime safety net of exactly one day (#311)', async () => {
    const { mockClient } = createMockSupabaseForTask({
      pageResults: [{ data: [], error: null }],
    })
    mockCreateServiceRoleSupabaseClient.mockReturnValueOnce(Effect.succeed(mockClient))
    mockUseSyncGalaxyLayer.mockReturnValueOnce(mockGalaxyLayer)
    vi.mocked(useRuntimeConfig).mockReturnValueOnce({
      galaxy: {
        sync: {
          ...defaultSyncConfig,
          safetyNetSeconds: 86_400,
        },
      },
    } as unknown as ReturnType<typeof useRuntimeConfig>)

    const task = await loadTask()
    const result = await task.run({ name: 'galaxy:sync-analyses', payload: {}, context: {} })

    expect(result.result).toEqual({ synced: 0, failed: 0, skipped: 0, errors: [] })
  })

  it('reports the counts a finished page reached when the next page query fails', async () => {
    // The run's counters survive a page failure (#238): the event says
    // what the run really synced, not what the failed page returned. The
    // first page is a full one (batchSize rows), so the run goes on to
    // query the page that fails.
    const fullPage = Array.from({ length: defaultSyncConfig.batchSize }, (_, i) => ({
      id: i + 1,
      owner_id: `owner-${i + 1}`,
    }))
    const { mockClient } = createMockSupabaseForTask({
      pageResults: [
        { data: fullPage, error: null },
        { data: null, error: { message: 'page query failed' } },
      ],
    })
    mockCreateServiceRoleSupabaseClient.mockReturnValueOnce(Effect.succeed(mockClient))
    mockUseSyncGalaxyLayer.mockReturnValueOnce(mockGalaxyLayer)
    mockSyncAnalysisEffect.mockReturnValue(noFollowUp)

    const task = await loadTask()
    const result = await task.run({ name: 'galaxy:sync-analyses', payload: {}, context: {} })

    expect(result.result).toEqual({
      synced: defaultSyncConfig.batchSize,
      failed: 1,
      skipped: 0,
      errors: [{ analysisId: null, message: 'page query failed' }],
    })
  })

  // The two shutdown tests close the run holder for good, which is what
  // they are about — each loads the holder fresh, so the order of the file
  // does not constrain what may run after them (#238).

  it('emits its counts so far and rethrows when the shutdown interrupts the run', async () => {
    const { mockClient } = createMockSupabaseForTask({
      pageResults: [
        { data: [{ id: 1, owner_id: 'owner-1' }, { id: 2, owner_id: 'owner-2' }], error: null },
        { data: [], error: null },
      ],
    })
    mockCreateServiceRoleSupabaseClient.mockReturnValueOnce(Effect.succeed(mockClient))
    mockUseSyncGalaxyLayer.mockReturnValueOnce(mockGalaxyLayer)
    mockSyncAnalysisEffect
      .mockReturnValueOnce(noFollowUp) // the first analysis finishes, counted
      // The second holds a resource whose release takes a moment, as one
      // holding a sync lock does: the interrupt cuts the attempt, the
      // release runs after it, and the run answers only once it has.
      .mockReturnValueOnce(
        Effect.scoped(
          Effect.acquireRelease(Effect.void, () => Effect.sleep(50)).pipe(
            Effect.flatMap(() => Effect.never),
          ),
        ),
      )

    const { interruptTaskRuns, task } = await loadTaskWithFreshRunHolder()
    const { galaxyEventsState } = await import('../../../../src/runtime/server/utils/galaxyEventsState')
    galaxyEventsState.status = 'connected'
    galaxyEventsState.countRequests(2)
    const run = task.run({ name: 'galaxy:sync-analyses', payload: {}, context: {} })
    await vi.waitFor(() => expect(mockSyncAnalysisEffect).toHaveBeenCalledTimes(2))

    // The Nitro close asks the holder to interrupt every live run (#238).
    await interruptTaskRuns(1000)

    // The close waited for this run to finish unwinding — its finalizers
    // included, the held lock released on the way — before it returned
    // (R3 of the !255 first review): the run's final event was already
    // emitted by then, not only once its rejection is observed below. A
    // holder that registered an already-settled completion would have
    // returned right after the abort, with the lock still held.
    expect(mockCreateRequestLogger.mock.results[0]!.value.emit).toHaveBeenCalledWith(expect.objectContaining({
      status: 500,
      interrupted: true,
      synced: 1,
      failed: 0,
      skipped: 0,
      errors: [{ analysisId: null, message: 'Interrupted by shutdown' }],
      // The interrupted run says where Galaxy events stand too, and takes
      // the count, so it does not leak into the next run's (R3 of !301).
      galaxyEvents: 'connected',
      galaxyEventRequests: 2,
    }))
    galaxyEventsState.status = 'off'

    await expect(run).rejects.toThrow()

    // The interrupted run still emits its wide event: the counts it
    // reached, named as interrupted rather than failed.
    expect(mockCreateRequestLogger.mock.results[0]!.value.emit).toHaveBeenCalledTimes(1)
  })

  describe('the completion follow-up (#308)', () => {
    const TICK = Date.UTC(2030, 0, 1)

    beforeEach(() => {
      // Only the timers: the run's own promises must still settle.
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
      // On a tick of the schedule, which fires on the :00 and :30 of every
      // minute: the woken runs measure overdue batches against that grid.
      vi.setSystemTime(TICK)
      mockRunTask.mockResolvedValue({ result: {} })
      // The runs refused above never took the client and layer their
      // tests queued, and `clearAllMocks` keeps a queued answer.
      mockCreateServiceRoleSupabaseClient.mockReset()
      mockUseSyncGalaxyLayer.mockReset()
      mockSyncAnalysisEffect.mockReset()
    })

    afterEach(() => {
      vi.useRealTimers()
    })

    function pageOf(ids: number[]) {
      const { mockClient } = createMockSupabaseForTask({
        pageResults: [{ data: ids.map(id => ({ id, owner_id: `owner-${id}` })), error: null }],
      })
      mockCreateServiceRoleSupabaseClient.mockReturnValueOnce(Effect.succeed(mockClient))
      mockUseSyncGalaxyLayer.mockReturnValueOnce(mockGalaxyLayer)
    }

    it('wakes itself when the follow-up a sync scheduled is due', async () => {
      pageOf([1, 2])
      mockSyncAnalysisEffect
        .mockImplementationOnce(() => Effect.sync(() => ({ followUpAt: Date.now() + 5000 })))
        .mockImplementationOnce(() => Effect.succeed({ followUpAt: null }))

      const { task } = await loadTaskWithFreshRunHolder()
      const result = await task.run({ name: 'galaxy:sync-analyses', payload: {}, context: {} })
      expect(result.result).toEqual({ synced: 2, failed: 0, skipped: 0, errors: [] })

      await vi.advanceTimersByTimeAsync(4900)
      expect(mockRunTask).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(200)
      // A run for the analysis that scheduled the follow-up alone: a
      // payload-less batch would bring every running analysis forward
      // with it, every 5 s for as long as the follow-ups repeat.
      expect(mockRunTask).toHaveBeenCalledOnce()
      expect(mockRunTask).toHaveBeenCalledWith('galaxy:sync-analyses', { payload: { analysisIds: [1] } })
    })

    it('holds a second wake-up back until the run the first one woke has settled', async () => {
      // R12 of the !298 third review: the registry counts a fired wake-up
      // as in flight only while the promise its callback answers is
      // pending, so the callback must answer the woken run's promise.
      let settleWoken!: () => void
      mockRunTask.mockImplementation(() => new Promise((resolve) => {
        settleWoken = () => resolve({ result: {} })
      }))
      const { task } = await loadTaskWithFreshRunHolder()
      pageOf([1])
      mockSyncAnalysisEffect.mockImplementationOnce(() => Effect.sync(() => ({ followUpAt: Date.now() + 5000 })))
      await task.run({ name: 'galaxy:sync-analyses', payload: {}, context: {} })
      pageOf([2])
      mockSyncAnalysisEffect.mockImplementationOnce(() => Effect.sync(() => ({ followUpAt: Date.now() + 5000 })))
      await task.run({ name: 'galaxy:sync-analyses', payload: {}, context: {} })

      await vi.advanceTimersByTimeAsync(5100)
      expect(mockRunTask).toHaveBeenCalledOnce()

      settleWoken()
      await vi.advanceTimersByTimeAsync(0)
      expect(mockRunTask).toHaveBeenCalledTimes(2)
    })

    it('wakes once, when the last follow-up of the run is due', async () => {
      pageOf([1, 2])
      mockSyncAnalysisEffect
        .mockImplementationOnce(() => Effect.sync(() => ({ followUpAt: Date.now() + 5000 })))
        .mockImplementationOnce(() => Effect.sync(() => ({ followUpAt: Date.now() + 7000 })))

      const { task } = await loadTaskWithFreshRunHolder()
      await task.run({ name: 'galaxy:sync-analyses', payload: {}, context: {} })

      await vi.advanceTimersByTimeAsync(6000)
      expect(mockRunTask).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(20_000)
      expect(mockRunTask).toHaveBeenCalledOnce()
      expect(mockRunTask).toHaveBeenCalledWith('galaxy:sync-analyses', { payload: { analysisIds: [1, 2] } })
    })

    it('wakes when the follow-up is due, however long the run went on after it', async () => {
      // R3 of the !298 first review: the run spends 3 s after the sync that
      // scheduled the follow-up, so the wake-up is due 2 s after the run
      // ends, not 5 s after it, nor 5 s after the run started.
      pageOf([1, 2])
      mockSyncAnalysisEffect
        .mockImplementationOnce(() => Effect.sync(() => ({ followUpAt: Date.now() + 5000 })))
        .mockImplementationOnce(() => Effect.sync(() => {
          vi.setSystemTime(Date.now() + 3000)
          return { followUpAt: null }
        }))

      const { task } = await loadTaskWithFreshRunHolder()
      await task.run({ name: 'galaxy:sync-analyses', payload: {}, context: {} })

      await vi.advanceTimersByTimeAsync(1900)
      expect(mockRunTask).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(200)
      expect(mockRunTask).toHaveBeenCalledOnce()
    })

    it('does not wake itself when no sync scheduled a follow-up', async () => {
      pageOf([1])
      mockSyncAnalysisEffect.mockReturnValueOnce(Effect.succeed({ followUpAt: null }))

      const { task } = await loadTaskWithFreshRunHolder()
      await task.run({ name: 'galaxy:sync-analyses', payload: {}, context: {} })

      await vi.advanceTimersByTimeAsync(60_000)
      expect(mockRunTask).not.toHaveBeenCalled()
    })

    it('wakes itself after a requested analysis\'s follow-up too', async () => {
      const { mockClient } = createMockSupabaseForTask({
        singleResult: { data: { id: 1, owner_id: 'owner-1' }, error: null },
      })
      mockCreateServiceRoleSupabaseClient.mockReturnValueOnce(Effect.succeed(mockClient))
      mockUseSyncGalaxyLayer.mockReturnValueOnce(mockGalaxyLayer)
      mockSyncAnalysisEffect.mockImplementationOnce(() => Effect.sync(() => ({ followUpAt: Date.now() + 5000 })))

      const { task } = await loadTaskWithFreshRunHolder()
      await task.run({ name: 'galaxy:sync-analyses', payload: { analysisId: 1 }, context: {} })

      await vi.advanceTimersByTimeAsync(5100)
      expect(mockRunTask).toHaveBeenCalledWith('galaxy:sync-analyses', { payload: { analysisIds: [1] } })
    })

    /** A batch run of an empty page, which starts the batch the woken runs measure from. */
    async function runEmptyBatch(task: Awaited<ReturnType<typeof loadTaskWithFreshRunHolder>>['task']) {
      pageOf([])
      await task.run({ name: 'galaxy:sync-analyses', payload: {}, context: {} })
    }

    /** A woken run's client, answering one page. */
    function wokenPageOf(ids: number[]) {
      const { mockClient, calls } = createMockSupabaseForTask({
        pageResults: [{ data: ids.map(id => ({ id, owner_id: `owner-${id}` })), error: null }],
      })
      mockCreateServiceRoleSupabaseClient.mockReturnValueOnce(Effect.succeed(mockClient))
      mockUseSyncGalaxyLayer.mockReturnValueOnce(mockGalaxyLayer)
      return { mockClient, calls }
    }

    const BATCH_FIRST_GROUP = 'sync_requested_at.not.is.null,is_sync.eq.false,state.in.(new,requires_materialization,ready,scheduled,cancelling)'

    it('syncs only the analyses a wake-up names while their follow-up is due, and the stored requests, when a batch started within a tick', async () => {
      const { task } = await loadTaskWithFreshRunHolder()
      await runEmptyBatch(task)
      vi.setSystemTime(Date.now() + 29_000)

      const { mockClient, calls } = wokenPageOf([3])
      // The woken run's sync schedules a follow-up again.
      mockSyncAnalysisEffect.mockImplementationOnce(() => Effect.sync(() => ({ followUpAt: Date.now() + 5000 })))
      const result = await task.run({ name: 'galaxy:sync-analyses', payload: { analysisIds: [3, 5] }, context: {} })

      expect(result.result).toEqual({ synced: 1, failed: 0, skipped: 0, errors: [] })
      expect(calls.or).toContainEqual([BATCH_FIRST_GROUP])
      // Due by the follow-up's `next_sync_at`, never by a `null` there: an
      // analysis an intervening run synced has one, so a stale wake-up
      // syncs it no more. And due by a stored request whatever the
      // analysis (R9 of the !298 second review): the request's own wake-up
      // may have been folded into this run.
      expect(calls.or).toContainEqual([expect.stringMatching(/^sync_requested_at\.not\.is\.null,and\(id\.in\.\(3,5\),next_sync_at\.lte\.\d{4}-\d{2}-\d{2}T[^)]*\)$/)])
      // A batch started within the tick: the running analyses that asked
      // for nothing wait for the schedule (R1 of the !298 first review).
      expect(calls.or).not.toContainEqual([expect.stringContaining('next_sync_at.is.null')])
      expect(calls.in).toBeUndefined()
      expect(mockSyncAnalysisEffect).toHaveBeenCalledOnce()
      expect(mockSyncAnalysisEffect).toHaveBeenCalledWith(3, 'owner-3', mockClient, mockGalaxyLayer, defaultSyncConfig)

      // The chain stays on the analysis that keeps scheduling follow-ups.
      await vi.advanceTimersByTimeAsync(5100)
      expect(mockRunTask).toHaveBeenCalledWith('galaxy:sync-analyses', { payload: { analysisIds: [3] } })
    })

    it('takes the batch up when no batch started within a tick, so a tick folded into a woken run is made up', async () => {
      const { task } = await loadTaskWithFreshRunHolder()
      await runEmptyBatch(task)
      vi.setSystemTime(Date.now() + 30_000)

      const { calls } = wokenPageOf([3, 4])
      mockSyncAnalysisEffect.mockReturnValue(noFollowUp)
      const result = await task.run({ name: 'galaxy:sync-analyses', payload: { analysisIds: [3] }, context: {} })

      expect(result.result).toEqual({ synced: 2, failed: 0, skipped: 0, errors: [] })
      // The batch's own filter: the follow-ups are among its rows, as due
      // by their `next_sync_at`.
      expect(calls.or).toContainEqual([BATCH_FIRST_GROUP])
      expect(calls.or).toContainEqual([expect.stringMatching(/^sync_requested_at\.not\.is\.null,next_sync_at\.is\.null,next_sync_at\.lte\.\d{4}-\d{2}-\d{2}T/)])

      // That run was the batch's start: the next woken run within a tick
      // takes up its follow-ups and the stored requests alone.
      vi.setSystemTime(Date.now() + 5000)
      const next = wokenPageOf([])
      await task.run({ name: 'galaxy:sync-analyses', payload: { analysisIds: [3] }, context: {} })
      expect(next.calls.or).not.toContainEqual([expect.stringContaining('next_sync_at.is.null')])
    })

    it('wakes a catch-up run when a chain\'s last woken run ends with no batch started within a tick', async () => {
      // R14 of the !298 third review: the tick at 30 s fell inside this
      // run, so Nitro handed it the narrowed run, and no later woken run
      // would make it up.
      const { task } = await loadTaskWithFreshRunHolder()
      await runEmptyBatch(task)
      vi.setSystemTime(Date.now() + 25_000)

      wokenPageOf([3])
      mockSyncAnalysisEffect.mockImplementationOnce(() => Effect.sync(() => {
        vi.setSystemTime(Date.now() + 6000)
        return { followUpAt: null }
      }))
      await task.run({ name: 'galaxy:sync-analyses', payload: { analysisIds: [3] }, context: {} })

      await vi.advanceTimersByTimeAsync(0)
      // It names no analysis: the run it starts takes the batch up while
      // it is still overdue, and only the stored requests otherwise.
      expect(mockRunTask).toHaveBeenCalledOnce()
      expect(mockRunTask).toHaveBeenCalledWith('galaxy:sync-analyses', { payload: { analysisIds: [] } })
    })

    it('wakes no catch-up run when a chain\'s last woken run ends within a tick of the last batch', async () => {
      const { task } = await loadTaskWithFreshRunHolder()
      await runEmptyBatch(task)
      vi.setSystemTime(Date.now() + 20_000)

      wokenPageOf([3])
      mockSyncAnalysisEffect.mockImplementationOnce(() => Effect.sync(() => {
        vi.setSystemTime(Date.now() + 6000)
        return { followUpAt: null }
      }))
      await task.run({ name: 'galaxy:sync-analyses', payload: { analysisIds: [3] }, context: {} })

      await vi.advanceTimersByTimeAsync(60_000)
      expect(mockRunTask).not.toHaveBeenCalled()
    })

    it('wakes a catch-up run when a chain\'s last woken run swallows a tick less than 30 s after a batch it started off the grid', async () => {
      // R14 of the !298 fourth review: the batch at 31 s made up the tick
      // at 30 s, so the tick at 60 s came 29 s after it. A chain's last run
      // from 56 s to 60.5 s swallows that tick.
      const { task } = await loadTaskWithFreshRunHolder()
      await runEmptyBatch(task)
      vi.setSystemTime(TICK + 31_000)
      wokenPageOf([])
      await task.run({ name: 'galaxy:sync-analyses', payload: { analysisIds: [3] }, context: {} })
      vi.setSystemTime(TICK + 56_000)

      wokenPageOf([3])
      mockSyncAnalysisEffect.mockImplementationOnce(() => Effect.sync(() => {
        vi.setSystemTime(TICK + 60_500)
        return { followUpAt: null }
      }))
      await task.run({ name: 'galaxy:sync-analyses', payload: { analysisIds: [3] }, context: {} })

      await vi.advanceTimersByTimeAsync(0)
      expect(mockRunTask).toHaveBeenCalledOnce()
      expect(mockRunTask).toHaveBeenCalledWith('galaxy:sync-analyses', { payload: { analysisIds: [] } })
    })

    it('takes the batch up in a woken run less than 30 s after a batch it started off the grid, once the schedule fell due', async () => {
      const { task } = await loadTaskWithFreshRunHolder()
      await runEmptyBatch(task)
      vi.setSystemTime(TICK + 31_000)
      wokenPageOf([])
      await task.run({ name: 'galaxy:sync-analyses', payload: { analysisIds: [3] }, context: {} })
      vi.setSystemTime(TICK + 60_500)

      const { calls } = wokenPageOf([])
      await task.run({ name: 'galaxy:sync-analyses', payload: { analysisIds: [3] }, context: {} })

      expect(calls.or).toContainEqual([expect.stringMatching(/^sync_requested_at\.not\.is\.null,next_sync_at\.is\.null,next_sync_at\.lte\./)])
    })

    it('wakes a catch-up run when a chain\'s last woken run ends on the tick itself', async () => {
      // R17 of the !298 fourth review: the boundary.
      const { task } = await loadTaskWithFreshRunHolder()
      await runEmptyBatch(task)
      vi.setSystemTime(TICK + 25_000)

      wokenPageOf([3])
      mockSyncAnalysisEffect.mockImplementationOnce(() => Effect.sync(() => {
        vi.setSystemTime(TICK + 30_000)
        return { followUpAt: null }
      }))
      await task.run({ name: 'galaxy:sync-analyses', payload: { analysisIds: [3] }, context: {} })

      await vi.advanceTimersByTimeAsync(0)
      expect(mockRunTask).toHaveBeenCalledWith('galaxy:sync-analyses', { payload: { analysisIds: [] } })
    })

    it('wakes no catch-up run after a batch that outlasts a tick', async () => {
      // R15 of the !298 fourth review: the tick folded into a batch run is
      // the batch it would have run.
      const { task } = await loadTaskWithFreshRunHolder()
      pageOf([1])
      mockSyncAnalysisEffect.mockImplementationOnce(() => Effect.sync(() => {
        vi.setSystemTime(TICK + 40_000)
        return { followUpAt: null }
      }))
      await task.run({ name: 'galaxy:sync-analyses', payload: {}, context: {} })

      await vi.advanceTimersByTimeAsync(60_000)
      expect(mockRunTask).not.toHaveBeenCalled()
    })

    /** The filter of a woken run narrowed to analysis 1's follow-up and the stored requests. */
    const NARROWED_TO_ONE = /^sync_requested_at\.not\.is\.null,and\(id\.in\.\(1\),next_sync_at\.lte\./

    it('narrows the woken run of a follow-up set by a batch that outlasted a tick', async () => {
      // R18 of the !298 fifth review: the tick at 30 s was folded into a
      // batch run from 0 s to 34 s, which was the batch that tick would
      // have run. Taking the batch up again at 39 s would sync the batch
      // every ~40 s instead of the schedule's, for as long as analysis 1
      // keeps scheduling follow-ups.
      const { task } = await loadTaskWithFreshRunHolder()
      pageOf([1])
      mockSyncAnalysisEffect.mockImplementationOnce(() => Effect.sync(() => {
        vi.setSystemTime(TICK + 34_000)
        return { followUpAt: Date.now() + 5000 }
      }))
      await task.run({ name: 'galaxy:sync-analyses', payload: {}, context: {} })

      await vi.advanceTimersByTimeAsync(5100)
      expect(mockRunTask).toHaveBeenCalledOnce()
      expect(mockRunTask).toHaveBeenCalledWith('galaxy:sync-analyses', { payload: { analysisIds: [1] } })

      const { calls } = wokenPageOf([1])
      mockSyncAnalysisEffect.mockReturnValueOnce(noFollowUp)
      await task.run({ name: 'galaxy:sync-analyses', payload: { analysisIds: [1] }, context: {} })

      expect(calls.or).toContainEqual([expect.stringMatching(NARROWED_TO_ONE)])
      expect(calls.or).not.toContainEqual([expect.stringContaining('next_sync_at.is.null')])
      // And its chain ends with no catch-up: the batch covered the tick.
      await vi.advanceTimersByTimeAsync(0)
      expect(mockRunTask).toHaveBeenCalledOnce()
    })

    it('narrows the woken run of a follow-up set by a woken run that took the batch up and outlasted a tick', async () => {
      // R18 of the !298 fifth review, for a woken run that took the batch
      // up: from 35 s to 65 s, so the tick at 60 s was folded into it.
      const { task } = await loadTaskWithFreshRunHolder()
      await runEmptyBatch(task)
      vi.setSystemTime(TICK + 35_000)
      const batch = wokenPageOf([1])
      mockSyncAnalysisEffect.mockImplementationOnce(() => Effect.sync(() => {
        vi.setSystemTime(TICK + 65_000)
        return { followUpAt: Date.now() + 5000 }
      }))
      await task.run({ name: 'galaxy:sync-analyses', payload: { analysisIds: [1] }, context: {} })
      // It took the batch up: the tick at 30 s ran none.
      expect(batch.calls.or).toContainEqual([expect.stringMatching(/^sync_requested_at\.not\.is\.null,next_sync_at\.is\.null,next_sync_at\.lte\./)])

      await vi.advanceTimersByTimeAsync(5100)
      expect(mockRunTask).toHaveBeenCalledOnce()
      expect(mockRunTask).toHaveBeenCalledWith('galaxy:sync-analyses', { payload: { analysisIds: [1] } })

      const { calls } = wokenPageOf([1])
      mockSyncAnalysisEffect.mockReturnValueOnce(noFollowUp)
      await task.run({ name: 'galaxy:sync-analyses', payload: { analysisIds: [1] }, context: {} })

      expect(calls.or).toContainEqual([expect.stringMatching(NARROWED_TO_ONE)])
      expect(calls.or).not.toContainEqual([expect.stringContaining('next_sync_at.is.null')])
      await vi.advanceTimersByTimeAsync(0)
      expect(mockRunTask).toHaveBeenCalledOnce()
    })

    it('holds a follow-up\'s wake-up back until the catch-up run it was released with has settled', async () => {
      // R16 of the !298 fourth review: the catch-up's callback must answer
      // the woken run's promise too, or the two start runs at once (R10).
      let settleWoken!: () => void
      mockRunTask.mockImplementation(() => new Promise((resolve) => {
        settleWoken = () => resolve({ result: {} })
      }))
      const { task } = await loadTaskWithFreshRunHolder()
      await runEmptyBatch(task)
      vi.setSystemTime(TICK + 25_000)
      wokenPageOf([3])
      mockSyncAnalysisEffect.mockImplementationOnce(() => Effect.sync(() => {
        vi.setSystemTime(TICK + 31_000)
        return { followUpAt: null }
      }))
      // Its catch-up is armed, not fired: the timers have not moved.
      await task.run({ name: 'galaxy:sync-analyses', payload: { analysisIds: [3] }, context: {} })
      // A page request's run whose sync schedules a follow-up due at once.
      const { mockClient } = createMockSupabaseForTask({
        singleResult: { data: { id: 4, owner_id: 'owner-4' }, error: null },
      })
      mockCreateServiceRoleSupabaseClient.mockReturnValueOnce(Effect.succeed(mockClient))
      mockUseSyncGalaxyLayer.mockReturnValueOnce(mockGalaxyLayer)
      mockSyncAnalysisEffect.mockImplementationOnce(() => Effect.sync(() => ({ followUpAt: Date.now() })))
      await task.run({ name: 'galaxy:sync-analyses', payload: { analysisId: 4 }, context: {} })

      await vi.advanceTimersByTimeAsync(0)
      expect(mockRunTask).toHaveBeenCalledOnce()
      expect(mockRunTask).toHaveBeenCalledWith('galaxy:sync-analyses', { payload: { analysisIds: [] } })

      settleWoken()
      await vi.advanceTimersByTimeAsync(0)
      expect(mockRunTask).toHaveBeenCalledTimes(2)
    })

    it('wakes only the follow-up, no catch-up, when a narrowed run that swallows a tick keeps its chain going', async () => {
      // R19 of the !298 fifth review: the chain's next woken run makes the
      // tick up, so only a run that ends its chain wakes a catch-up.
      const { task } = await loadTaskWithFreshRunHolder()
      await runEmptyBatch(task)
      vi.setSystemTime(TICK + 25_000)

      wokenPageOf([3])
      mockSyncAnalysisEffect.mockImplementationOnce(() => Effect.sync(() => {
        vi.setSystemTime(TICK + 31_000)
        return { followUpAt: Date.now() + 5000 }
      }))
      await task.run({ name: 'galaxy:sync-analyses', payload: { analysisIds: [3] }, context: {} })

      await vi.advanceTimersByTimeAsync(0)
      expect(mockRunTask).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(5100)
      expect(mockRunTask).toHaveBeenCalledOnce()
      expect(mockRunTask).toHaveBeenCalledWith('galaxy:sync-analyses', { payload: { analysisIds: [3] } })
    })

    it('takes up only the stored requests for a wake-up whose analysisIds is not a list', async () => {
      // R21 of the !298 fifth review: a payload by hand, such as one sent
      // through Nitro's task endpoint, never widens to the batch.
      const { task } = await loadTaskWithFreshRunHolder()
      await runEmptyBatch(task)

      const { calls } = wokenPageOf([])
      await task.run({ name: 'galaxy:sync-analyses', payload: { analysisIds: 3 }, context: {} })

      expect(calls.or).toContainEqual(['sync_requested_at.not.is.null'])
      expect(calls.or).not.toContainEqual([expect.stringContaining('next_sync_at.is.null')])
    })

    it('names every analysis that set a follow-up, whatever order their follow-ups came in', async () => {
      // R22 of the !298 fifth review: concurrent syncs finish out of order.
      pageOf([1, 2])
      mockSyncAnalysisEffect
        .mockImplementationOnce(() => Effect.sync(() => ({ followUpAt: Date.now() + 7000 })))
        .mockImplementationOnce(() => Effect.sync(() => ({ followUpAt: Date.now() + 5000 })))

      const { task } = await loadTaskWithFreshRunHolder()
      await task.run({ name: 'galaxy:sync-analyses', payload: {}, context: {} })

      await vi.advanceTimersByTimeAsync(7100)
      expect(mockRunTask).toHaveBeenCalledOnce()
      expect(mockRunTask).toHaveBeenCalledWith('galaxy:sync-analyses', { payload: { analysisIds: [1, 2] } })
    })

    it('wakes no catch-up after a page request\'s run, even with the batch overdue', async () => {
      // R23 of the !298 sixth review: only a narrowed run ends a chain; a
      // page request's run right after a restart, before any tick, must
      // not start a whole batch.
      const { mockClient } = createMockSupabaseForTask({
        singleResult: { data: { id: 4, owner_id: 'owner-4' }, error: null },
      })
      mockCreateServiceRoleSupabaseClient.mockReturnValueOnce(Effect.succeed(mockClient))
      mockUseSyncGalaxyLayer.mockReturnValueOnce(mockGalaxyLayer)
      mockSyncAnalysisEffect.mockReturnValueOnce(noFollowUp)
      const { task } = await loadTaskWithFreshRunHolder()

      await task.run({ name: 'galaxy:sync-analyses', payload: { analysisId: 4 }, context: {} })

      await vi.advanceTimersByTimeAsync(60_000)
      expect(mockRunTask).not.toHaveBeenCalled()
    })

    /**
     * A tick's batch whose first page syncs analysis 1, which schedules a
     * follow-up, and whose second page crashes the run: a page error with
     * no message is a defect, not a failure the run folds (hence the cast).
     */
    function crashingBatchPages(advanceTo: number) {
      const fullPage = Array.from({ length: defaultSyncConfig.batchSize }, (_, i) => ({ id: i + 1, owner_id: `owner-${i + 1}` }))
      const { mockClient } = createMockSupabaseForTask({
        pageResults: [{ data: fullPage, error: null }, { data: null, error: {} as { message: string } }],
      })
      mockCreateServiceRoleSupabaseClient.mockReturnValueOnce(Effect.succeed(mockClient))
      mockUseSyncGalaxyLayer.mockReturnValueOnce(mockGalaxyLayer)
      mockSyncAnalysisEffect
        .mockImplementationOnce(() => Effect.sync(() => {
          vi.setSystemTime(advanceTo)
          return { followUpAt: Date.now() + 5000 }
        }))
        .mockReturnValue(noFollowUp)
    }

    it('counts a crashed batch only up to its start, so a tick folded into it is made up', async () => {
      // R24 of the !298 sixth review: the crashed batch may not have
      // reached the analyses the tick at 30 s would have synced.
      const { task } = await loadTaskWithFreshRunHolder()
      crashingBatchPages(TICK + 31_000)
      await expect(task.run({ name: 'galaxy:sync-analyses', payload: {}, context: {} })).rejects.toThrow()

      vi.setSystemTime(TICK + 36_100)
      const { calls } = wokenPageOf([])
      await task.run({ name: 'galaxy:sync-analyses', payload: { analysisIds: [1] }, context: {} })

      expect(calls.or).toContainEqual([expect.stringMatching(/^sync_requested_at\.not\.is\.null,next_sync_at\.is\.null,next_sync_at\.lte\./)])
    })

    it('counts a crashed batch up to its start, so it still covers the tick that started it', async () => {
      // R24 of the !298 sixth review: the crashed batch did run for its own
      // tick, so the next woken run within that tick is narrowed.
      const { task } = await loadTaskWithFreshRunHolder()
      await runEmptyBatch(task)
      vi.setSystemTime(TICK + 30_000)
      crashingBatchPages(TICK + 32_000)
      await expect(task.run({ name: 'galaxy:sync-analyses', payload: {}, context: {} })).rejects.toThrow()

      vi.setSystemTime(TICK + 37_100)
      const { calls } = wokenPageOf([])
      await task.run({ name: 'galaxy:sync-analyses', payload: { analysisIds: [1] }, context: {} })

      expect(calls.or).not.toContainEqual([expect.stringContaining('next_sync_at.is.null')])
    })

    it('takes the batch up when no batch has started since the server did', async () => {
      const { task } = await loadTaskWithFreshRunHolder()

      const { calls } = wokenPageOf([])
      await task.run({ name: 'galaxy:sync-analyses', payload: { analysisIds: [3] }, context: {} })

      expect(calls.or).toContainEqual([expect.stringMatching(/^sync_requested_at\.not\.is\.null,next_sync_at\.is\.null,next_sync_at\.lte\./)])
    })

    it('takes up only the stored requests for a wake-up that names no usable analysis', async () => {
      const { task } = await loadTaskWithFreshRunHolder()
      await runEmptyBatch(task)

      const { calls } = wokenPageOf([])
      const result = await task.run({ name: 'galaxy:sync-analyses', payload: { analysisIds: ['1', 0, -2, 1.5, null] }, context: {} })

      // A payload is untyped: one that names nothing usable never widens
      // to the batch on its own.
      expect(result.result).toEqual({ synced: 0, failed: 0, skipped: 0, errors: [] })
      expect(calls.or).toContainEqual([BATCH_FIRST_GROUP])
      expect(calls.or).toContainEqual(['sync_requested_at.not.is.null'])
      expect(mockSyncAnalysisEffect).not.toHaveBeenCalled()
    })
  })

  it('refuses a run that starts once the server is closing', async () => {
    const { interruptTaskRuns, task } = await loadTaskWithFreshRunHolder()
    const { galaxyEventsState } = await import('../../../../src/runtime/server/utils/galaxyEventsState')
    galaxyEventsState.status = 'connected'
    galaxyEventsState.countRequests(2)
    // The close already ran: the holder refuses everything that registers.
    await interruptTaskRuns(1000)
    const result = await task.run({ name: 'galaxy:sync-analyses', payload: {}, context: {} })
    galaxyEventsState.status = 'off'

    expect(result.result).toEqual({
      synced: 0,
      failed: 0,
      skipped: 0,
      errors: [{ analysisId: null, message: expect.stringContaining('Refusing to run: the server is closing') }],
    })
    expect(mockCreateServiceRoleSupabaseClient).not.toHaveBeenCalled()
    expect(mockSyncAnalysisEffect).not.toHaveBeenCalled()
    // A refused run says where Galaxy events stand, and takes the count, so
    // it does not leak into the next run's (R3 of !301).
    expect(mockCreateRequestLogger.mock.results[0]!.value.emit).toHaveBeenCalledWith(expect.objectContaining({
      status: 500,
      galaxyEvents: 'connected',
      galaxyEventRequests: 2,
    }))
  })
})
