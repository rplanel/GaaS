import type * as bt from 'blendtype'
import { Effect } from 'effect'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { uploadStreamToStorage } from '../../../../src/runtime/server/utils/grizzle/supabase.js'
import { create503GalaxyLayer, createRecordingRoutedGalaxyLayer, createRoutedGalaxyLayer, createStatefulSupabase } from '../../fixtures'

const mockCreateServiceRoleSupabaseClient = vi.hoisted(() => vi.fn())
const mockUseSyncGalaxyLayer = vi.hoisted(() => vi.fn())

vi.mock('nitropack/runtime/task', () => ({
  defineTask: vi.fn(task => task),
}))

vi.mock('../../../../src/runtime/server/utils/grizzle/supabase.js', () => ({
  createServiceRoleSupabaseClient: mockCreateServiceRoleSupabaseClient,
  uploadStreamToStorage: vi.fn(() => Effect.succeed({ id: 'storage-id', path: 'path/to/file' })),
}))

vi.mock('../../../../src/runtime/server/utils/galaxy.js', () => ({
  useSyncGalaxyLayer: mockUseSyncGalaxyLayer,
}))

async function loadTask() {
  const mod = await import('../../../../src/runtime/server/tasks/galaxy/sync-analyses')
  return mod.default
}

function createStream(): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('test dataset content'))
      controller.close()
    },
  })
}

/**
 * The world one sync runs in: one analysis (or the batch's two), the
 * history it reads its Galaxy history id from, empty jobs, datasets and
 * analysis outputs for it to record into, and the storage object the
 * `uploadStreamToStorage` mock hands back, whose owner the sync sets.
 */
function createSyncWorld(analyses: Array<Record<string, unknown>>) {
  return {
    analyses,
    histories: [{ id: 10, galaxy_id: 'galaxy-history-1' }],
    jobs: [],
    datasets: [],
    analysis_outputs: [],
    objects: [{ id: 'storage-id' }],
  }
}

