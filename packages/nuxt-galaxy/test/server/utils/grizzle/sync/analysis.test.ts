import type { SupabaseClient } from '@supabase/supabase-js'
import type { Database } from '../../../../../src/runtime/types/database'
import * as bt from 'blendtype'
import { Cause, Effect, Exit, Fiber, Layer } from 'effect'
import { TestClock } from 'effect/testing'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { galaxyEventsState } from '../../../../../src/runtime/server/utils/galaxyEventsState'
import { syncInputDatasetsEffect, SyncInputError } from '../../../../../src/runtime/server/utils/grizzle/sync/input'
import { syncJobEffect, SyncJobError } from '../../../../../src/runtime/server/utils/grizzle/sync/job'
import {
  acquireSyncLock,
  releaseSyncLock,
  SyncLockHeld,
} from '../../../../../src/runtime/server/utils/grizzle/sync/lock'
import { syncOutputDatasetEffect } from '../../../../../src/runtime/server/utils/grizzle/sync/output'
import { createFailingGalaxyLayer, createLogCaptureLayer, createMockGalaxyLayer, createRecordingRoutedGalaxyLayer, createRoutedGalaxyLayer } from '../../../fixtures'

// Sibling helpers are imported from the implementation under test.
const { syncAnalysisEffect, SyncAnalysisError } = await import(
  '../../../../../src/runtime/server/utils/grizzle/sync/analysis',
)

// The two lock round trips are doubled; the error classes stay real, since
// what the task and the pipeline read off a refused lock is their type.
vi.mock('../../../../../src/runtime/server/utils/grizzle/sync/lock', async importOriginal => ({
  ...await importOriginal<typeof import('../../../../../src/runtime/server/utils/grizzle/sync/lock')>(),
  acquireSyncLock: vi.fn<typeof acquireSyncLock>(),
  releaseSyncLock: vi.fn<typeof releaseSyncLock>(),
}))

// Only the Galaxy round trip is doubled. `selectRecordedJobsEffect` and
// `isRecordedJobCurrent` stay real, because what they read off the Supabase
// double is exactly what these tests are about.
vi.mock('../../../../../src/runtime/server/utils/grizzle/sync/job', async importOriginal => ({
  ...await importOriginal<typeof import('../../../../../src/runtime/server/utils/grizzle/sync/job')>(),
  syncJobEffect: vi.fn<typeof syncJobEffect>(),
}))

vi.mock('../../../../../src/runtime/server/utils/grizzle/sync/input', async importOriginal => ({
  ...await importOriginal<typeof import('../../../../../src/runtime/server/utils/grizzle/sync/input')>(),
  syncInputDatasetsEffect: vi.fn<typeof syncInputDatasetsEffect>(),
}))

vi.mock('../../../../../src/runtime/server/utils/grizzle/sync/output', async importOriginal => ({
  ...await importOriginal<typeof import('../../../../../src/runtime/server/utils/grizzle/sync/output')>(),
  syncOutputDatasetEffect: vi.fn<typeof syncOutputDatasetEffect>(),
}))

interface MockSupabaseConfig {
  analysisSelectResult?: { data: unknown, error: unknown }
  jobsStderrResult?: { data: unknown, error: unknown }
  /** The job rows a previous sync recorded, as `selectRecordedJobsEffect` reads them. */
  recordedJobsResult?: { data: unknown, error: unknown }
  updateResult?: { data: unknown, error: unknown }
  /** The answer to the request clear alone (#237), whose payload is only `sync_requested_at`. */
  clearUpdateResult?: { data: unknown, error: unknown }
  /** The answer to the synced mark alone (#262), whose payload is only `is_sync: true`. */
  markUpdateResult?: { data: unknown, error: unknown }
}

/** Arguments of every call the Supabase double saw, keyed by chain method. */
type RecordedCalls = Record<string, unknown[][]>

/**
 * The argument lists recorded for `method`. Throws rather than letting an
 * absent method surface as `undefined.find is not a function`.
 */
function callsTo(calls: RecordedCalls, method: string): unknown[][] {
  const recorded = calls[method]
  if (!recorded)
    throw new Error(`the Supabase double recorded no \`${method}\` call`)
  return recorded
}

function createMockSupabase(config: MockSupabaseConfig = {}): SupabaseClient<Database> & { __calls: RecordedCalls } {
  const calls: RecordedCalls = {}
  let currentTable: string | null = null
  let currentAction: 'select' | 'update' | 'insert' | null = null
  let currentColumns: string | null = null
  let currentUpdateResult: { data: unknown, error: unknown } | undefined
  let chain: Record<string, unknown>

  const recordCall = (method: string, ...args: unknown[]) => {
    (calls[method] ??= []).push(args)
    return chain
  }

  const resolveResult = () => {
    if (currentAction === 'select' && currentTable === 'analyses')
      return config.analysisSelectResult ?? { data: null, error: null }
    if (currentAction === 'select' && currentTable === 'jobs') {
      // Two queries read `jobs`: the stderr of the analysis's first failed
      // job, and every recorded row of the analysis. Only the columns tell
      // them apart, so a third one is named here or it silently reads as an
      // analysis with no recorded job.
      if (currentColumns === 'stderr')
        return config.jobsStderrResult ?? { data: null, error: null }
      if (currentColumns === 'id, galaxy_id, state, update_time')
        return config.recordedJobsResult ?? { data: [], error: null }
      throw new Error(`the Supabase double has no answer for \`jobs.select('${currentColumns}')\``)
    }
    if (currentAction === 'update')
      return currentUpdateResult ?? { data: null, error: null }
    return { data: null, error: null }
  }

  chain = {
    schema: vi.fn(() => chain),
    from: vi.fn((table: string) => {
      currentTable = table
      return recordCall('from', table)
    }),
    select: vi.fn((columns: string) => {
      currentAction = 'select'
      currentColumns = columns
      return recordCall('select', columns)
    }),
    update: vi.fn((payload: unknown) => {
      currentAction = 'update'
      // Two writes are told apart by their one key: the request clear
      // (#237) writes only `sync_requested_at`, the synced mark (#262) only
      // `is_sync`. Every other sync-state write takes `updateResult`.
      const keys = typeof payload === 'object' && payload !== null ? Object.keys(payload) : []
      const onlyKey = keys.length === 1 ? keys[0] : undefined
      currentUpdateResult = onlyKey === 'sync_requested_at'
        ? config.clearUpdateResult
        : onlyKey === 'is_sync'
          ? config.markUpdateResult
          : config.updateResult
      return recordCall('update', payload)
    }),
    insert: vi.fn((payload: unknown) => {
      currentAction = 'insert'
      return recordCall('insert', payload)
    }),
    eq: vi.fn((column: string, value: unknown) => recordCall('eq', column, value)),
    lte: vi.fn((column: string, value: unknown) => recordCall('lte', column, value)),
    not: vi.fn((_column: string, _operator: string, _value: unknown) => chain),
    neq: vi.fn((_column: string, _value: unknown) => chain),
    order: vi.fn((_column: string, _options?: unknown) => chain),
    limit: vi.fn((_count: number) => chain),
    maybeSingle: vi.fn(() => Promise.resolve(resolveResult())),
    single: vi.fn(() => Promise.resolve(resolveResult())),
    then: vi.fn((resolve: (value: unknown) => unknown) => Promise.resolve(resolve(resolveResult()))),
  }

  return {
    schema: vi.fn(() => chain),
    from: vi.fn(() => chain),
    auth: {
      getUser: vi.fn(() => Promise.resolve({ data: { user: null }, error: null })),
      getSession: vi.fn(() => Promise.resolve({ data: { session: null }, error: null })),
    },
    storage: {
      from: vi.fn(() => ({
        upload: vi.fn(() => Promise.resolve({ data: { id: 'storage-id', path: 'path/to/file' }, error: null })),
      })),
    },
    __calls: calls,
  } as unknown as SupabaseClient<Database> & { __calls: RecordedCalls }
}

const ownerId = 'owner-uuid-1'
const analysisId = 1
const historyId = 10
const galaxyInvocationId = 'galaxy-invocation-1'

// The lock's `locked_at`, from the database's clock, as the default mock
// answers it: the raw PostgREST string, microseconds included (#238), from
// an instant before every test's run, so a request stored during the sync
// (always later) survives the clear, while a request the rows bring from
// the fixture (before it) is spent.
const LOCKED_AT = '2026-11-09T09:15:29.123456+00:00'

const defaultSyncConfig = {
  lockTtlSeconds: 420,
  batchSize: 20,
  concurrency: 4,
  analysisTimeoutSeconds: 300,
  backoffMaxSeconds: 600,
  safetyNetSeconds: 300,
}

function createRetryingGalaxyLayer(responses: (bt.GalaxyInvocation | Error)[]) {
  let callCount = 0
  const sentAt: number[] = []
  return {
    layer: Layer.effect(
      bt.GalaxyFetch,
      Effect.sync(() =>
        (async () => {
          sentAt.push(Date.now())
          const response = responses[callCount++] ?? responses[responses.length - 1]
          if (response instanceof Error)
            throw response
          return response
        }) as unknown as bt.GalaxyFetch['Service'],
      ),
    ),
    getCount: () => callCount,
  }
}

const baseAnalysisRow = {
  id: analysisId,
  state: 'scheduled' as bt.InvocationState,
  galaxy_id: galaxyInvocationId,
  history_id: historyId,
  owner_id: ownerId,
  sync_attempts: 0,
}

describe('syncAnalysisEffect', () => {
  const scheduledInvocation: bt.GalaxyInvocation = {
    model_class: 'WorkflowInvocation',
    id: galaxyInvocationId,
    state: 'scheduled',
    update_time: '2024-01-01T00:00:00.000Z',
    create_time: '2024-01-01T00:00:00.000Z',
    workflow_id: 'galaxy-workflow-1',
    history_id: 'galaxy-history-1',
    uuid: 'invocation-uuid-1',
    steps: [],
  }

  // The Institut Pasteur maintenance page, as analyses 2235–2238 came to
  // hold it (#260): ofetch parses an HTML body into a string, which the sync
  // accepted as the invocation and wrote into `analyses.invocation` — with
  // `state` undefined, which the JSON body dropped. Multi-line, and longer
  // collapsed than the snippet keeps (R2 of the !262 review): the real page
  // was 1187 characters over many lines, and a bound or a collapse that
  // silently disappeared must fail here, not survive a shorter stand-in.
  const MAINTENANCE_PAGE = `<!DOCTYPE HTML PUBLIC "-//W3C//DTD HTML 4.01 Transitional//EN">
<html>
  <head>
    <title>Service interrompu pour maintenance</title>
  </head>
  <body>
    <h1>Maintenance</h1>
    <p>Le service sera de retour dans quelques minutes.</p>
    <p>Merci de votre patience.</p>
  </body>
</html>`

  beforeEach(() => {
    // The lock answers `locked_at`, from the database's clock — an instant
    // before the sync runs, so any request the tests store during it is
    // later and survives the clear.
    vi.mocked(acquireSyncLock).mockReturnValue(Effect.succeed(LOCKED_AT))
    vi.mocked(releaseSyncLock).mockReturnValue(Effect.void)
    vi.mocked(syncJobEffect).mockReturnValue(Effect.succeed(42))
    vi.mocked(syncOutputDatasetEffect).mockReturnValue(Effect.void)
    vi.mocked(syncInputDatasetsEffect).mockReturnValue(Effect.void)
  })

  // Shared by every describe below: a mapped step, a subworkflow step and an
  // ordinary one differ only in what Galaxy hangs off the same step shape.

  function step(overrides: Partial<bt.GalaxyInvocationStep> = {}): bt.GalaxyInvocationStep {
    return {
      model_class: 'WorkflowInvocationStep',
      id: 'step-1',
      update_time: '2024-01-01T00:00:00.000Z',
      job_id: null,
      workflow_step_id: 'ws-1',
      subworkflow_invocation_id: null,
      state: 'scheduled',
      order_index: 1,
      workflow_step_label: 'a step',
      workflow_step_uuid: 'wsu-1',
      ...overrides,
    }
  }

  function job(id: string): bt.GalaxyInvocationStepJob {
    return { model_class: 'Job', id, state: 'ok' as bt.JobState }
  }

  function invocationWith(steps: bt.GalaxyInvocationStep[]): bt.GalaxyInvocation {
    return { ...scheduledInvocation, state: 'completed', steps }
  }

  /** The `(galaxy job id, step id)` pairs `syncJobEffect` was asked to write. */
  function syncedJobs(): [string, number][] {
    return vi.mocked(syncJobEffect).mock.calls.map(call => [call[0], call[1]])
  }

  const galaxyUpdateTime = '2024-05-06T07:08:09.123456'
  const recordedUpdateTime = '2024-05-06T07:08:09.123+00:00'

  /** A job as the step's own `jobs` array carries it on 22.05: no `tool_id`. */
  function reportedJob(
    galaxyJobId: string,
    overrides: Partial<bt.GalaxyInvocationStepJob> = {},
  ): bt.GalaxyInvocationStepJob {
    return {
      model_class: 'Job',
      id: galaxyJobId,
      state: 'ok' as bt.JobState,
      update_time: galaxyUpdateTime,
      ...overrides,
    }
  }

  /** The row a previous sync wrote for that job, as Postgres hands it back. */
  function recordedRow(
    id: number,
    galaxyJobId: string,
    overrides: Record<string, unknown> = {},
  ) {
    return {
      id,
      galaxy_id: galaxyJobId,
      state: 'ok',
      update_time: recordedUpdateTime,
      ...overrides,
    }
  }

  it('fails with SyncLockHeld when the lock is held elsewhere, releasing nothing', async () => {
    vi.mocked(acquireSyncLock).mockReturnValue(Effect.succeed(null))
    const supabase = createMockSupabase()
    const layer = createMockGalaxyLayer(scheduledInvocation)
    const messages: string[] = []

    const result = await Effect.runPromise(
      syncAnalysisEffect(analysisId, ownerId, supabase, layer, defaultSyncConfig).pipe(
        Effect.exit,
        Effect.provide(createLogCaptureLayer(messages)),
      ),
    )

    expect(Exit.isFailure(result)).toBe(true)
    const failure = Exit.match(result, {
      onFailure: cause => Cause.squash(cause),
      onSuccess: () => new Error('the attempt unexpectedly succeeded'),
    })
    expect(failure).toBeInstanceOf(SyncLockHeld)

    expect(acquireSyncLock).toHaveBeenCalledWith(supabase, analysisId, 420)
    expect(releaseSyncLock).not.toHaveBeenCalled()
    expect(supabase.__calls.from).toBeUndefined()

    // The skip is logged, naming the analysis (R8 of the !255 first
    // review): a held lock is the one reason an analysis goes untouched
    // without a failure, and the sync contract's audit trail asks evlog
    // to be able to tell which analysis it was.
    expect(messages.join('\n')).toContain('sync lock held, skipping analysis')
    expect(messages.join('\n')).toContain(`"analysisId":"${analysisId}"`)
  })

  it('updates analysis state from Galaxy invocation', async () => {
    const supabase = createMockSupabase({
      analysisSelectResult: { data: baseAnalysisRow, error: null },
    })
    const layer = createMockGalaxyLayer(scheduledInvocation)

    await Effect.runPromise(syncAnalysisEffect(analysisId, ownerId, supabase, layer, defaultSyncConfig))

    const { __calls: calls } = supabase
    expect(calls.from).toContainEqual(['analyses'])
    expect(calls.select).toContainEqual(['id, state, galaxy_id, history_id, owner_id, sync_attempts'])
    expect(calls.update).toContainEqual([
      {
        state: 'scheduled',
        invocation: scheduledInvocation,
        is_sync: false,
        stderr: null,
        sync_attempts: 0,
        last_sync_error_at: null,
        next_sync_at: null,
      },
    ])
    expect(calls.eq).toContainEqual(['id', analysisId])

    // history updated to running while invocation is non-terminal
    expect(calls.from).toContainEqual(['histories'])
    const historyUpdateCall = callsTo(calls, 'update').find((call) => {
      const payload = call[0] as Record<string, unknown>
      return payload && payload.state === 'running'
    })
    expect(historyUpdateCall).toEqual([{ state: 'running', is_sync: false }])
    // An analysis that has not ended is never marked synced (#262)
    expect(calls.update).not.toContainEqual([{ is_sync: true }])

    // monitoring should not be touched for non-terminal state
    expect(calls.from).not.toContainEqual(['analysis_monitoring'])
    expect(releaseSyncLock).toHaveBeenCalledWith(supabase, analysisId, LOCKED_AT)
  })

  it('syncs jobs and output datasets for each invocation step', async () => {
    const completedInvocation: bt.GalaxyInvocation = {
      ...scheduledInvocation,
      state: 'completed',
      steps: [
        {
          model_class: 'WorkflowInvocationStep',
          id: 'step-1',
          update_time: '2024-01-01T00:00:00.000Z',
          job_id: 'galaxy-job-1',
          workflow_step_id: 'ws-1',
          subworkflow_invocation_id: null,
          state: 'scheduled',
          order_index: 0,
          workflow_step_label: 'step-one',
          workflow_step_uuid: 'wsu-1',
        },
        {
          model_class: 'WorkflowInvocationStep',
          id: 'step-2',
          update_time: '2024-01-01T00:00:00.000Z',
          job_id: 'galaxy-job-2',
          workflow_step_id: 'ws-2',
          subworkflow_invocation_id: null,
          state: 'scheduled',
          order_index: 1,
          workflow_step_label: 'step-two',
          workflow_step_uuid: 'wsu-2',
        },
      ],
      outputs: {
        out1: { id: 'dataset-1', src: 'hda', label: 'out1', workflow_step_id: 'ws-1' },
        out2: { id: 'dataset-2', src: 'hda', label: 'out2', workflow_step_id: 'ws-2' },
      },
    }

    vi.mocked(syncJobEffect)
      .mockReturnValueOnce(Effect.succeed(100))
      .mockReturnValueOnce(Effect.succeed(101))

    const supabase = createMockSupabase({
      analysisSelectResult: { data: baseAnalysisRow, error: null },
    })
    const layer = createMockGalaxyLayer(completedInvocation)

    await Effect.runPromise(syncAnalysisEffect(analysisId, ownerId, supabase, layer, defaultSyncConfig))

    expect(syncJobEffect).toHaveBeenCalledWith('galaxy-job-1', 0, analysisId, ownerId, supabase, layer)
    expect(syncJobEffect).toHaveBeenCalledWith('galaxy-job-2', 1, analysisId, ownerId, supabase, layer)
    expect(syncOutputDatasetEffect).toHaveBeenCalledWith('dataset-1', analysisId, historyId, 100, ownerId, supabase, layer)
    expect(syncOutputDatasetEffect).toHaveBeenCalledWith('dataset-2', analysisId, historyId, 101, ownerId, supabase, layer)

    const { __calls: calls } = supabase
    expect(calls.update).toContainEqual([{
      state: 'completed',
      invocation: completedInvocation,
      is_sync: false,
      stderr: null,
      sync_attempts: 0,
      last_sync_error_at: null,
      next_sync_at: null,
    }])
    // The ended analysis is marked synced by the attempt's last sync-state
    // write, after the history's (#262): an attempt stopped anywhere
    // before it — a failure, a crash, the shutdown — leaves the row
    // unsynced, and the next run takes it up again. The request clear
    // (#237) follows, once the attempt has succeeded.
    expect(callsTo(calls, 'update').slice(-3)).toEqual([
      [{ state: 'ok', is_sync: true }],
      [{ is_sync: true }],
      [{ sync_requested_at: null }],
    ])
    expect(callsTo(calls, 'from').slice(-3)).toEqual([['histories'], ['analyses'], ['analyses']])
  })

  describe('the input datasets (#291)', () => {
    const oneJobInvocation = (): bt.GalaxyInvocation => invocationWith([step({ job_id: 'galaxy-job-1' })])

    it('brings them up to date in the analysis\'s history, before any job', async () => {
      vi.mocked(syncInputDatasetsEffect).mockClear()
      vi.mocked(syncJobEffect).mockClear()
      const supabase = createMockSupabase({ analysisSelectResult: { data: baseAnalysisRow, error: null } })
      const layer = createMockGalaxyLayer(oneJobInvocation())

      await Effect.runPromise(syncAnalysisEffect(analysisId, ownerId, supabase, layer, defaultSyncConfig))

      expect(syncInputDatasetsEffect).toHaveBeenCalledExactlyOnceWith(analysisId, historyId, supabase, layer)
      expect(vi.mocked(syncInputDatasetsEffect).mock.invocationCallOrder[0])
        .toBeLessThan(vi.mocked(syncJobEffect).mock.invocationCallOrder[0]!)
    })

    it('fails the attempt when they cannot be brought up to date, writing no job and saving a backoff', async () => {
      vi.mocked(syncJobEffect).mockClear()
      vi.mocked(syncInputDatasetsEffect).mockReturnValue(Effect.fail(new SyncInputError({ message: 'Failed to fetch input dataset from Galaxy: down' })))
      const supabase = createMockSupabase({ analysisSelectResult: { data: baseAnalysisRow, error: null } })
      const layer = createMockGalaxyLayer(oneJobInvocation())

      const exit = await Effect.runPromise(syncAnalysisEffect(analysisId, ownerId, supabase, layer, defaultSyncConfig).pipe(Effect.exit))

      expect(Exit.isFailure(exit)).toBe(true)
      expect(syncJobEffect).not.toHaveBeenCalled()
      expect(supabase.__calls.update).toContainEqual([expect.objectContaining({ sync_attempts: 1 })])
      expect(supabase.__calls.update).not.toContainEqual([{ is_sync: true }])
    })
  })

  describe('a step that maps over a collection', () => {
    // The outer `beforeEach` re-arms the doubles but keeps their call log, and
    // every assertion here reads that log.
    beforeEach(() => {
      vi.mocked(syncJobEffect).mockClear()
      vi.mocked(syncOutputDatasetEffect).mockClear()
    })

    /**
     * What Galaxy returns for a mapped step: no `job_id`, and every job of
     * the implicit collection under `jobs`, all at the one `order_index`.
     */
    function mappedStep(galaxyJobIds: string[]): bt.GalaxyInvocationStep {
      return step({
        id: 'step-mapped',
        workflow_step_id: 'ws-mapped',
        order_index: 3,
        workflow_step_label: 'map over inputs',
        jobs: galaxyJobIds.map(job),
      })
    }

    it('asks Galaxy for step details, without which a mapped step reports no jobs', async () => {
      const { layer, requests } = createRecordingRoutedGalaxyLayer({
        'api/invocations/': invocationWith([]),
      })
      const supabase = createMockSupabase({
        analysisSelectResult: { data: baseAnalysisRow, error: null },
      })

      await Effect.runPromise(syncAnalysisEffect(analysisId, ownerId, supabase, layer, defaultSyncConfig))

      expect(requests[0]?.query).toEqual({ step_details: true })
    })

    it('records one job row per element, all at the step order_index', async () => {
      const supabase = createMockSupabase({
        analysisSelectResult: { data: baseAnalysisRow, error: null },
      })
      const layer = createMockGalaxyLayer(
        invocationWith([mappedStep(['job-a', 'job-b', 'job-c'])]),
      )

      await Effect.runPromise(syncAnalysisEffect(analysisId, ownerId, supabase, layer, defaultSyncConfig))

      expect(syncedJobs()).toEqual([
        ['job-a', 3],
        ['job-b', 3],
        ['job-c', 3],
      ])
    })

    it('records the one job of an unmapped step exactly once, not once per source', async () => {
      const supabase = createMockSupabase({
        analysisSelectResult: { data: baseAnalysisRow, error: null },
      })
      // Galaxy reports an ordinary step's job in both places. Reading both
      // would write the same galaxy id twice, which `jobs.galaxy_id` refuses.
      const layer = createMockGalaxyLayer(invocationWith([
        step({ job_id: 'galaxy-job-1', jobs: [job('galaxy-job-1')] }),
      ]))

      await Effect.runPromise(syncAnalysisEffect(analysisId, ownerId, supabase, layer, defaultSyncConfig))

      expect(syncedJobs()).toEqual([['galaxy-job-1', 1]])
    })

    it('falls back to job_id when a step carries no jobs array', async () => {
      const supabase = createMockSupabase({
        analysisSelectResult: { data: baseAnalysisRow, error: null },
      })
      const layer = createMockGalaxyLayer(invocationWith([
        step({ job_id: 'galaxy-job-1', order_index: 2 }),
      ]))

      await Effect.runPromise(syncAnalysisEffect(analysisId, ownerId, supabase, layer, defaultSyncConfig))

      expect(syncedJobs()).toEqual([['galaxy-job-1', 2]])
    })

    it('falls back to job_id when the jobs array is empty, rather than dropping the job', async () => {
      const supabase = createMockSupabase({
        analysisSelectResult: { data: baseAnalysisRow, error: null },
      })
      const layer = createMockGalaxyLayer(invocationWith([
        step({ job_id: 'galaxy-job-1', jobs: [], order_index: 2 }),
      ]))

      await Effect.runPromise(syncAnalysisEffect(analysisId, ownerId, supabase, layer, defaultSyncConfig))

      expect(syncedJobs()).toEqual([['galaxy-job-1', 2]])
    })

    it('records nothing for a step that ran no job', async () => {
      const supabase = createMockSupabase({
        analysisSelectResult: { data: baseAnalysisRow, error: null },
      })
      const layer = createMockGalaxyLayer(invocationWith([
        step({ id: 'step-0', workflow_step_id: 'ws-0', order_index: 0, jobs: [] }),
      ]))

      await Effect.runPromise(syncAnalysisEffect(analysisId, ownerId, supabase, layer, defaultSyncConfig))

      expect(syncJobEffect).not.toHaveBeenCalled()
    })

    it('leaves a mapped step out of the output-dataset sync, which takes one job', async () => {
      const supabase = createMockSupabase({
        analysisSelectResult: { data: baseAnalysisRow, error: null },
      })
      const layer = createMockGalaxyLayer({
        ...invocationWith([mappedStep(['job-a', 'job-b'])]),
        outputs: {
          out1: { id: 'dataset-1', src: 'hda', label: 'out1', workflow_step_id: 'ws-mapped' },
        },
      })

      await Effect.runPromise(syncAnalysisEffect(analysisId, ownerId, supabase, layer, defaultSyncConfig))

      expect(syncJobEffect).toHaveBeenCalledTimes(2)
      expect(syncOutputDatasetEffect).not.toHaveBeenCalled()
    })

    describe('re-syncing jobs the invocation reports unchanged', () => {
      // The sync polls until the invocation is terminal, so a mapped step over
      // thirty inputs asked Galaxy for the same thirty jobs every poll (#106).
      // `step_details=true` already reports each job's state and update time,
      // which is enough to tell an unchanged job from a changed one.
      function mappedStepReporting(galaxyJobIds: string[]): bt.GalaxyInvocationStep {
        return step({
          id: 'step-mapped',
          workflow_step_id: 'ws-mapped',
          order_index: 3,
          workflow_step_label: 'map over inputs',
          jobs: galaxyJobIds.map(id => reportedJob(id)),
        })
      }

      const threeUnchanged = [
        recordedRow(201, 'job-a'),
        recordedRow(202, 'job-b'),
        recordedRow(203, 'job-c'),
      ]

      it('fetches no job of a mapped step whose every element is unchanged', async () => {
        const supabase = createMockSupabase({
          analysisSelectResult: { data: baseAnalysisRow, error: null },
          recordedJobsResult: { data: threeUnchanged, error: null },
        })
        const layer = createMockGalaxyLayer(
          invocationWith([mappedStepReporting(['job-a', 'job-b', 'job-c'])]),
        )

        await Effect.runPromise(syncAnalysisEffect(analysisId, ownerId, supabase, layer, defaultSyncConfig))

        expect(syncJobEffect).not.toHaveBeenCalled()
      })

      it('fetches the one job whose state moved on', async () => {
        const supabase = createMockSupabase({
          analysisSelectResult: { data: baseAnalysisRow, error: null },
          recordedJobsResult: {
            data: [
              recordedRow(201, 'job-a'),
              recordedRow(202, 'job-b', { state: 'running' }),
              recordedRow(203, 'job-c'),
            ],
            error: null,
          },
        })
        const layer = createMockGalaxyLayer(
          invocationWith([mappedStepReporting(['job-a', 'job-b', 'job-c'])]),
        )

        await Effect.runPromise(syncAnalysisEffect(analysisId, ownerId, supabase, layer, defaultSyncConfig))

        expect(syncedJobs()).toEqual([['job-b', 3]])
      })

      it('fetches the one job Galaxy has touched since', async () => {
        const supabase = createMockSupabase({
          analysisSelectResult: { data: baseAnalysisRow, error: null },
          recordedJobsResult: {
            data: [
              recordedRow(201, 'job-a'),
              recordedRow(202, 'job-b'),
              recordedRow(203, 'job-c', { update_time: '2024-05-06T07:00:00+00:00' }),
            ],
            error: null,
          },
        })
        const layer = createMockGalaxyLayer(
          invocationWith([mappedStepReporting(['job-a', 'job-b', 'job-c'])]),
        )

        await Effect.runPromise(syncAnalysisEffect(analysisId, ownerId, supabase, layer, defaultSyncConfig))

        expect(syncedJobs()).toEqual([['job-c', 3]])
      })

      it('fetches a job it has no row for, which 22.05 reports without a tool_id', async () => {
        const supabase = createMockSupabase({
          analysisSelectResult: { data: baseAnalysisRow, error: null },
          recordedJobsResult: {
            data: [recordedRow(201, 'job-a'), recordedRow(202, 'job-b')],
            error: null,
          },
        })
        const mapped = mappedStepReporting(['job-a', 'job-b', 'job-c'])
        const layer = createMockGalaxyLayer(invocationWith([mapped]))

        await Effect.runPromise(syncAnalysisEffect(analysisId, ownerId, supabase, layer, defaultSyncConfig))

        // `jobs.tool_id` is notNull() and the step's entry carries none on
        // 22.05, so the row can only come from `GET /api/jobs/{id}`.
        expect(mapped.jobs?.every(job => job.tool_id === undefined)).toBe(true)
        expect(syncedJobs()).toEqual([['job-c', 3]])
      })

      it('fetches a job reported only by job_id, which says nothing to compare', async () => {
        const supabase = createMockSupabase({
          analysisSelectResult: { data: baseAnalysisRow, error: null },
          recordedJobsResult: { data: [recordedRow(205, 'galaxy-job-1')], error: null },
        })
        const layer = createMockGalaxyLayer(invocationWith([
          step({ job_id: 'galaxy-job-1', order_index: 2 }),
        ]))

        await Effect.runPromise(syncAnalysisEffect(analysisId, ownerId, supabase, layer, defaultSyncConfig))

        expect(syncedJobs()).toEqual([['galaxy-job-1', 2]])
      })

      it('reads the recorded rows in one query for the whole sync', async () => {
        const supabase = createMockSupabase({
          analysisSelectResult: { data: baseAnalysisRow, error: null },
          recordedJobsResult: { data: threeUnchanged, error: null },
        })
        const layer = createMockGalaxyLayer(
          invocationWith([mappedStepReporting(['job-a', 'job-b', 'job-c'])]),
        )

        await Effect.runPromise(syncAnalysisEffect(analysisId, ownerId, supabase, layer, defaultSyncConfig))

        const { __calls: calls } = supabase
        const recordedJobsSelects = callsTo(calls, 'select').filter(
          call => call[0] === 'id, galaxy_id, state, update_time',
        )
        expect(recordedJobsSelects).toHaveLength(1)
        expect(calls.eq).toContainEqual(['analysis_id', analysisId])
      })

      it('attaches an output dataset to the recorded row of a job it did not fetch', async () => {
        const supabase = createMockSupabase({
          analysisSelectResult: { data: baseAnalysisRow, error: null },
          recordedJobsResult: { data: [recordedRow(205, 'galaxy-job-1')], error: null },
        })
        const layer = createMockGalaxyLayer({
          ...invocationWith([
            step({ job_id: 'galaxy-job-1', jobs: [reportedJob('galaxy-job-1')] }),
          ]),
          outputs: {
            out1: { id: 'dataset-1', src: 'hda', label: 'out1', workflow_step_id: 'ws-1' },
          },
        })

        await Effect.runPromise(syncAnalysisEffect(analysisId, ownerId, supabase, layer, defaultSyncConfig))

        expect(syncJobEffect).not.toHaveBeenCalled()
        expect(syncOutputDatasetEffect).toHaveBeenCalledWith(
          'dataset-1',
          analysisId,
          historyId,
          205,
          ownerId,
          supabase,
          layer,
        )
      })
    })
  })

  describe('a step that embeds a subworkflow', () => {
    // The outer `beforeEach` re-arms the doubles but keeps their call log, and
    // every assertion here reads that log.
    beforeEach(() => {
      vi.mocked(syncJobEffect).mockClear()
      vi.mocked(syncOutputDatasetEffect).mockClear()
    })

    const subworkflowInvocationId = 'galaxy-subworkflow-invocation-1'
    const deeperInvocationId = 'galaxy-subworkflow-invocation-2'

    /**
     * What Galaxy returns for a subworkflow step: `job_id: null`, no `jobs`
     * however `step_details` was asked for, and the id of the separate
     * invocation its own steps ran under.
     */
    function subworkflowStep(overrides: Partial<bt.GalaxyInvocationStep> = {}): bt.GalaxyInvocationStep {
      return step({
        id: 'step-sub',
        workflow_step_id: 'ws-sub',
        order_index: 2,
        workflow_step_label: 'run the subworkflow',
        subworkflow_invocation_id: subworkflowInvocationId,
        ...overrides,
      })
    }

    /** A subworkflow's own invocation, which is an ordinary invocation under its own id. */
    function subworkflowInvocation(id: string, steps: bt.GalaxyInvocationStep[]): bt.GalaxyInvocation {
      return { ...invocationWith(steps), id }
    }

    /** An ordinary tool step of a subworkflow, at the index it has *inside* it. */
    function nestedToolStep(orderIndex: number, galaxyJobId: string): bt.GalaxyInvocationStep {
      return step({
        id: `step-${galaxyJobId}`,
        workflow_step_id: `ws-${galaxyJobId}`,
        order_index: orderIndex,
        job_id: galaxyJobId,
        jobs: [job(galaxyJobId)],
      })
    }

    it('records the jobs of the separate invocation a subworkflow ran under, which the step itself reports none of', async () => {
      const supabase = createMockSupabase({
        analysisSelectResult: { data: baseAnalysisRow, error: null },
      })
      const layer = createRoutedGalaxyLayer({
        [`api/invocations/${subworkflowInvocationId}`]: subworkflowInvocation(subworkflowInvocationId, [
          nestedToolStep(0, 'nested-job-a'),
          nestedToolStep(1, 'nested-job-b'),
        ]),
        [`api/invocations/${galaxyInvocationId}`]: invocationWith([subworkflowStep()]),
      })

      await Effect.runPromise(syncAnalysisEffect(analysisId, ownerId, supabase, layer, defaultSyncConfig))

      // Both at 2 — the *outer* step's `order_index`, not the 0 and 1 they
      // carry inside the subworkflow, which name outer steps 0 and 1.
      expect(syncedJobs()).toEqual([
        ['nested-job-a', 2],
        ['nested-job-b', 2],
      ])
    })

    it('keeps a nested job apart from the job of the outer step at that index', async () => {
      const supabase = createMockSupabase({
        analysisSelectResult: { data: baseAnalysisRow, error: null },
      })
      const layer = createRoutedGalaxyLayer({
        [`api/invocations/${subworkflowInvocationId}`]: subworkflowInvocation(subworkflowInvocationId, [
          nestedToolStep(0, 'nested-job-a'),
        ]),
        [`api/invocations/${galaxyInvocationId}`]: invocationWith([
          step({ order_index: 0, job_id: 'outer-job-0', jobs: [job('outer-job-0')] }),
          subworkflowStep(),
        ]),
      })

      await Effect.runPromise(syncAnalysisEffect(analysisId, ownerId, supabase, layer, defaultSyncConfig))

      // The nested step's own index is 0, and so is the outer tool step's.
      // Recorded under the subworkflow step's index instead, the two cannot
      // be confused: a subworkflow step runs no job of its own, so every row
      // at index 2 came from inside it.
      expect(syncedJobs()).toEqual([
        ['outer-job-0', 0],
        ['nested-job-a', 2],
      ])
    })

    it('records the jobs of a subworkflow nested two deep', async () => {
      const supabase = createMockSupabase({
        analysisSelectResult: { data: baseAnalysisRow, error: null },
      })
      const layer = createRoutedGalaxyLayer({
        [`api/invocations/${deeperInvocationId}`]: subworkflowInvocation(deeperInvocationId, [
          nestedToolStep(0, 'deeper-job'),
        ]),
        [`api/invocations/${subworkflowInvocationId}`]: subworkflowInvocation(subworkflowInvocationId, [
          nestedToolStep(0, 'nested-job-a'),
          subworkflowStep({
            id: 'step-sub-sub',
            workflow_step_id: 'ws-sub-sub',
            order_index: 1,
            subworkflow_invocation_id: deeperInvocationId,
          }),
        ]),
        [`api/invocations/${galaxyInvocationId}`]: invocationWith([subworkflowStep()]),
      })

      await Effect.runPromise(syncAnalysisEffect(analysisId, ownerId, supabase, layer, defaultSyncConfig))

      // The whole subtree belongs to the one outer step, at whatever depth.
      expect(syncedJobs()).toEqual([
        ['nested-job-a', 2],
        ['deeper-job', 2],
      ])
    })

    it('asks for the subworkflow invocation with step details, as it asks for the outer one', async () => {
      const supabase = createMockSupabase({
        analysisSelectResult: { data: baseAnalysisRow, error: null },
      })
      const { layer, requests } = createRecordingRoutedGalaxyLayer({
        [`api/invocations/${subworkflowInvocationId}`]: subworkflowInvocation(subworkflowInvocationId, [
          nestedToolStep(0, 'nested-job-a'),
        ]),
        [`api/invocations/${galaxyInvocationId}`]: invocationWith([subworkflowStep()]),
      })

      await Effect.runPromise(syncAnalysisEffect(analysisId, ownerId, supabase, layer, defaultSyncConfig))

      // Without it a mapped step *inside* the subworkflow reports `job_id:
      // null` and says nothing about its elements' jobs — #84 one level down.
      const subRequest = requests.find(request => request.url.includes(subworkflowInvocationId))
      expect(subRequest?.query).toEqual({ step_details: true })
    })

    it('fetches nothing extra for a step that embeds no workflow', async () => {
      const supabase = createMockSupabase({
        analysisSelectResult: { data: baseAnalysisRow, error: null },
      })
      const { layer, requests } = createRecordingRoutedGalaxyLayer({
        [`api/invocations/${galaxyInvocationId}`]: invocationWith([
          step({ order_index: 0, job_id: 'outer-job-0', jobs: [job('outer-job-0')] }),
        ]),
      })

      await Effect.runPromise(syncAnalysisEffect(analysisId, ownerId, supabase, layer, defaultSyncConfig))

      expect(requests).toHaveLength(1)
    })

    it('walks an invocation once, so a subworkflow naming one already walked cannot loop', async () => {
      const supabase = createMockSupabase({
        analysisSelectResult: { data: baseAnalysisRow, error: null },
      })
      const { layer, requests } = createRecordingRoutedGalaxyLayer({
        [`api/invocations/${subworkflowInvocationId}`]: subworkflowInvocation(subworkflowInvocationId, [
          nestedToolStep(0, 'nested-job-a'),
          // Galaxy cannot produce this, and a walk with no guard would never
          // return from it.
          subworkflowStep({
            id: 'step-sub-loop',
            workflow_step_id: 'ws-sub-loop',
            order_index: 1,
            subworkflow_invocation_id: subworkflowInvocationId,
          }),
          subworkflowStep({
            id: 'step-sub-root',
            workflow_step_id: 'ws-sub-root',
            order_index: 2,
            subworkflow_invocation_id: galaxyInvocationId,
          }),
        ]),
        [`api/invocations/${galaxyInvocationId}`]: invocationWith([subworkflowStep()]),
      })

      await Effect.runPromise(syncAnalysisEffect(analysisId, ownerId, supabase, layer, defaultSyncConfig))

      expect(syncedJobs()).toEqual([['nested-job-a', 2]])
      expect(requests.map(request => request.url)).toEqual([
        `api/invocations/${galaxyInvocationId}`,
        `api/invocations/${subworkflowInvocationId}`,
      ])
    })

    it('fails the attempt when the subworkflow invocation is not an invocation (#260)', async () => {
      const supabase = createMockSupabase({
        analysisSelectResult: { data: baseAnalysisRow, error: null },
      })
      const layer = createRoutedGalaxyLayer({
        [`api/invocations/${subworkflowInvocationId}`]: MAINTENANCE_PAGE,
        [`api/invocations/${galaxyInvocationId}`]: invocationWith([subworkflowStep()]),
      })

      const result = await Effect.runPromise(
        syncAnalysisEffect(analysisId, ownerId, supabase, layer, defaultSyncConfig).pipe(Effect.exit),
      )
      const failure = Exit.match(result, {
        onFailure: cause => Cause.squash(cause),
        onSuccess: () => new Error('the attempt unexpectedly succeeded'),
      })

      // The failure names which invocation was not one: a sync that reads
      // several would otherwise report the same sentence for any of them.
      expect((failure as { message: string }).message).toContain('subworkflow invocation request with something that is not an invocation')
      // No job was recorded: the attempt failed inside the step loop, after
      // the analysis row was written, at the subworkflow step — which runs no
      // job of its own — when the guard refused its invocation. What the
      // failure does with that row is the next test's.
      expect(syncJobEffect).not.toHaveBeenCalled()
    })

    it('fails an ended analysis whose subworkflow invocation is not one before marking it synced, saving the backoff alone (#260, #262)', async () => {
      const supabase = createMockSupabase({
        analysisSelectResult: { data: baseAnalysisRow, error: null },
      })
      const outerInvocation = invocationWith([subworkflowStep()])
      const layer = createRoutedGalaxyLayer({
        [`api/invocations/${subworkflowInvocationId}`]: MAINTENANCE_PAGE,
        [`api/invocations/${galaxyInvocationId}`]: outerInvocation,
      })

      const result = await Effect.runPromise(
        syncAnalysisEffect(analysisId, ownerId, supabase, layer, defaultSyncConfig).pipe(Effect.exit),
      )
      const failure = Exit.match(result, {
        onFailure: cause => Cause.squash(cause),
        onSuccess: () => new Error('the attempt unexpectedly succeeded'),
      })

      expect(failure).toBeInstanceOf(SyncAnalysisError)
      expect((failure as { message: string }).message).toContain('subworkflow invocation')

      const { __calls: calls } = supabase
      // The outer invocation has ended, so the attempt set the outcome
      // before the step loop reached the subworkflow — but the mark is the
      // attempt's last sync-state write (#262), so the row stays unsynced and the
      // failure's write is the backoff alone: without a stored request, the
      // schedule's page query takes a row up only while it is unsynced or
      // its state has not ended, and this one is unsynced.
      expect(calls.update).toEqual([
        [{
          state: 'completed',
          invocation: outerInvocation,
          is_sync: false,
          stderr: null,
          sync_attempts: 0,
          last_sync_error_at: null,
          next_sync_at: null,
        }],
        [{ outcome: 'success', completed_at: expect.any(String), error_message: null }],
        [{
          sync_attempts: 1,
          last_sync_error_at: expect.any(String),
          next_sync_at: expect.any(String),
        }],
        [{ sync_requested_at: null }],
      ])
      // The history row is left as it was, unsynced like the analysis row:
      // only an attempt that gets to the end writes it.
      expect(calls.from).not.toContainEqual(['histories'])
    })

    it('writes no nested row again for a job the subworkflow invocation reports unchanged', async () => {
      const supabase = createMockSupabase({
        analysisSelectResult: { data: baseAnalysisRow, error: null },
        recordedJobsResult: { data: [recordedRow(301, 'nested-job-a')], error: null },
      })
      const layer = createRoutedGalaxyLayer({
        [`api/invocations/${subworkflowInvocationId}`]: subworkflowInvocation(subworkflowInvocationId, [
          step({
            id: 'step-nested-a',
            workflow_step_id: 'ws-nested-a',
            order_index: 0,
            job_id: 'nested-job-a',
            jobs: [reportedJob('nested-job-a')],
          }),
          step({
            id: 'step-nested-b',
            workflow_step_id: 'ws-nested-b',
            order_index: 1,
            job_id: 'nested-job-b',
            jobs: [reportedJob('nested-job-b', { state: 'running' as bt.JobState })],
          }),
        ]),
        [`api/invocations/${galaxyInvocationId}`]: invocationWith([subworkflowStep()]),
      })

      await Effect.runPromise(syncAnalysisEffect(analysisId, ownerId, supabase, layer, defaultSyncConfig))

      // #106 reaches a nested job for free: `recordedJobs` is keyed by Galaxy
      // job id over the whole analysis, so a re-sync neither refetches an
      // unchanged nested job nor writes a second row for it. `nested-job-b`,
      // which has no row, is the control: the walk did happen.
      expect(syncedJobs()).toEqual([['nested-job-b', 2]])
    })

    it('leaves the output sync to the outer step, which a subworkflow step has no job for', async () => {
      const supabase = createMockSupabase({
        analysisSelectResult: { data: baseAnalysisRow, error: null },
      })
      const layer = createRoutedGalaxyLayer({
        [`api/invocations/${subworkflowInvocationId}`]: subworkflowInvocation(subworkflowInvocationId, [
          nestedToolStep(0, 'nested-job-a'),
        ]),
        [`api/invocations/${galaxyInvocationId}`]: {
          ...invocationWith([subworkflowStep()]),
          outputs: {
            out1: { id: 'dataset-1', src: 'hda', label: 'out1', workflow_step_id: 'ws-sub' },
          },
        },
      })

      await Effect.runPromise(syncAnalysisEffect(analysisId, ownerId, supabase, layer, defaultSyncConfig))

      // `analysis_outputs.job_id` names one job. Attaching the labelled
      // output to whichever nested job happened to be alone would be a choice
      // a second nested job silently reverses, so a subworkflow step attaches
      // none — as it did before its jobs were recorded at all.
      expect(syncJobEffect).toHaveBeenCalledTimes(1)
      expect(syncOutputDatasetEffect).not.toHaveBeenCalled()
    })

    it('fails the sync when the subworkflow invocation cannot be fetched, rather than dropping its jobs', async () => {
      const supabase = createMockSupabase({
        analysisSelectResult: { data: baseAnalysisRow, error: null },
      })
      const layer = createRoutedGalaxyLayer({
        [`api/invocations/${subworkflowInvocationId}`]: new Error('Invocation not found'),
        [`api/invocations/${galaxyInvocationId}`]: invocationWith([subworkflowStep()]),
      })

      await expect(
        Effect.runPromise(syncAnalysisEffect(analysisId, ownerId, supabase, layer, defaultSyncConfig)),
      ).rejects.toThrow(/Failed to fetch subworkflow invocation/)
    })

    it('saves the backoff alone when an ended analysis fails before its mark (#240, #262)', async () => {
      const supabase = createMockSupabase({
        analysisSelectResult: { data: baseAnalysisRow, error: null },
      })
      const layer = createRoutedGalaxyLayer({
        [`api/invocations/${subworkflowInvocationId}`]: new Error('Invocation not found'),
        [`api/invocations/${galaxyInvocationId}`]: invocationWith([subworkflowStep()]),
      })

      const result = await Effect.runPromise(
        syncAnalysisEffect(analysisId, ownerId, supabase, layer, defaultSyncConfig).pipe(Effect.exit),
      )
      const failure = Exit.match(result, {
        onFailure: cause => Cause.squash(cause),
        onSuccess: () => new Error('the attempt unexpectedly succeeded'),
      })
      expect((failure as { message: string }).message).toContain('Failed to fetch subworkflow invocation')

      // Every failure backs off (#240): the ended analysis, left unsynced
      // since the mark is the attempt's last sync-state write (#262), waits out its
      // backoff before the schedule takes it up again, instead of being
      // polled at once.
      expect(supabase.__calls.update).toEqual([
        [expect.objectContaining({ state: 'completed', is_sync: false })],
        [expect.objectContaining({ outcome: 'success' })],
        [{ sync_attempts: 1, last_sync_error_at: expect.any(String), next_sync_at: expect.any(String) }],
        [{ sync_requested_at: null }],
      ])
    })
  })

  it('updates monitoring outcome when invocation reaches a terminal state', async () => {
    const completedInvocation: bt.GalaxyInvocation = {
      ...scheduledInvocation,
      state: 'completed',
      steps: [],
    }
    const supabase = createMockSupabase({
      analysisSelectResult: { data: baseAnalysisRow, error: null },
    })
    const layer = createMockGalaxyLayer(completedInvocation)

    await Effect.runPromise(syncAnalysisEffect(analysisId, ownerId, supabase, layer, defaultSyncConfig))

    const { __calls: calls } = supabase
    expect(calls.from).toContainEqual(['analysis_monitoring'])
    const monitoringUpdateCall = callsTo(calls, 'update').find((call) => {
      const payload = call[0] as Record<string, unknown>
      return payload && payload.outcome !== undefined
    })
    expect(monitoringUpdateCall).toEqual([
      {
        outcome: 'success',
        completed_at: expect.any(String),
        error_message: null,
      },
    ])
    const monitoringEqCalls = callsTo(calls, 'eq').filter(call => call[0] === 'galaxy_invocation_id' || call[0] === 'owner_id' || call[0] === 'outcome')
    expect(monitoringEqCalls).toContainEqual(['galaxy_invocation_id', galaxyInvocationId])
    expect(monitoringEqCalls).toContainEqual(['owner_id', ownerId])
    expect(monitoringEqCalls).toContainEqual(['outcome', 'pending'])
  })

  it('records stderr and error_message for failed terminal invocations', async () => {
    const failedInvocation: bt.GalaxyInvocation = {
      ...scheduledInvocation,
      state: 'failed',
      steps: [],
    }
    const supabase = createMockSupabase({
      analysisSelectResult: { data: baseAnalysisRow, error: null },
      jobsStderrResult: { data: { stderr: '  galaxy job failed\n' }, error: null },
    })
    const layer = createMockGalaxyLayer(failedInvocation)

    await Effect.runPromise(syncAnalysisEffect(analysisId, ownerId, supabase, layer, defaultSyncConfig))

    const { __calls: calls } = supabase
    expect(calls.update).toContainEqual([
      {
        state: 'failed',
        invocation: failedInvocation,
        is_sync: false,
        stderr: 'galaxy job failed',
        sync_attempts: 0,
        last_sync_error_at: null,
        next_sync_at: null,
      },
    ])
    const monitoringUpdateCall = callsTo(calls, 'update').find((call) => {
      const payload = call[0] as Record<string, unknown>
      return payload && payload.outcome === 'error'
    })
    expect(monitoringUpdateCall).toEqual([
      {
        outcome: 'error',
        completed_at: expect.any(String),
        error_message: 'galaxy job failed',
      },
    ])
    // A failed invocation has ended, so the attempt that read it marks the
    // analysis synced, last (#262).
    expect(callsTo(calls, 'update')).toContainEqual([{ is_sync: true }])
  })

  it('marks analysis completed when invocation is scheduled but jobs summary is all ok', async () => {
    const scheduledWithJob: bt.GalaxyInvocation = {
      ...scheduledInvocation,
      steps: [
        {
          model_class: 'WorkflowInvocationStep',
          id: 'step-1',
          update_time: '2024-01-01T00:00:00.000Z',
          job_id: 'galaxy-job-1',
          workflow_step_id: 'ws-1',
          subworkflow_invocation_id: null,
          state: 'scheduled',
          order_index: 0,
          workflow_step_label: 'step-one',
          workflow_step_uuid: 'uuid-1',
        },
      ],
    }
    const jobsSummary: bt.InvocationJobsSummary = {
      model: 'WorkflowInvocation',
      id: galaxyInvocationId,
      states: { ok: 1 },
      populated_state: 'ok',
    }
    const layer = createRoutedGalaxyLayer({
      [`api/invocations/${galaxyInvocationId}/jobs_summary`]: jobsSummary,
      [`api/invocations/${galaxyInvocationId}`]: scheduledWithJob,
    })

    const supabase = createMockSupabase({
      analysisSelectResult: { data: baseAnalysisRow, error: null },
    })

    await Effect.runPromise(syncAnalysisEffect(analysisId, ownerId, supabase, layer, defaultSyncConfig))

    const { __calls: calls } = supabase
    const analysisUpdateCall = callsTo(calls, 'update').find((call) => {
      const payload = call[0] as Record<string, unknown>
      return payload && Object.prototype.hasOwnProperty.call(payload, 'is_sync')
    })
    expect(analysisUpdateCall).toEqual([
      {
        state: 'completed',
        invocation: scheduledWithJob,
        is_sync: false,
        stderr: null,
        sync_attempts: 0,
        last_sync_error_at: null,
        next_sync_at: null,
      },
    ])

    const historyUpdateCall = callsTo(calls, 'update').find((call) => {
      const payload = call[0] as Record<string, unknown>
      return payload && payload.state === 'ok'
    })
    expect(historyUpdateCall).toEqual([{ state: 'ok', is_sync: true }])
    // The outcome the jobs summary derived ends the analysis as Galaxy's
    // own state would, so the attempt marks it synced, last (#262).
    expect(callsTo(calls, 'update')).toContainEqual([{ is_sync: true }])

    expect(calls.from).toContainEqual(['analysis_monitoring'])
    const monitoringUpdateCall = callsTo(calls, 'update').find((call) => {
      const payload = call[0] as Record<string, unknown>
      return payload && Object.prototype.hasOwnProperty.call(payload, 'outcome')
    })
    expect(monitoringUpdateCall).toEqual([
      {
        outcome: 'success',
        completed_at: expect.any(String),
        error_message: null,
      },
    ])
  })

  it('fails when analysis row is not found', async () => {
    const supabase = createMockSupabase({
      analysisSelectResult: { data: null, error: { message: 'not found' } },
    })
    const layer = createMockGalaxyLayer(scheduledInvocation)

    await expect(Effect.runPromise(syncAnalysisEffect(analysisId, ownerId, supabase, layer, defaultSyncConfig))).rejects.toThrow('Analysis 1 not found')

    expect(releaseSyncLock).toHaveBeenCalledWith(supabase, analysisId, LOCKED_AT)
  })

  it('fails when analysis owner does not match', async () => {
    const supabase = createMockSupabase({
      analysisSelectResult: { data: { ...baseAnalysisRow, owner_id: 'other-owner' }, error: null },
    })
    const layer = createMockGalaxyLayer(scheduledInvocation)

    await expect(Effect.runPromise(syncAnalysisEffect(analysisId, ownerId, supabase, layer, defaultSyncConfig))).rejects.toThrow('Ownership mismatch')

    const { __calls: calls } = supabase
    // The failure leaves the backoff it saved (#240), then the stored
    // request is cleared (#237): the catch's write before the tapError's.
    expect(calls.update).toEqual([
      [{ sync_attempts: 1, last_sync_error_at: expect.any(String), next_sync_at: expect.any(String) }],
      [{ sync_requested_at: null }],
    ])
    expect(releaseSyncLock).toHaveBeenCalledWith(supabase, analysisId, LOCKED_AT)
  })

  it('fails when Galaxy is unreachable', async () => {
    const supabase = createMockSupabase({
      analysisSelectResult: { data: baseAnalysisRow, error: null },
    })
    const layer = createFailingGalaxyLayer(new Error('Service Unavailable'))

    await expect(Effect.runPromise(syncAnalysisEffect(analysisId, ownerId, supabase, layer, defaultSyncConfig))).rejects.toThrow('Galaxy service is unavailable')

    expect(releaseSyncLock).toHaveBeenCalledWith(supabase, analysisId, LOCKED_AT)
  })

  it('fails after a single attempt when Galaxy keeps answering errors', async () => {
    const { layer, getCount } = createRetryingGalaxyLayer([
      new Error('Service Unavailable'),
    ])
    const supabase = createMockSupabase({
      analysisSelectResult: { data: baseAnalysisRow, error: null },
    })

    await expect(Effect.runPromise(syncAnalysisEffect(analysisId, ownerId, supabase, layer, defaultSyncConfig))).rejects.toThrow('Galaxy service is unavailable')

    // One run is one attempt (#238): the in-run retry is gone. The plain
    // error carries no status code either, so blendtype's per-call retry
    // leaves it alone — one request, and the run fails.
    expect(getCount()).toBe(1)
    expect(releaseSyncLock).toHaveBeenCalledWith(supabase, analysisId, LOCKED_AT)
  })

  it('does not retry when the analysis row is missing and does not update sync_attempts', async () => {
    const { layer, getCount } = createRetryingGalaxyLayer([scheduledInvocation])
    const supabase = createMockSupabase({
      analysisSelectResult: { data: null, error: { message: 'not found' } },
    })

    await expect(Effect.runPromise(syncAnalysisEffect(analysisId, ownerId, supabase, layer, defaultSyncConfig))).rejects.toThrow('Analysis 1 not found')

    expect(getCount()).toBe(0)
    const { __calls: calls } = supabase
    // The select, then the request clear of the failed attempt (#237);
    // `sync_attempts` is still untouched.
    expect(calls.from?.filter(call => call[0] === 'analyses').length).toBe(2)
    expect(calls.update).toEqual([[{ sync_requested_at: null }]])
    expect(releaseSyncLock).toHaveBeenCalledWith(supabase, analysisId, LOCKED_AT)
  })

  it('resets sync_attempts columns on a successful sync', async () => {
    const supabase = createMockSupabase({
      analysisSelectResult: { data: baseAnalysisRow, error: null },
    })
    const layer = createMockGalaxyLayer(scheduledInvocation)

    await Effect.runPromise(syncAnalysisEffect(analysisId, ownerId, supabase, layer, defaultSyncConfig))

    const { __calls: calls } = supabase
    expect(calls.update).toContainEqual([
      {
        state: 'scheduled',
        invocation: scheduledInvocation,
        is_sync: false,
        stderr: null,
        sync_attempts: 0,
        last_sync_error_at: null,
        next_sync_at: null,
      },
    ])
  })

  it('increments sync_attempts and schedules next_sync_at after a failed attempt', async () => {
    const before = Date.now()
    const rowWithAttempts = { ...baseAnalysisRow, sync_attempts: 2 }
    const supabase = createMockSupabase({
      analysisSelectResult: { data: rowWithAttempts, error: null },
    })
    const layer = createFailingGalaxyLayer(new Error('Service Unavailable'))

    await expect(Effect.runPromise(syncAnalysisEffect(analysisId, ownerId, supabase, layer, defaultSyncConfig))).rejects.toThrow('Galaxy service is unavailable')

    const { __calls: calls } = supabase
    const attemptUpdate = callsTo(calls, 'update').find((call) => {
      const payload = call[0] as Record<string, unknown>
      return payload && Object.prototype.hasOwnProperty.call(payload, 'sync_attempts') && payload.sync_attempts === 3
    })
    expect(attemptUpdate).toBeDefined()
    const payload = attemptUpdate![0] as Record<string, unknown>
    expect(payload.sync_attempts).toBe(3)
    expect(payload.last_sync_error_at).toEqual(expect.any(String))
    const lastSyncErrorAt = new Date(payload.last_sync_error_at as string).getTime()
    expect(lastSyncErrorAt).toBeGreaterThanOrEqual(before)
    // One tick of the `*/30 * * * * *` schedule in `src/module.ts` is the
    // backoff's base (#240): the third failure doubles it twice over, and
    // the default cap is far above it.
    const expectedDelayMs = Math.min(30_000 * 2 ** 2, defaultSyncConfig.backoffMaxSeconds * 1000)
    const nextSyncAt = new Date(payload.next_sync_at as string).getTime()
    expect(nextSyncAt).toBeGreaterThanOrEqual(before + expectedDelayMs - 1000)
    expect(nextSyncAt).toBeLessThanOrEqual(before + expectedDelayMs + 5000)
  })

  it('does not update sync_attempts when the lock cannot be acquired', async () => {
    vi.mocked(acquireSyncLock).mockReturnValue(Effect.succeed(null))
    const supabase = createMockSupabase()
    const layer = createMockGalaxyLayer(scheduledInvocation)

    await expect(Effect.runPromise(syncAnalysisEffect(analysisId, ownerId, supabase, layer, defaultSyncConfig).pipe(Effect.exit))).resolves.toSatisfy(Exit.isFailure)

    const { __calls: calls } = supabase
    expect(calls.update).toBeUndefined()
  })

  it('saves a backoff when Galaxy answers 503, incrementing sync_attempts', async () => {
    const supabase = createMockSupabase({
      analysisSelectResult: { data: baseAnalysisRow, error: null },
    })
    const layer = createFailingGalaxyLayer(new bt.GalaxyApiError({ message: 'Service Unavailable', statusCode: 503 }))

    await expect(Effect.runPromise(syncAnalysisEffect(analysisId, ownerId, supabase, layer, defaultSyncConfig))).rejects.toThrow('Galaxy service is unavailable')

    const { __calls: calls } = supabase
    const attemptUpdate = callsTo(calls, 'update').find((call) => {
      const payload = call[0] as Record<string, unknown>
      return payload && Object.prototype.hasOwnProperty.call(payload, 'sync_attempts')
    })
    expect(attemptUpdate).toBeDefined()
    const payload = attemptUpdate![0] as Record<string, unknown>
    expect(payload.sync_attempts).toBe(1)
  })

  it('saves a backoff on a failure that is not transient, so the analysis is not due again before it ends', async () => {
    // An ownership mismatch never recovers on its own (#240): before, it
    // was due again on every tick without end.
    const before = Date.now()
    const supabase = createMockSupabase({
      analysisSelectResult: { data: { ...baseAnalysisRow, owner_id: 'someone-else' }, error: null },
    })
    const layer = createMockGalaxyLayer(scheduledInvocation)

    await expect(Effect.runPromise(syncAnalysisEffect(analysisId, ownerId, supabase, layer, defaultSyncConfig))).rejects.toThrow('Ownership mismatch')

    const { __calls: calls } = supabase
    const attemptUpdate = callsTo(calls, 'update').find((call) => {
      const payload = call[0] as Record<string, unknown>
      return payload && Object.prototype.hasOwnProperty.call(payload, 'sync_attempts')
    })
    expect(attemptUpdate).toBeDefined()
    const payload = attemptUpdate![0] as Record<string, unknown>
    expect(payload.sync_attempts).toBe(1)
    // The first failure waits one tick — the backoff's base (#240), the
    // other side of the `*/30 * * * * *` schedule in `src/module.ts`.
    const nextSyncAt = new Date(payload.next_sync_at as string).getTime()
    expect(nextSyncAt).toBeGreaterThanOrEqual(before + 30_000 - 1000)
    expect(nextSyncAt).toBeLessThanOrEqual(before + 30_000 + 5000)
  })

  it('caps the saved backoff at syncBackoffMaxSeconds', async () => {
    const before = Date.now()
    const rowWithAttempts = { ...baseAnalysisRow, sync_attempts: 2 }
    const supabase = createMockSupabase({
      analysisSelectResult: { data: rowWithAttempts, error: null },
    })
    const layer = createFailingGalaxyLayer(new Error('Service Unavailable'))

    await expect(Effect.runPromise(syncAnalysisEffect(analysisId, ownerId, supabase, layer, { ...defaultSyncConfig, backoffMaxSeconds: 90 }))).rejects.toThrow('Galaxy service is unavailable')

    const { __calls: calls } = supabase
    const attemptUpdate = callsTo(calls, 'update').find((call) => {
      const payload = call[0] as Record<string, unknown>
      return payload && Object.prototype.hasOwnProperty.call(payload, 'sync_attempts') && payload.sync_attempts === 3
    })
    expect(attemptUpdate).toBeDefined()
    const payload = attemptUpdate![0] as Record<string, unknown>
    // Two failures before this one ask for 30 s × 2² = 120 s; the cap
    // answers 90 s.
    const nextSyncAt = new Date(payload.next_sync_at as string).getTime()
    expect(nextSyncAt).toBeGreaterThanOrEqual(before + 90_000 - 1000)
    expect(nextSyncAt).toBeLessThanOrEqual(before + 90_000 + 5000)
  })

  it('saves the backoff on a failure the transient rule once left to the next poll (#240), on an analysis that has not ended', async () => {
    const supabase = createMockSupabase({
      analysisSelectResult: { data: baseAnalysisRow, error: null },
    })
    const layer = createMockGalaxyLayer({ ...scheduledInvocation, steps: [step({ job_id: 'outer-job-0' })] })
    vi.mocked(syncJobEffect).mockReturnValue(
      Effect.fail(new SyncJobError({ message: 'Failed to sync job outer-job-0: 400 Bad Request' })),
    )

    await expect(Effect.runPromise(syncAnalysisEffect(analysisId, ownerId, supabase, layer, defaultSyncConfig))).rejects.toThrow('Failed to sync job outer-job-0')

    // Every failed attempt backs off (#240): a 400, which the transient
    // rule once left to the next poll, now records the failed attempt
    // too, as the backoff alone: no failed attempt has a mark to take
    // back, since the mark is the attempt's last sync-state write (#262).
    const { __calls: calls } = supabase
    expect(calls.update).toEqual([
      [expect.objectContaining({ state: 'scheduled', is_sync: false })],
      [{ sync_attempts: 1, last_sync_error_at: expect.any(String), next_sync_at: expect.any(String) }],
      [{ sync_requested_at: null }],
    ])
  })

  it('logs a refused failure write, after a refused row write that asked for no mark', async () => {
    const supabase = createMockSupabase({
      analysisSelectResult: { data: baseAnalysisRow, error: null },
      // Every sync-state write is refused in-band: the row's, then the
      // failure's.
      updateResult: { data: null, error: { message: 'update refused' } },
    })
    const layer = createMockGalaxyLayer({ ...scheduledInvocation, state: 'completed' })
    const messages: string[] = []

    await expect(Effect.runPromise(syncAnalysisEffect(analysisId, ownerId, supabase, layer, defaultSyncConfig).pipe(
      Effect.provide(createLogCaptureLayer(messages)),
    ))).rejects.toThrow('Failed to update analysis state: update refused')

    // A write answered with a failure may still have landed — a lost answer
    // reads the same — but the row write asks for no mark (#262), so a
    // landed one leaves the row unsynced and the record is the backoff
    // alone (#240).
    expect(supabase.__calls.update).toEqual([
      [expect.objectContaining({ state: 'completed', is_sync: false })],
      [{ sync_attempts: 1, last_sync_error_at: expect.any(String), next_sync_at: expect.any(String) }],
      [{ sync_requested_at: null }],
    ])
    // A refused failure write, which would leave the analysis due at once
    // with no backoff, is logged rather than lost.
    expect(messages.join('\n')).toContain('failed to record sync attempt')
    expect(messages.join('\n')).toContain('update refused')
  })

  it('fails the attempt, saving a backoff, when the synced mark is refused (#262)', async () => {
    const supabase = createMockSupabase({
      analysisSelectResult: { data: baseAnalysisRow, error: null },
      markUpdateResult: { data: null, error: { message: 'mark refused' } },
    })
    const layer = createMockGalaxyLayer({ ...scheduledInvocation, state: 'completed' })

    await expect(Effect.runPromise(syncAnalysisEffect(analysisId, ownerId, supabase, layer, defaultSyncConfig)))
      .rejects
      .toThrow('Failed to mark analysis synced: mark refused')

    // Everything else was written; only the mark is in doubt. A refused
    // mark that did not land leaves the row unsynced, so the attempt
    // backs off and the next run writes it all again; one that landed
    // anyway marks a row whose jobs, outputs and history are written.
    expect(supabase.__calls.update).toEqual([
      [expect.objectContaining({ state: 'completed', is_sync: false })],
      [expect.objectContaining({ outcome: 'success' })],
      [{ state: 'ok', is_sync: true }],
      [{ is_sync: true }],
      [{ sync_attempts: 1, last_sync_error_at: expect.any(String), next_sync_at: expect.any(String) }],
      [{ sync_requested_at: null }],
    ])
  })

  describe('an answer that is not an invocation (#260)', () => {
    /** Runs an attempt whose Galaxy layer answers `answer`, and yields the failure and the Supabase double. */
    async function failedAttempt(answer: unknown) {
      const supabase = createMockSupabase({
        analysisSelectResult: { data: baseAnalysisRow, error: null },
      })
      const layer = createMockGalaxyLayer(answer as bt.GalaxyInvocation)
      const result = await Effect.runPromise(
        syncAnalysisEffect(analysisId, ownerId, supabase, layer, defaultSyncConfig).pipe(Effect.exit),
      )
      return {
        supabase,
        failure: Exit.match(result, {
          onFailure: cause => Cause.squash(cause),
          onSuccess: () => new Error('the attempt unexpectedly succeeded'),
        }),
      }
    }

    it('fails before any sync-state write, saving the backoff an unreachable Galaxy saves', async () => {
      const { supabase, failure } = await failedAttempt(MAINTENANCE_PAGE)

      expect(failure).toBeInstanceOf(SyncAnalysisError)
      const message = (failure as { message: string }).message
      expect(message).toContain('not an invocation')
      // The page is named, not quoted whole: a bounded snippet, enough to
      // recognise what came back (LOGGING-SPEC: short sanitized strings).
      expect(message).toContain('<!DOCTYPE')
      // The snippet is bounded (R2 of the !262 review): the collapsed page
      // is longer than the snippet keeps, so the message ends on the
      // ellipsis and carries none of the page's newlines.
      expect(message.endsWith('…"')).toBe(true)
      expect(message).not.toContain('\n')
      expect(message.length).toBeLessThan(400)

      const { __calls: calls } = supabase
      // Only the failed attempt's backoff and the spent request's clear:
      // no state, invocation, is_sync or stderr reached the row.
      expect(calls.update).toEqual([
        [{ sync_attempts: 1, last_sync_error_at: expect.any(String), next_sync_at: expect.any(String) }],
        [{ sync_requested_at: null }],
      ])
      expect(releaseSyncLock).toHaveBeenCalledWith(supabase, analysisId, LOCKED_AT)
    })

    it('refuses a JSON answer that carries no invocation, naming what it got without quoting it', async () => {
      const { failure } = await failedAttempt({ err_msg: 'Under maintenance', err_code: 503 })

      const message = (failure as { message: string }).message
      expect(message).toContain('an object whose state is none and whose steps are none')
      // An object is described, not quoted: only what the sync needed to
      // know — what is missing — reaches the log.
      expect(message).not.toContain('err_msg')
    })

    it('refuses an object whose state is one Galaxy does not send', async () => {
      const { failure } = await failedAttempt({ state: 'maintenance', steps: [] })

      expect((failure as { message: string }).message).toContain('whose state is "maintenance"')
    })

    it('refuses an object whose state is a long, multi-line string Galaxy does not send, bounded like the text body', async () => {
      const { failure } = await failedAttempt({
        state: '502 Bad Gateway\n\n  nginx/1.24.0 reports the upstream service as temporarily unavailable for scheduled maintenance',
        steps: [],
      })

      const message = (failure as { message: string }).message
      // The state is bounded like the text body (R5 of the !262 review):
      // collapsed to one line, cut at 40 characters, ended on the ellipsis —
      // the task logs this failure message untruncated, so an unbounded
      // state would put a whole proxy error page on the log line.
      const described = message.match(/whose state is "([^"]*)"/)![1]!
      expect(described.startsWith('502 Bad Gateway')).toBe(true)
      expect(described.length).toBe(41) // the 40 kept, and the ellipsis
      expect(message).not.toContain('\n')
    })

    it('refuses an object whose steps are not an array', async () => {
      const { failure } = await failedAttempt({ ...scheduledInvocation, steps: 'none' as unknown as bt.GalaxyInvocationStep[] })

      expect((failure as { message: string }).message).toContain('whose steps are a string')
    })

    it('refuses a null answer instead of crashing on it, naming what came back (#260)', async () => {
      const { supabase, failure } = await failedAttempt(null)

      // A JSON null is not an invocation, and the refusal names it rather
      // than dying on it (R3 of the !262 review): with the null branch gone,
      // describing the answer destructure-throws and the attempt dies a
      // defect — which records the failed attempt too now (#240), but as a
      // crash the task reports, with no word on what came back.
      expect(failure).toBeInstanceOf(SyncAnalysisError)
      expect((failure as { message: string }).message).toContain('is not an invocation: null')
      expect(supabase.__calls.update).toEqual([
        [{ sync_attempts: 1, last_sync_error_at: expect.any(String), next_sync_at: expect.any(String) }],
        [{ sync_requested_at: null }],
      ])
    })

    it('refuses an array answer, naming it an array (#260)', async () => {
      const { failure } = await failedAttempt([])

      // With the array branch gone, an array answer would be described as
      // an object whose state and steps are none — a lie about what came
      // back (R3 of the !262 review).
      expect((failure as { message: string }).message).toContain('an array of 0 elements')
    })
  })

  describe('the stored sync request (#237)', () => {
    // A completed invocation with one step, so an attempt that wants to hang
    // or die mid-sync has a place to do it: the job sync.
    const completedInvocation: bt.GalaxyInvocation = {
      ...scheduledInvocation,
      state: 'completed',
      steps: [
        {
          model_class: 'WorkflowInvocationStep',
          id: 'step-1',
          update_time: '2024-01-01T00:00:00.000Z',
          job_id: 'galaxy-job-1',
          workflow_step_id: 'ws-1',
          subworkflow_invocation_id: null,
          state: 'scheduled',
          order_index: 0,
          workflow_step_label: 'step-one',
          workflow_step_uuid: 'wsu-1',
        },
      ],
    }

    // A double's call history outlives its test, and the tests below read
    // whether the job sync was reached and the lock released by their own
    // attempt alone.
    beforeEach(() => {
      vi.mocked(syncJobEffect).mockClear()
      vi.mocked(releaseSyncLock).mockClear()
    })

    /** The clear's `sync_requested_at` bound, of the runs the tests make. */
    function clearBounds(calls: RecordedCalls): unknown[][] {
      return callsTo(calls, 'lte').filter(call => call[0] === 'sync_requested_at')
    }

    it('is cleared when the attempt finishes successfully, bounded by the lock, so a request made during the sync survives it', async () => {
      const supabase = createMockSupabase({
        analysisSelectResult: { data: baseAnalysisRow, error: null },
      })
      // The user asks for a sync while this one runs: the request is
      // written during the Galaxy fetch — after the lock, before the
      // finish (R3). The fetch takes a moment, as a real one does, so
      // the moment of the request is well before the attempt's finish.
      let requestedDuringSync: string | null = null
      const layer = Layer.effect(
        bt.GalaxyFetch,
        Effect.sync(() =>
          (async () => {
            await new Promise(resolve => setTimeout(resolve, 25))
            requestedDuringSync = new Date().toISOString()
            return scheduledInvocation
          }) as unknown as bt.GalaxyFetch['Service'],
        ),
      )

      await Effect.runPromise(syncAnalysisEffect(analysisId, ownerId, supabase, layer, defaultSyncConfig))

      const { __calls: calls } = supabase
      // The clear writes only the request, never sync state: a request is
      // not sync state (#237).
      expect(calls.update).toContainEqual([{ sync_requested_at: null }])
      expect(calls.eq).toContainEqual(['id', analysisId])
      const bounds = clearBounds(calls)
      expect(bounds).toHaveLength(1)
      // The bound is the lock's `locked_at` itself — the database's clock's
      // word, not the app server's: a bound taken from another clock is
      // caught here by its value (R11).
      expect(bounds[0]![1]).toBe(LOCKED_AT)
      // So the request made during the sync is later and survives it, for
      // the next run's page query to take up.
      const bound = new Date(bounds[0]![1] as string).getTime()
      expect(bound).toBeLessThanOrEqual(new Date(requestedDuringSync!).getTime())
    })

    it('is cleared when the attempt finishes in failure', async () => {
      const supabase = createMockSupabase({
        analysisSelectResult: { data: { ...baseAnalysisRow, owner_id: 'other-owner' }, error: null },
      })
      const layer = createMockGalaxyLayer(scheduledInvocation)

      await expect(Effect.runPromise(syncAnalysisEffect(analysisId, ownerId, supabase, layer, defaultSyncConfig))).rejects.toThrow('Ownership mismatch')

      // The attempt finished — in failure — so the request it was asked
      // for is spent, after the backoff the failure saved (#240): the
      // exact writes of one failed attempt, the catch's backoff before
      // the tapError's clear.
      expect(supabase.__calls.update).toEqual([
        [{ sync_attempts: 1, last_sync_error_at: expect.any(String), next_sync_at: expect.any(String) }],
        [{ sync_requested_at: null }],
      ])
    })

    it('warns and swallows a refused clear on the failure path, never changing the outcome', async () => {
      const supabase = createMockSupabase({
        analysisSelectResult: { data: { ...baseAnalysisRow, owner_id: 'other-owner' }, error: null },
        // A PostgREST update answers in-band: the refused clear is an
        // error field, not a throw.
        clearUpdateResult: { data: null, error: { message: 'update refused' } },
      })
      const layer = createMockGalaxyLayer(scheduledInvocation)
      const messages: string[] = []

      await expect(Effect.runPromise(syncAnalysisEffect(analysisId, ownerId, supabase, layer, defaultSyncConfig).pipe(
        Effect.provide(createLogCaptureLayer(messages)),
      ))).rejects.toThrow('Ownership mismatch')

      // The refused clear is warned about, not swallowed silently (R5).
      expect(messages.join('\n')).toContain('failed to clear sync request')
      expect(messages.join('\n')).toContain('update refused')
      // The clear was attempted and refused, and the run still ends with
      // the sync's own failure: the request survives for the next run.
      // The backoff the failure saved (#240) sits before the refused
      // clear — the catch's write, then the tapError's.
      expect(supabase.__calls.update).toEqual([
        [{ sync_attempts: 1, last_sync_error_at: expect.any(String), next_sync_at: expect.any(String) }],
        [{ sync_requested_at: null }],
      ])
    })

    it('logs a refused backoff write on the failure path, never changing the outcome', async () => {
      const supabase = createMockSupabase({
        analysisSelectResult: { data: { ...baseAnalysisRow, owner_id: 'other-owner' }, error: null },
        // A PostgREST update answers in-band: the refused backoff write
        // is an error field, not a throw.
        updateResult: { data: null, error: { message: 'update refused' } },
      })
      const layer = createMockGalaxyLayer(scheduledInvocation)
      const messages: string[] = []

      await expect(Effect.runPromise(syncAnalysisEffect(analysisId, ownerId, supabase, layer, defaultSyncConfig).pipe(
        Effect.provide(createLogCaptureLayer(messages)),
      ))).rejects.toThrow('Ownership mismatch')

      // The refused write is logged, not swallowed silently (R6): without
      // it, the analysis would be due on every tick again with no trace
      // of why the backoff never landed.
      expect(messages.join('\n')).toContain('failed to record sync attempt')
      expect(messages.join('\n')).toContain('update refused')
      // The clear still spends the request, and the run still ends with
      // the sync's own failure: the write order of one failed attempt is
      // unchanged, backoff first, then the clear.
      expect(supabase.__calls.update).toEqual([
        [{ sync_attempts: 1, last_sync_error_at: expect.any(String), next_sync_at: expect.any(String) }],
        [{ sync_requested_at: null }],
      ])
    })

    it('swallows a refused clear on the success path too, and the sync still finishes', async () => {
      const supabase = createMockSupabase({
        analysisSelectResult: { data: baseAnalysisRow, error: null },
        clearUpdateResult: { data: null, error: { message: 'update refused' } },
      })
      const layer = createMockGalaxyLayer(scheduledInvocation)
      const messages: string[] = []

      // The refused clear never fails the sync: the request is the
      // request's own write, not sync state.
      await Effect.runPromise(syncAnalysisEffect(analysisId, ownerId, supabase, layer, defaultSyncConfig).pipe(
        Effect.provide(createLogCaptureLayer(messages)),
      ))

      expect(messages.join('\n')).toContain('failed to clear sync request')
      const { __calls: calls } = supabase
      // The clear was attempted …
      expect(calls.update).toContainEqual([{ sync_requested_at: null }])
      // … and the outcome update still happened: the sync is not undone.
      expect(calls.update).toContainEqual([
        {
          state: 'scheduled',
          invocation: scheduledInvocation,
          is_sync: false,
          stderr: null,
          sync_attempts: 0,
          last_sync_error_at: null,
          next_sync_at: null,
        },
      ])
    })

    it('is spent when the attempt crashes after its state write, behind the backoff the crash saved', async () => {
      const before = Date.now()
      const supabase = createMockSupabase({
        analysisSelectResult: { data: { ...baseAnalysisRow, sync_attempts: 2 }, error: null },
      })
      const layer = createMockGalaxyLayer(completedInvocation)
      vi.mocked(syncJobEffect).mockReturnValueOnce(Effect.die(new Error('the job sync exploded')))

      const result = await Effect.runPromise(
        syncAnalysisEffect(analysisId, ownerId, supabase, layer, defaultSyncConfig).pipe(Effect.exit),
      )

      // The crash surfaces unchanged, for the task to fold as a failed
      // attempt ("Analysis crashed: …").
      expect(Exit.isFailure(result)).toBe(true)
      const failure = Exit.match(result, {
        onFailure: cause => Cause.squash(cause),
        onSuccess: () => new Error('the attempt unexpectedly succeeded'),
      })
      expect(failure).toBeInstanceOf(Error)
      expect((failure as Error).message).toBe('the job sync exploded')

      // A crash is a failed attempt like any other (R4 of the !263
      // review). The state write before the job loop had already reset
      // the counter; were the crash to save nothing, that reset would
      // leave the analysis due on every tick without end. So the exact
      // writes of a failed attempt follow it: the backoff, counted from
      // the row as it was read — with no mark to take back, since the mark
      // is a successful attempt's last sync-state write (#262) — then the spent
      // request.
      const { __calls: calls } = supabase
      expect(calls.update).toEqual([
        [expect.objectContaining({ state: 'completed', is_sync: false, sync_attempts: 0, last_sync_error_at: null, next_sync_at: null })],
        [expect.objectContaining({ outcome: 'success' })],
        [{ sync_attempts: 3, last_sync_error_at: expect.any(String), next_sync_at: expect.any(String) }],
        [{ sync_requested_at: null }],
      ])
      // Two failures before this one ask for 30 s × 2² = 120 s.
      const backoff = calls.update![2]![0] as Record<string, unknown>
      const nextSyncAt = new Date(backoff.next_sync_at as string).getTime()
      expect(nextSyncAt).toBeGreaterThanOrEqual(before + 120_000 - 1000)
      expect(nextSyncAt).toBeLessThanOrEqual(before + 120_000 + 5000)
      expect(clearBounds(calls)).toEqual([['sync_requested_at', LOCKED_AT]])
      expect(releaseSyncLock).toHaveBeenCalledWith(supabase, analysisId, LOCKED_AT)
    })

    it('survives a crash before the lock is held, which writes nothing', async () => {
      vi.mocked(acquireSyncLock).mockReturnValueOnce(Effect.die(new Error('the lock round trip exploded')))
      const supabase = createMockSupabase({
        analysisSelectResult: { data: baseAnalysisRow, error: null },
      })
      const layer = createMockGalaxyLayer(completedInvocation)

      const result = await Effect.runPromise(
        syncAnalysisEffect(analysisId, ownerId, supabase, layer, defaultSyncConfig).pipe(Effect.exit),
      )

      expect(Exit.isFailure(result)).toBe(true)
      const failure = Exit.match(result, {
        onFailure: cause => Cause.squash(cause),
        onSuccess: () => new Error('the attempt unexpectedly succeeded'),
      })
      expect((failure as Error).message).toBe('the lock round trip exploded')
      // No row was read, so there is no counter to save a backoff from,
      // and no lock was held, so the attempt holds no request to spend: a
      // crash there writes nothing, as a failure there does (#240).
      expect(supabase.__calls.update).toBeUndefined()
      expect(releaseSyncLock).not.toHaveBeenCalled()
    })

    it('is not cleared, and no backoff is saved, when the attempt is interrupted mid-sync', async () => {
      const supabase = createMockSupabase({
        analysisSelectResult: { data: baseAnalysisRow, error: null },
      })
      const layer = createMockGalaxyLayer(completedInvocation)
      // The attempt hangs inside the job sync, never finishing.
      vi.mocked(syncJobEffect).mockImplementationOnce(() => Effect.never)

      const fiber = Effect.runFork(syncAnalysisEffect(analysisId, ownerId, supabase, layer, defaultSyncConfig))
      await vi.waitFor(() => expect(vi.mocked(syncJobEffect)).toHaveBeenCalled())
      await Effect.runPromise(Fiber.interrupt(fiber))

      // An interruption — the server's shutdown — is not a failed attempt
      // (R4 of the !263 review): nothing is written after the state write
      // the attempt reached, so no backoff is saved and the request stays
      // for the next run — while the finalizer below it still released
      // the lock. That state write does not mark the ended analysis
      // synced (#262): the mark comes last, so the row the attempt left
      // is one the next run takes up again.
      expect(supabase.__calls.update).toEqual([
        [expect.objectContaining({ state: 'completed', sync_attempts: 0, is_sync: false })],
        [expect.objectContaining({ outcome: 'success' })],
      ])
      expect(releaseSyncLock).toHaveBeenCalledWith(supabase, analysisId, LOCKED_AT)
    })

    it('is not cleared, and no backoff is saved, when an interruption reaches the attempt as its cause', async () => {
      const supabase = createMockSupabase({
        analysisSelectResult: { data: baseAnalysisRow, error: null },
      })
      const layer = createMockGalaxyLayer(completedInvocation)
      // The attempt's own fiber is not interrupted, so nothing in the
      // runtime stops the failure handler: only the handler's own reading
      // of the cause keeps an interruption — here, one the job sync passes
      // up, as a joined fiber's would be — from counting as a failure.
      vi.mocked(syncJobEffect).mockReturnValueOnce(Effect.interrupt)

      const result = await Effect.runPromise(
        syncAnalysisEffect(analysisId, ownerId, supabase, layer, defaultSyncConfig).pipe(Effect.exit),
      )

      expect(Exit.isFailure(result)).toBe(true)
      expect(Exit.match(result, {
        onFailure: Cause.hasInterruptsOnly,
        onSuccess: () => false,
      })).toBe(true)
      expect(supabase.__calls.update).toEqual([
        [expect.objectContaining({ state: 'completed', sync_attempts: 0 })],
        [expect.objectContaining({ outcome: 'success' })],
      ])
      expect(releaseSyncLock).toHaveBeenCalledWith(supabase, analysisId, LOCKED_AT)
    })
  })

  describe('the completion follow-up (#308)', () => {
    // Galaxy 26.1 announces no event when an invocation ends (ADR 0012).
    // While it is still scheduling steps — `ready`, populated `new` — the
    // jobs summary cannot settle the outcome, so a sync that finds every
    // job it has finished asks for its own next sync about 5 s later.
    const readyInvocation: bt.GalaxyInvocation = { ...scheduledInvocation, state: 'ready' }

    function summary(states: Record<string, number>, populatedState = 'new'): bt.InvocationJobsSummary {
      return {
        model: 'WorkflowInvocation',
        id: galaxyInvocationId,
        states,
        populated_state: populatedState,
      } as bt.InvocationJobsSummary
    }

    function layerFor(invocation: bt.GalaxyInvocation, jobsSummary: bt.InvocationJobsSummary) {
      return createRoutedGalaxyLayer({
        [`api/invocations/${galaxyInvocationId}/jobs_summary`]: jobsSummary,
        [`api/invocations/${galaxyInvocationId}`]: invocation,
      })
    }

    /** The attempt's state write: the one update that carries `invocation`. */
    function stateWrite(calls: RecordedCalls): Record<string, unknown> {
      const write = callsTo(calls, 'update').find(call =>
        Object.prototype.hasOwnProperty.call(call[0] as object, 'invocation'),
      )
      if (!write)
        throw new Error('the attempt wrote no state')
      return write[0] as Record<string, unknown>
    }

    it('schedules the analysis 5 s after the clock it is given when every job has finished and the invocation has not', async () => {
      const supabase = createMockSupabase({
        analysisSelectResult: { data: baseAnalysisRow, error: null },
      })
      // A clock far from the wall clock: the follow-up must come from the
      // program's Clock, not from Date.now() (R8 of the !298 first review).
      const now = Date.UTC(2030, 0, 1)

      const result = await Effect.runPromise(Effect.gen(function* () {
        yield* TestClock.setTime(now)
        return yield* syncAnalysisEffect(
          analysisId,
          ownerId,
          supabase,
          layerFor(readyInvocation, summary({ ok: 2, skipped: 1 })),
          defaultSyncConfig,
        )
      }).pipe(Effect.provide(TestClock.layer())))

      const write = stateWrite(supabase.__calls)
      expect(write).toMatchObject({ state: 'ready', is_sync: false, sync_attempts: 0, last_sync_error_at: null })
      expect(write.next_sync_at).toBe(new Date(now + 5000).toISOString())
      // The task arms its wake-up from what the attempt answers.
      expect(result).toEqual({ followUpAt: now + 5000 })
    })

    it('schedules nothing extra while a job is still running', async () => {
      const supabase = createMockSupabase({
        analysisSelectResult: { data: baseAnalysisRow, error: null },
      })

      const result = await Effect.runPromise(syncAnalysisEffect(
        analysisId,
        ownerId,
        supabase,
        layerFor(readyInvocation, summary({ ok: 2, running: 1 })),
        defaultSyncConfig,
      ))

      expect(stateWrite(supabase.__calls).next_sync_at).toBeNull()
      expect(result).toEqual({ followUpAt: null })
    })

    it('schedules nothing extra before Galaxy has made any job', async () => {
      // An invocation Galaxy has not started scheduling has no job to have
      // finished: following it up every 5 s would poll a busy scheduler.
      const supabase = createMockSupabase({
        analysisSelectResult: { data: { ...baseAnalysisRow, state: 'new' }, error: null },
      })

      const result = await Effect.runPromise(syncAnalysisEffect(
        analysisId,
        ownerId,
        supabase,
        layerFor({ ...scheduledInvocation, state: 'new' }, summary({})),
        defaultSyncConfig,
      ))

      expect(stateWrite(supabase.__calls).next_sync_at).toBeNull()
      expect(result).toEqual({ followUpAt: null })
    })

    it('schedules nothing extra once the jobs summary has settled the outcome', async () => {
      const supabase = createMockSupabase({
        analysisSelectResult: { data: baseAnalysisRow, error: null },
      })

      const result = await Effect.runPromise(syncAnalysisEffect(
        analysisId,
        ownerId,
        supabase,
        layerFor(scheduledInvocation, summary({ ok: 1 }, 'ok')),
        defaultSyncConfig,
      ))

      expect(stateWrite(supabase.__calls)).toMatchObject({ state: 'completed', next_sync_at: null })
      expect(result).toEqual({ followUpAt: null })
    })

    it('leaves a failing analysis its backoff', async () => {
      // The attempt reaches the state write, then fails on an output: the
      // failure's backoff, not the follow-up, is the row's last word.
      vi.mocked(syncOutputDatasetEffect).mockReturnValue(
        Effect.fail(new SyncAnalysisError({ message: 'storage refused the output' })) as never,
      )
      const rowWithAttempts = { ...baseAnalysisRow, sync_attempts: 2 }
      const supabase = createMockSupabase({
        analysisSelectResult: { data: rowWithAttempts, error: null },
      })
      const withOutput: bt.GalaxyInvocation = {
        ...readyInvocation,
        steps: [step({ jobs: [job('galaxy-job-1')] })],
        outputs: { out: { id: 'galaxy-dataset-1', src: 'hda', label: 'out', workflow_step_id: 'ws-1' } },
      }
      const before = Date.now()

      const exit = await Effect.runPromise(syncAnalysisEffect(
        analysisId,
        ownerId,
        supabase,
        layerFor(withOutput, summary({ ok: 1 })),
        defaultSyncConfig,
      ).pipe(Effect.exit))

      expect(Exit.isFailure(exit)).toBe(true)
      const updates = callsTo(supabase.__calls, 'update').map(call => call[0] as Record<string, unknown>)
      const lastSyncStateWrite = updates.filter(payload => 'next_sync_at' in payload).at(-1)!
      expect(lastSyncStateWrite.sync_attempts).toBe(3)
      // The third failure: one 30 s tick doubled twice.
      const nextSyncAt = new Date(lastSyncStateWrite.next_sync_at as string).getTime()
      expect(nextSyncAt).toBeGreaterThanOrEqual(before + 120_000)
    })
  })

  describe('the safety net while Galaxy events flow (#311)', () => {
    // While the server's Galaxy events connection is up, an event or the
    // follow-up brings an unfinished analysis's sync forward, so the
    // schedule reads it again only after the safety net (ADR 0012).
    const readyInvocation: bt.GalaxyInvocation = { ...scheduledInvocation, state: 'ready' }

    function summary(states: Record<string, number>, populatedState = 'new'): bt.InvocationJobsSummary {
      return {
        model: 'WorkflowInvocation',
        id: galaxyInvocationId,
        states,
        populated_state: populatedState,
      } as bt.InvocationJobsSummary
    }

    function layerFor(invocation: bt.GalaxyInvocation, jobsSummary: bt.InvocationJobsSummary) {
      return createRoutedGalaxyLayer({
        [`api/invocations/${galaxyInvocationId}/jobs_summary`]: jobsSummary,
        [`api/invocations/${galaxyInvocationId}`]: invocation,
      })
    }

    function stateWrite(calls: RecordedCalls): Record<string, unknown> {
      const write = callsTo(calls, 'update').find(call =>
        Object.prototype.hasOwnProperty.call(call[0] as object, 'invocation'),
      )
      if (!write)
        throw new Error('the attempt wrote no state')
      return write[0] as Record<string, unknown>
    }

    const now = Date.UTC(2030, 0, 1)

    function syncAt(invocation: bt.GalaxyInvocation, jobsSummary: bt.InvocationJobsSummary, supabase: ReturnType<typeof createMockSupabase>) {
      return Effect.runPromise(Effect.gen(function* () {
        yield* TestClock.setTime(now)
        return yield* syncAnalysisEffect(
          analysisId,
          ownerId,
          supabase,
          layerFor(invocation, jobsSummary),
          { ...defaultSyncConfig, safetyNetSeconds: 300 },
        )
      }).pipe(Effect.provide(TestClock.layer())))
    }

    afterEach(() => {
      galaxyEventsState.status = 'off'
    })

    it('reads an unfinished analysis again after the safety net while events are connected', async () => {
      galaxyEventsState.status = 'connected'
      const supabase = createMockSupabase({
        analysisSelectResult: { data: baseAnalysisRow, error: null },
      })

      const result = await syncAt(readyInvocation, summary({ ok: 1, running: 1 }), supabase)

      expect(stateWrite(supabase.__calls)).toMatchObject({ state: 'ready', sync_attempts: 0 })
      expect(stateWrite(supabase.__calls).next_sync_at).toBe(new Date(now + 300_000).toISOString())
      // Not a follow-up: the task arms no wake-up for it.
      expect(result).toEqual({ followUpAt: null })
    })

    it.each(['down', 'off'] as const)('leaves an unfinished analysis to the next tick while events are %s', async (status) => {
      galaxyEventsState.status = status
      const supabase = createMockSupabase({
        analysisSelectResult: { data: baseAnalysisRow, error: null },
      })

      const result = await syncAt(readyInvocation, summary({ ok: 1, running: 1 }), supabase)

      expect(stateWrite(supabase.__calls).next_sync_at).toBeNull()
      expect(result).toEqual({ followUpAt: null })
    })

    it('keeps the 5 s follow-up while events are connected', async () => {
      galaxyEventsState.status = 'connected'
      const supabase = createMockSupabase({
        analysisSelectResult: { data: baseAnalysisRow, error: null },
      })

      const result = await syncAt(readyInvocation, summary({ ok: 2 }), supabase)

      expect(stateWrite(supabase.__calls).next_sync_at).toBe(new Date(now + 5000).toISOString())
      expect(result).toEqual({ followUpAt: now + 5000 })
    })

    it('schedules nothing for an analysis that has ended while events are connected', async () => {
      galaxyEventsState.status = 'connected'
      const supabase = createMockSupabase({
        analysisSelectResult: { data: baseAnalysisRow, error: null },
      })

      await syncAt(scheduledInvocation, summary({ ok: 1 }, 'ok'), supabase)

      expect(stateWrite(supabase.__calls)).toMatchObject({ state: 'completed', next_sync_at: null })
    })

    it('leaves an analysis that fails after its state write its backoff, not the safety net', async () => {
      galaxyEventsState.status = 'connected'
      vi.mocked(syncOutputDatasetEffect).mockReturnValue(
        Effect.fail(new SyncAnalysisError({ message: 'storage refused the output' })) as never,
      )
      const supabase = createMockSupabase({
        analysisSelectResult: { data: baseAnalysisRow, error: null },
      })
      const withOutput: bt.GalaxyInvocation = {
        ...readyInvocation,
        steps: [step({ jobs: [job('galaxy-job-1')] })],
        outputs: { out: { id: 'galaxy-dataset-1', src: 'hda', label: 'out', workflow_step_id: 'ws-1' } },
      }
      const before = Date.now()

      const exit = await Effect.runPromise(syncAnalysisEffect(
        analysisId,
        ownerId,
        supabase,
        layerFor(withOutput, summary({ ok: 1, running: 1 })),
        { ...defaultSyncConfig, safetyNetSeconds: 300 },
      ).pipe(Effect.exit))

      expect(Exit.isFailure(exit)).toBe(true)
      const updates = callsTo(supabase.__calls, 'update').map(call => call[0] as Record<string, unknown>)
      const lastSyncStateWrite = updates.filter(payload => 'next_sync_at' in payload).at(-1)!
      // The first failure: one 30 s tick, and a failed attempt counted, so
      // the batch's `sync_attempts.eq.0` never takes it up early.
      expect(lastSyncStateWrite.sync_attempts).toBe(1)
      const nextSyncAt = new Date(lastSyncStateWrite.next_sync_at as string).getTime()
      expect(nextSyncAt).toBeGreaterThanOrEqual(before + 30_000)
      expect(nextSyncAt).toBeLessThan(before + 300_000)
    })
  })

  describe('the analysis time limit and the scoped lock (#238)', () => {
    it('fails an analysis that outlives its time limit, releasing the lock and saving a backoff', async () => {
      const supabase = createMockSupabase({
        analysisSelectResult: { data: baseAnalysisRow, error: null },
      })
      // A Galaxy that never answers: the attempt hangs on the invocation
      // fetch, with no per-call timeout of its own to end the hang — only
      // the analysis's time limit can.
      const layer = Layer.effect(
        bt.GalaxyFetch,
        Effect.sync(() =>
          (async () => await new Promise<never>(() => {})) as unknown as bt.GalaxyFetch['Service'],
        ),
      )

      const result = await Effect.runPromise(syncAnalysisEffect(
        analysisId,
        ownerId,
        supabase,
        layer,
        { ...defaultSyncConfig, analysisTimeoutSeconds: 0.05 },
      ).pipe(Effect.exit))

      expect(Exit.isFailure(result)).toBe(true)
      const failure = Exit.match(result, {
        onFailure: cause => Cause.squash(cause),
        onSuccess: () => new Error('the attempt unexpectedly succeeded'),
      })
      expect(failure).toBeInstanceOf(Cause.TimeoutError)

      // The time limit wraps the scoped body, so the scope closed — the
      // lock's finalizer ran, with the token it took — before the failure
      // surfaced.
      expect(releaseSyncLock).toHaveBeenCalledWith(supabase, analysisId, LOCKED_AT)
      const { __calls: calls } = supabase
      // A timed-out analysis counts as a failed attempt: every failure
      // saves a backoff for the next run to read (#240) …
      const attemptUpdate = callsTo(calls, 'update').find((call) => {
        const payload = call[0] as Record<string, unknown>
        return payload && Object.prototype.hasOwnProperty.call(payload, 'sync_attempts')
      })
      expect(attemptUpdate).toBeDefined()
      expect((attemptUpdate![0] as Record<string, unknown>).sync_attempts).toBe(1)
      // … and the attempt had held the lock, so its request is spent.
      expect(calls.update).toContainEqual([{ sync_requested_at: null }])
    })

    it('waits out an interruption that lands while the lock is being acquired, then releases the lock it took', async () => {
      const supabase = createMockSupabase({
        analysisSelectResult: { data: baseAnalysisRow, error: null },
      })
      const layer = createMockGalaxyLayer(scheduledInvocation)
      let resolveAcquire!: (lockedAt: Effect.Effect<string | null, never, never>) => void
      let acquireStarted = false
      vi.mocked(acquireSyncLock).mockImplementationOnce(() =>
        Effect.callback<string | null>((resume) => {
          acquireStarted = true
          resolveAcquire = resume
        }),
      )

      const fiber = Effect.runFork(syncAnalysisEffect(analysisId, ownerId, supabase, layer, defaultSyncConfig))
      await vi.waitFor(() => expect(acquireStarted).toBe(true))
      // The interruption lands while the acquisition is still hanging.
      const interrupted = Effect.runPromise(Fiber.interrupt(fiber))
      await new Promise(resolve => setTimeout(resolve, 25))
      resolveAcquire(Effect.succeed(LOCKED_AT))
      await interrupted

      // `Effect.acquireRelease` runs the acquisition uninterruptibly: the
      // interruption waited for it, and once it answered, the release the
      // scope registered ran with the token — no lock left to its lease.
      expect(releaseSyncLock).toHaveBeenCalledWith(supabase, analysisId, LOCKED_AT)
    })
  })
})