describe('sync-flow integration', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('scheduled task syncs a pending analysis and stores terminal-ok dataset', async () => {
    const ownerId = 'owner-uuid-1'
    const analysisId = 1
    const historyId = 10
    const galaxyInvocationId = 'galaxy-invocation-1'
    const galaxyJobId = 'galaxy-job-1'
    const galaxyDatasetId = 'dataset-1'
    const galaxyHistoryId = 'galaxy-history-1'

    const { supabase, calls } = createStatefulSupabase(createSyncWorld([
      {
        id: analysisId,
        state: 'scheduled',
        galaxy_id: galaxyInvocationId,
        history_id: historyId,
        owner_id: ownerId,
        sync_attempts: 0,
      },
    ]))

    const completedInvocation: bt.GalaxyInvocation = {
      model_class: 'WorkflowInvocation',
      id: galaxyInvocationId,
      state: 'completed',
      update_time: '2024-01-01T00:00:00.000Z',
      create_time: '2024-01-01T00:00:00.000Z',
      workflow_id: 'galaxy-workflow-1',
      history_id: galaxyHistoryId,
      uuid: 'invocation-uuid-1',
      steps: [
        {
          model_class: 'WorkflowInvocationStep',
          id: 'step-1',
          update_time: '2024-01-01T00:00:00.000Z',
          job_id: galaxyJobId,
          workflow_step_id: 'ws-1',
          subworkflow_invocation_id: null,
          state: 'scheduled',
          order_index: 0,
          workflow_step_label: 'step-one',
          workflow_step_uuid: 'wsu-1',
        },
      ],
      outputs: {
        out1: { id: galaxyDatasetId, src: 'hda', label: 'out1', workflow_step_id: 'ws-1' },
      },
    }

    const galaxyJob: bt.ShowFullJobResponse = {
      model_class: 'Job',
      id: galaxyJobId,
      state: 'ok',
      create_time: '2024-01-01T00:00:00.000Z',
      update_time: '2024-01-01T00:00:00.000Z',
      tool_id: 'test-tool-id',
      exit_code: 0,
      stderr: '',
      stdout: 'Job completed',
      params: {} as Record<string, never>,
    }

    const galaxyDataset: bt.GalaxyDataset = {
      dataset_id: 'galaxy-dataset-1',
      type: 'txt',
      extension: 'txt',
      purged: false,
      deleted: false,
      name: 'Test Dataset',
      file_size: 1024,
      tags: ['tag1', 'tag2'],
      resubmitted: false,
      create_time: '2024-01-01T00:00:00.000Z',
      state: 'ok',
      creating_job: galaxyJobId,
      visible: true,
      history_id: galaxyHistoryId,
      accessible: true,
      uuid: 'dataset-uuid-1',
      metadata_comment_lines: 0,
      metadata_data_lines: 100,
      misc_blurb: '100 lines',
      peek: 'first line of data',
    }

    const galaxyLayer = createRoutedGalaxyLayer({
      [`api/invocations/${galaxyInvocationId}`]: completedInvocation,
      [`api/jobs/${galaxyJobId}`]: galaxyJob,
      [`api/histories/${galaxyHistoryId}/contents/${galaxyDatasetId}/display`]: createStream(),
      [`api/histories/${galaxyHistoryId}/contents/${galaxyDatasetId}`]: galaxyDataset,
    })

    mockCreateServiceRoleSupabaseClient.mockReturnValue(Effect.succeed(supabase))
    mockUseSyncGalaxyLayer.mockReturnValue(galaxyLayer)

    const task = await loadTask()
    const result = await task.run({ name: 'galaxy:sync-analyses', payload: { analysisId: 1 }, context: {} })

    expect(result.result!.failed).toBe(0)
    expect(result.result!.synced).toBe(1)

    // Verify the full sync flow touched the expected tables
    expect(calls.from).toContainEqual(['datasets'])
    expect(calls.from).toContainEqual(['analysis_outputs'])
    expect(calls.update).toContainEqual([expect.objectContaining({ state: 'ok', is_sync: true })])
  })

  it('recovers from one 503 Galaxy answer through the per-call retry within a single run', async () => {
    const ownerId = 'owner-uuid-1'
    const analysisId = 1
    const historyId = 10
    const galaxyInvocationId = 'galaxy-invocation-1'
    const galaxyJobId = 'galaxy-job-1'
    const galaxyDatasetId = 'dataset-1'
    const galaxyHistoryId = 'galaxy-history-1'

    const { supabase, calls } = createStatefulSupabase(createSyncWorld([
      {
        id: analysisId,
        state: 'scheduled',
        galaxy_id: galaxyInvocationId,
        history_id: historyId,
        owner_id: ownerId,
        sync_attempts: 0,
      },
    ]))

    const completedInvocation: bt.GalaxyInvocation = {
      model_class: 'WorkflowInvocation',
      id: galaxyInvocationId,
      state: 'completed',
      update_time: '2024-01-01T00:00:00.000Z',
      create_time: '2024-01-01T00:00:00.000Z',
      workflow_id: 'galaxy-workflow-1',
      history_id: galaxyHistoryId,
      uuid: 'invocation-uuid-1',
      steps: [
        {
          model_class: 'WorkflowInvocationStep',
          id: 'step-1',
          update_time: '2024-01-01T00:00:00.000Z',
          job_id: galaxyJobId,
          workflow_step_id: 'ws-1',
          subworkflow_invocation_id: null,
          state: 'scheduled',
          order_index: 0,
          workflow_step_label: 'step-one',
          workflow_step_uuid: 'wsu-1',
        },
      ],
      outputs: {
        out1: { id: galaxyDatasetId, src: 'hda', label: 'out1', workflow_step_id: 'ws-1' },
      },
    }

    const galaxyJob: bt.ShowFullJobResponse = {
      model_class: 'Job',
      id: galaxyJobId,
      state: 'ok',
      create_time: '2024-01-01T00:00:00.000Z',
      update_time: '2024-01-01T00:00:00.000Z',
      tool_id: 'test-tool-id',
      exit_code: 0,
      stderr: '',
      stdout: 'Job completed',
      params: {} as Record<string, never>,
    }

    const galaxyDataset: bt.GalaxyDataset = {
      dataset_id: 'galaxy-dataset-1',
      type: 'txt',
      extension: 'txt',
      purged: false,
      deleted: false,
      name: 'Test Dataset',
      file_size: 1024,
      tags: ['tag1', 'tag2'],
      resubmitted: false,
      create_time: '2024-01-01T00:00:00.000Z',
      state: 'ok',
      creating_job: galaxyJobId,
      visible: true,
      history_id: galaxyHistoryId,
      accessible: true,
      uuid: 'dataset-uuid-1',
      metadata_comment_lines: 0,
      metadata_data_lines: 100,
      misc_blurb: '100 lines',
      peek: 'first line of data',
    }

    // One run is one attempt (#238): the in-run retry is gone, so what
    // recovers the transient 503 is blendtype's own per-call retry — the
    // request is sent again inside the same call, not the analysis again
    // inside the same run.
    const galaxyLayer = create503GalaxyLayer(
      {
        [`api/invocations/${galaxyInvocationId}`]: completedInvocation,
        [`api/jobs/${galaxyJobId}`]: galaxyJob,
        [`api/histories/${galaxyHistoryId}/contents/${galaxyDatasetId}/display`]: createStream(),
        [`api/histories/${galaxyHistoryId}/contents/${galaxyDatasetId}`]: galaxyDataset,
      },
      [`api/invocations/${galaxyInvocationId}`],
      { failureCount: 1, statusCode: 503, message: 'Temporary overload' },
    )

    mockCreateServiceRoleSupabaseClient.mockReturnValue(Effect.succeed(supabase))
    mockUseSyncGalaxyLayer.mockReturnValue(galaxyLayer)

    const task = await loadTask()
    const result = await task.run({ name: 'galaxy:sync-analyses', payload: { analysisId: 1 }, context: {} })

    expect(result.result).toEqual({ synced: 1, failed: 0, skipped: 0, errors: [] })
    expect(calls.from).toContainEqual(['datasets'])
    expect(calls.from).toContainEqual(['analysis_outputs'])
  })

  it('releases the lock and continues the batch when an output-sync DB write fails', async () => {
    const ownerId = 'owner-uuid-1'
    const historyId = 10
    const galaxyInvocationId = 'galaxy-invocation-1'
    const galaxyJobId = 'galaxy-job-1'
    const galaxyDatasetId1 = 'dataset-1'
    const galaxyDatasetId2 = 'dataset-2'
    const galaxyHistoryId = 'galaxy-history-1'

    const { supabase, calls } = createStatefulSupabase(
      createSyncWorld([
        {
          id: 1,
          state: 'scheduled',
          galaxy_id: galaxyInvocationId,
          history_id: historyId,
          owner_id: ownerId,
          sync_attempts: 0,
          // The batch page query takes up only unsynced, due analyses
          is_sync: false,
          next_sync_at: null,
        },
        {
          id: 2,
          state: 'scheduled',
          galaxy_id: galaxyInvocationId,
          history_id: historyId,
          owner_id: ownerId,
          sync_attempts: 0,
          is_sync: false,
          next_sync_at: null,
        },
      ]),
      // The first analysis's `analysis_outputs` write fails; keyed by table
      // and action, the second analysis's insert succeeds
      { failures: { 'analysis_outputs:insert': { message: 'analysis_outputs insert failed' } } },
    )

    function createCompletedInvocation(datasetId: string): bt.GalaxyInvocation {
      return {
        model_class: 'WorkflowInvocation',
        id: galaxyInvocationId,
        state: 'completed',
        update_time: '2024-01-01T00:00:00.000Z',
        create_time: '2024-01-01T00:00:00.000Z',
        workflow_id: 'galaxy-workflow-1',
        history_id: galaxyHistoryId,
        uuid: 'invocation-uuid-1',
        steps: [
          {
            model_class: 'WorkflowInvocationStep',
            id: 'step-1',
            update_time: '2024-01-01T00:00:00.000Z',
            job_id: galaxyJobId,
            workflow_step_id: 'ws-1',
            subworkflow_invocation_id: null,
            state: 'scheduled',
            order_index: 0,
            workflow_step_label: 'step-one',
            workflow_step_uuid: 'wsu-1',
          },
        ],
        outputs: {
          out1: { id: datasetId, src: 'hda', label: 'out1', workflow_step_id: 'ws-1' },
        },
      }
    }

    const galaxyJob: bt.ShowFullJobResponse = {
      model_class: 'Job',
      id: galaxyJobId,
      state: 'ok',
      create_time: '2024-01-01T00:00:00.000Z',
      update_time: '2024-01-01T00:00:00.000Z',
      tool_id: 'test-tool-id',
      exit_code: 0,
      stderr: '',
      stdout: 'Job completed',
      params: {} as Record<string, never>,
    }

    function createGalaxyDataset(datasetId: string): bt.GalaxyDataset {
      return {
        dataset_id: 'galaxy-dataset-1',
        type: 'txt',
        extension: 'txt',
        purged: false,
        deleted: false,
        name: 'Test Dataset',
        file_size: 1024,
        tags: ['tag1', 'tag2'],
        resubmitted: false,
        create_time: '2024-01-01T00:00:00.000Z',
        state: 'ok',
        creating_job: galaxyJobId,
        visible: true,
        history_id: galaxyHistoryId,
        accessible: true,
        uuid: 'dataset-uuid-1',
        metadata_comment_lines: 0,
        metadata_data_lines: 100,
        misc_blurb: '100 lines',
        peek: 'first line of data',
        id: datasetId,
      } as unknown as bt.GalaxyDataset
    }

    const galaxyLayer = createRoutedGalaxyLayer({
      [`api/invocations/${galaxyInvocationId}`]: [
        createCompletedInvocation(galaxyDatasetId1),
        createCompletedInvocation(galaxyDatasetId2),
      ],
      [`api/jobs/${galaxyJobId}`]: galaxyJob,
      [`api/histories/${galaxyHistoryId}/contents/${galaxyDatasetId1}/display`]: createStream(),
      [`api/histories/${galaxyHistoryId}/contents/${galaxyDatasetId1}`]: createGalaxyDataset(galaxyDatasetId1),
      [`api/histories/${galaxyHistoryId}/contents/${galaxyDatasetId2}/display`]: createStream(),
      [`api/histories/${galaxyHistoryId}/contents/${galaxyDatasetId2}`]: createGalaxyDataset(galaxyDatasetId2),
    })

    mockCreateServiceRoleSupabaseClient.mockReturnValue(Effect.succeed(supabase))
    mockUseSyncGalaxyLayer.mockReturnValue(galaxyLayer)

    const task = await loadTask()
    const result = await task.run({ name: 'galaxy:sync-analyses', payload: {}, context: {} })

    expect(result.result).toMatchObject({
      synced: 1,
      failed: 1,
      skipped: 0,
      errors: [{ analysisId: 1, message: expect.stringContaining('analysis_outputs insert failed') }],
    })
    expect(calls.delete).toHaveLength(2)
  })

  it('counts an analysis synced without uploading an output dataset already recorded unchanged', async () => {
    const ownerId = 'owner-uuid-1'
    const analysisId = 1
    const historyId = 10
    const galaxyInvocationId = 'galaxy-invocation-1'
    const galaxyJobId = 'galaxy-job-1'
    const galaxyDatasetId = 'dataset-1'
    const galaxyHistoryId = 'galaxy-history-1'
    const dbJobId = 7
    const dbDatasetId = 20
    const dbOutputId = 30
    const storageObjectId = 'storage-object-1'

    // A world a previous sync already recorded: the job row the invocation's
    // step names, and — through `analysis_outputs`, embedding its dataset —
    // the output dataset the sync would otherwise download and upload again.
    const { supabase, calls, rows } = createStatefulSupabase({
      analyses: [
        {
          id: analysisId,
          state: 'scheduled',
          galaxy_id: galaxyInvocationId,
          history_id: historyId,
          owner_id: ownerId,
          sync_attempts: 0,
        },
      ],
      histories: [{ id: historyId, galaxy_id: galaxyHistoryId }],
      jobs: [
        { id: dbJobId, galaxy_id: galaxyJobId, analysis_id: analysisId, state: 'ok', update_time: '2024-01-01T00:00:00.000Z' },
      ],
      datasets: [
        {
          id: dbDatasetId,
          galaxy_id: galaxyDatasetId,
          dataset_name: 'Test Dataset',
          owner_id: ownerId,
          history_id: historyId,
          storage_object_id: storageObjectId,
          storage_path: 'path/to/file.txt',
        },
      ],
      // PostgREST embeds the dataset row an output points at, and the sync's
      // `eq('datasets.galaxy_id', …)` reads through that embedding.
      analysis_outputs: [
        {
          id: dbOutputId,
          analysis_id: analysisId,
          dataset_id: dbDatasetId,
          job_id: dbJobId,
          state: 'ok',
          datasets: { id: dbDatasetId, galaxy_id: galaxyDatasetId, storage_object_id: storageObjectId },
        },
      ],
      objects: [{ id: storageObjectId, owner: ownerId }],
    })

    const completedInvocation: bt.GalaxyInvocation = {
      model_class: 'WorkflowInvocation',
      id: galaxyInvocationId,
      state: 'completed',
      update_time: '2024-01-01T00:00:00.000Z',
      create_time: '2024-01-01T00:00:00.000Z',
      workflow_id: 'galaxy-workflow-1',
      history_id: galaxyHistoryId,
      uuid: 'invocation-uuid-1',
      steps: [
        {
          model_class: 'WorkflowInvocationStep',
          id: 'step-1',
          update_time: '2024-01-01T00:00:00.000Z',
          job_id: galaxyJobId,
          workflow_step_id: 'ws-1',
          subworkflow_invocation_id: null,
          state: 'scheduled',
          order_index: 0,
          workflow_step_label: 'step-one',
          workflow_step_uuid: 'wsu-1',
        },
      ],
      outputs: {
        out1: { id: galaxyDatasetId, src: 'hda', label: 'out1', workflow_step_id: 'ws-1' },
      },
    }

    const galaxyJob: bt.ShowFullJobResponse = {
      model_class: 'Job',
      id: galaxyJobId,
      state: 'ok',
      create_time: '2024-01-01T00:00:00.000Z',
      update_time: '2024-01-01T00:00:00.000Z',
      tool_id: 'test-tool-id',
      exit_code: 0,
      stderr: '',
      stdout: 'Job completed',
      params: {} as Record<string, never>,
    }

    const galaxyDataset: bt.GalaxyDataset = {
      dataset_id: galaxyDatasetId,
      type: 'txt',
      extension: 'txt',
      purged: false,
      deleted: false,
      name: 'Test Dataset',
      file_size: 1024,
      tags: ['tag1', 'tag2'],
      resubmitted: false,
      create_time: '2024-01-01T00:00:00.000Z',
      state: 'ok',
      creating_job: galaxyJobId,
      visible: true,
      history_id: galaxyHistoryId,
      accessible: true,
      uuid: 'dataset-uuid-1',
      metadata_comment_lines: 0,
      metadata_data_lines: 100,
      misc_blurb: '100 lines',
      peek: 'first line of data',
    }

    // The display route answers with a named refusal: the router matches
    // URLs by substring, so leaving the route out would let a wrongly
    // attempted download be answered from the dataset's own route and fail
    // far from the skip. The recording layer lets the test say what Galaxy
    // was asked for.
    const { layer: galaxyLayer, requests } = createRecordingRoutedGalaxyLayer({
      [`api/invocations/${galaxyInvocationId}`]: completedInvocation,
      [`api/jobs/${galaxyJobId}`]: galaxyJob,
      [`api/histories/${galaxyHistoryId}/contents/${galaxyDatasetId}/display`]: new Error('display route asked: the unchanged output was downloaded'),
      [`api/histories/${galaxyHistoryId}/contents/${galaxyDatasetId}`]: galaxyDataset,
    })

    mockCreateServiceRoleSupabaseClient.mockReturnValue(Effect.succeed(supabase))
    mockUseSyncGalaxyLayer.mockReturnValue(galaxyLayer)

    const task = await loadTask()
    const result = await task.run({ name: 'galaxy:sync-analyses', payload: { analysisId }, context: {} })

    // The sync still counts the analysis as synced
    expect(result.result).toEqual({ synced: 1, failed: 0, skipped: 0, errors: [] })
    expect(rows('analyses')).toEqual([expect.objectContaining({ id: analysisId, state: 'completed', is_sync: true })])

    // It read the dataset from Galaxy — the skip comes after that read, so
    // this is what says the output sync ran at all — but asked for its
    // contents once, and never for its display route.
    const datasetRequests = requests.filter(({ url }) => url.includes(`contents/${galaxyDatasetId}`))
    expect(datasetRequests).toHaveLength(1)
    expect(datasetRequests[0]!.url).not.toContain('display')

    // The lookup found the recorded output through the dotted filter
    expect(calls.eq).toContainEqual(['datasets.galaxy_id', galaxyDatasetId])

    // No new dataset row, no new output row, and no storage object written
    expect(rows('datasets')).toEqual([
      {
        id: dbDatasetId,
        galaxy_id: galaxyDatasetId,
        dataset_name: 'Test Dataset',
        owner_id: ownerId,
        history_id: historyId,
        storage_object_id: storageObjectId,
        storage_path: 'path/to/file.txt',
      },
    ])
    expect(rows('analysis_outputs')).toEqual([
      {
        id: dbOutputId,
        analysis_id: analysisId,
        dataset_id: dbDatasetId,
        job_id: dbJobId,
        state: 'ok',
        datasets: { id: dbDatasetId, galaxy_id: galaxyDatasetId, storage_object_id: storageObjectId },
      },
    ])
    expect(rows('objects')).toEqual([{ id: storageObjectId, owner: ownerId }])
    // No upload was asked for. The module mock is what makes this sayable:
    // the double never sees a storage write, so the rows above cannot fail
    // on a wrong upload by themselves.
    expect(vi.mocked(uploadStreamToStorage)).not.toHaveBeenCalled()
  })

  it('takes up an analysis by its stored sync request and clears the request it was holding (#237)', async () => {
    const ownerId = 'owner-uuid-1'
    const galaxyInvocationId = 'galaxy-invocation-1'
    const galaxyHistoryId = 'galaxy-history-1'

    // The requested row: finished, synced and waiting out a backoff, so
    // nothing but its stored request can take it up.
    const requestedAndBackedOff = {
      id: 1,
      state: 'completed',
      galaxy_id: galaxyInvocationId,
      history_id: 10,
      owner_id: ownerId,
      sync_attempts: 0,
      is_sync: true,
      next_sync_at: '2999-01-01T00:00:00.000Z',
      sync_requested_at: '2026-11-09T00:00:00.000Z',
    }
    // Its request was made after this run's attempt started, so the clear
    // must leave it standing for the next run: this is the `lte` bound.
    const requestedDuringThisSync = {
      id: 2,
      state: 'completed',
      galaxy_id: galaxyInvocationId,
      history_id: 10,
      owner_id: ownerId,
      sync_attempts: 0,
      is_sync: true,
      next_sync_at: '2999-01-01T00:00:00.000Z',
      sync_requested_at: '2999-06-01T00:00:00.000Z',
    }
    // Unsynchronized by state, but waiting out its backoff: not due, with
    // or without a request.
    const backedOffControl = {
      id: 3,
      state: 'scheduled',
      galaxy_id: galaxyInvocationId,
      history_id: 10,
      owner_id: ownerId,
      sync_attempts: 0,
      is_sync: false,
      next_sync_at: '2999-01-01T00:00:00.000Z',
      sync_requested_at: null,
    }
    // A requested row another worker's sync holds the lock of: this run
    // never takes it up, so its older request must survive every other
    // row's clear — a clear is bounded to the analysis that made it (R2).
    const requestedButLockHeld = {
      id: 5,
      state: 'completed',
      galaxy_id: galaxyInvocationId,
      history_id: 10,
      owner_id: ownerId,
      sync_attempts: 0,
      is_sync: true,
      next_sync_at: '2999-03-01T00:00:00.000Z',
      sync_requested_at: '2026-11-01T00:00:00.000Z',
    }
    const dueNow = {
      id: 4,
      state: 'scheduled',
      galaxy_id: galaxyInvocationId,
      history_id: 10,
      owner_id: ownerId,
      sync_attempts: 0,
      is_sync: false,
      next_sync_at: null,
      sync_requested_at: null,
    }
    // The lock answers, one per attempt in take-up order — rows 1, 2, the
    // lock-held 5, then 4, whose null `next_sync_at` sorts last — with the
    // timestamp the real `acquire_sync_lock` answers, and a null for the
    // held one.
    const lockGrantedAt = new Date().toISOString()
    const { supabase, rows } = createStatefulSupabase(
      createSyncWorld([
        requestedAndBackedOff,
        requestedDuringThisSync,
        backedOffControl,
        dueNow,
        requestedButLockHeld,
      ]),
      {
        rpc: [
          { data: lockGrantedAt, error: null },
          { data: lockGrantedAt, error: null },
          { data: null, error: null },
          { data: lockGrantedAt, error: null },
        ],
      },
    )

    const completedInvocation: bt.GalaxyInvocation = {
      model_class: 'WorkflowInvocation',
      id: galaxyInvocationId,
      state: 'completed',
      update_time: '2024-01-01T00:00:00.000Z',
      create_time: '2024-01-01T00:00:00.000Z',
      workflow_id: 'galaxy-workflow-1',
      history_id: galaxyHistoryId,
      uuid: 'invocation-uuid-1',
      steps: [],
    }

    const galaxyLayer = createRoutedGalaxyLayer({
      [`api/invocations/${galaxyInvocationId}`]: completedInvocation,
    })

    mockCreateServiceRoleSupabaseClient.mockReturnValue(Effect.succeed(supabase))
    mockUseSyncGalaxyLayer.mockReturnValue(galaxyLayer)

    const task = await loadTask()
    const result = await task.run({ name: 'galaxy:sync-analyses', payload: {}, context: {} })

    // The page query took up every due row: both requested rows, the
    // lock-held one — which the refused lock turns into a skip the task
    // counts apart from a synced (#238) — and the due one, never the
    // backed-off control.
    expect(result.result).toEqual({ synced: 3, failed: 0, skipped: 1, errors: [] })

    const requestedAt = (id: number) =>
      rows('analyses').find(row => row.id === id)?.sync_requested_at
    // The request the attempt held is spent; the one made during the sync
    // survives it, and the control's row is untouched. The lock-held row's
    // older request survives too: another row's clear must never spend it
    // (R2) — losing it would be #237's bug again.
    expect(requestedAt(1)).toBeNull()
    expect(requestedAt(2)).toBe('2999-06-01T00:00:00.000Z')
    expect(requestedAt(3)).toBeNull()
    expect(requestedAt(5)).toBe('2026-11-01T00:00:00.000Z')
    // Every taken-up row finished its sync, request or none; the lock-held
    // row kept its row exactly as it was.
    expect(rows('analyses').map(row => [row.id, row.state, row.is_sync])).toEqual([
      [1, 'completed', true],
      [2, 'completed', true],
      [3, 'scheduled', false],
      [4, 'completed', true],
      [5, 'completed', true],
    ])
  })
})
