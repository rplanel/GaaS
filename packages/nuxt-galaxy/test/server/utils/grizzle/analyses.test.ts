import type { GalaxyDataset, GalaxyWorkflowParameters } from 'blendtype'
import { GalaxyFetch } from 'blendtype'
import { and, eq, sql } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { Effect, Layer } from 'effect'
import { describe, expect, it, vi } from 'vitest'
import { analyses } from '../../../../src/runtime/server/db/schema/galaxy/analyses'
import { analysisInputs } from '../../../../src/runtime/server/db/schema/galaxy/analysisInputs'
import { analysisMonitoring } from '../../../../src/runtime/server/db/schema/galaxy/analysisMonitoring'
import { datasets } from '../../../../src/runtime/server/db/schema/galaxy/datasets'
import { histories } from '../../../../src/runtime/server/db/schema/galaxy/histories'
import {
  AnalysisNotFoundError,
  deleteAnalysis,
  DeleteAnalysisError,
  getAllAnalyses,
  GetAnalysisError,
  getHistoryAnalysis,
  insertAnalysis,
  InsertAnalysisError,
  isInvocationTerminalState,
  markAnalysisSyncRequested,
  MarkSyncRequestedError,
  NotAnInvocationError,
  runAnalysis,
} from '../../../../src/runtime/server/utils/grizzle/analyses'
import { AnalysisFiles, RemoveAnalysisFilesError } from '../../../../src/runtime/server/utils/grizzle/analysisFiles'
import { finalizeAnalysisMonitoringEffect } from '../../../../src/runtime/server/utils/grizzle/analysisMonitoring'
import { UpdateInputDatasetError } from '../../../../src/runtime/server/utils/grizzle/datasets/input'
import {
  createFailingGalaxyLayer,
  createLogCaptureLayer,
  createMockDrizzle,
  createMockDrizzleResult,
  createMockGalaxyLayer,
  createRecordingGalaxyLayer,
  createRoutedGalaxyLayer,
  expectFailure,
  expectFailureOf,
  expectSuccess,
  mockDbAnalysis,
  mockDbHistory,
  mockDrizzleInsertRejects,
  mockDrizzleSelectRejects,
  mockDrizzleUpdateRejects,
  mockGalaxyDataset,
  mockGalaxyHistory,
  mockGalaxyInvocation,
} from '../../fixtures'

describe('isInvocationTerminalState', () => {
  it('should return true for terminal invocation states', () => {
    expect(isInvocationTerminalState('cancelled')).toBe(true)
    expect(isInvocationTerminalState('failed')).toBe(true)
    expect(isInvocationTerminalState('completed')).toBe(true)
  })

  it('should return false for non-terminal invocation states', () => {
    expect(isInvocationTerminalState('new')).toBe(false)
    expect(isInvocationTerminalState('requires_materialization')).toBe(false)
    expect(isInvocationTerminalState('ready')).toBe(false)
    expect(isInvocationTerminalState('scheduled')).toBe(false)
    expect(isInvocationTerminalState('cancelling')).toBe(false)
  })
})

/** One Galaxy request as `runAnalysis` made it, body included. */
interface RecordedRequest {
  url: string
  body: Record<string, unknown> | undefined
}

/**
 * A Galaxy layer that records the body of every request and answers each one
 * from `answer`. The shared `createRecordingGalaxyLayer` keeps the method and
 * the URL only, and what #48 and #293 have to see is in the body.
 */
function createBodyRecordingGalaxyLayer(answer: (url: string) => unknown): { requests: RecordedRequest[], layer: Layer.Layer<GalaxyFetch> } {
  const requests: RecordedRequest[] = []
  return {
    requests,
    layer: Layer.succeed(
      GalaxyFetch,
      (async (url: string, options?: { body?: Record<string, unknown> }) => {
        requests.push({ url, body: options?.body })
        return answer(url)
      }) as unknown as GalaxyFetch['Service'],
    ),
  }
}

/**
 * #48. Galaxy invokes the latest revision of a stored workflow unless the
 * request names one, and until now the request named none: a save in Galaxy's
 * editor after the row was written changed what the next analysis ran, under
 * the same name and version. The revision the row is pinned to is the
 * `version` its export carried, stored as `revision`, and it now travels in
 * two places: the invocation, so that it is what runs, and the analysis row,
 * so that it is known afterwards.
 */
describe('runAnalysis', () => {
  const galaxyWorkflow = { galaxyId: 'galaxy-wf-1', revision: 3 }

  function start(layer: Layer.Layer<GalaxyFetch>, drizzle: ReturnType<typeof createMockDrizzle>) {
    return runAnalysis(
      'Test Analysis',
      'galaxy-history-1',
      galaxyWorkflow,
      1,
      1,
      'owner-uuid-1',
      {},
      {},
      {},
    ).pipe(
      Effect.provide(drizzle.layer),
      Effect.provide(layer),
      Effect.runPromise,
    )
  }

  it('names the revision the row is pinned to in the invocation it asks Galaxy for', async () => {
    const drizzle = createMockDrizzle()
    drizzle.setResult([{ insertedId: 1 }])
    const galaxy = createBodyRecordingGalaxyLayer(() => mockGalaxyInvocation)

    await start(galaxy.layer, drizzle)

    const invocation = galaxy.requests.find(request => request.url === 'api/workflows/galaxy-wf-1/invocations')
    expect(invocation?.body).toMatchObject({ history_id: 'galaxy-history-1', version: 3 })
  })

  it('records the revision it started on the analysis row', async () => {
    const drizzle = createMockDrizzle()
    drizzle.setResult([{ insertedId: 1 }])
    const galaxy = createBodyRecordingGalaxyLayer(() => mockGalaxyInvocation)

    const result = await start(galaxy.layer, drizzle)

    expect(result.id).toBe(1)
    expect(drizzle.mock.insert).toHaveBeenCalledWith(analyses)
    const analysisValues = drizzle.mock.insert.mock.results[0]?.value.values.mock.calls[0]?.[0]
    expect(analysisValues).toMatchObject({ workflowId: 1, workflowRevision: 3 })
  })
})

/**
 * #324. A workflow parameter's value is kept on the analysis where the
 * request sent it, in `parameters`, and sent to Galaxy bare under `inputs`,
 * as Galaxy's 26.1 schema documents. It is not also sent in Galaxy's
 * `parameters`, whose per-step spelling for it the same schema calls legacy.
 */
describe('runAnalysis: a workflow parameter\'s value', () => {
  it('goes to Galaxy bare under inputs, and stays in the parameters the row keeps', async () => {
    const drizzle = createMockDrizzle()
    drizzle.setResult([{ insertedId: 1 }])
    const galaxy = createBodyRecordingGalaxyLayer(() => mockGalaxyInvocation)
    // step 3 is a workflow parameter left empty: no value, and not sent in
    // Galaxy's legacy spelling either, where Galaxy would take the '' over
    // the step's default
    const parameters = { 1: { input: 5 }, 2: { cutoff: '10' }, 3: { input: '' } } as unknown as GalaxyWorkflowParameters

    await runAnalysis(
      'Test Analysis',
      'galaxy-history-1',
      { galaxyId: 'galaxy-wf-1', revision: 3 },
      1,
      1,
      'owner-uuid-1',
      { 0: { galaxyId: 'galaxy-dataset-1', datasetId: 9 } },
      parameters,
      {},
      undefined,
      { steps: ['1', '3'], values: { 1: 5 } },
    ).pipe(
      Effect.provide(drizzle.layer),
      Effect.provide(galaxy.layer),
      Effect.runPromise,
    )

    const invocation = galaxy.requests.find(request => request.url === 'api/workflows/galaxy-wf-1/invocations')
    expect(invocation?.body).toMatchObject({
      inputs: { 0: { id: 'galaxy-dataset-1', src: 'hda' }, 1: 5 },
      parameters: { 2: { cutoff: '10' } },
    })
    expect(Object.keys((invocation?.body as { parameters: object }).parameters)).toEqual(['2'])
    expect(Object.keys((invocation?.body as { inputs: object }).inputs)).toEqual(['0', '1'])
    const analysisValues = drizzle.mock.insert.mock.results[0]?.value.values.mock.calls[0]?.[0]
    expect(analysisValues).toMatchObject({ parameters: { 1: { input: 5 }, 2: { cutoff: '10' }, 3: { input: '' } } })
  })
})

/**
 * #261. The start stores the invocation it reads back on the fresh analysis
 * row, and every later sync reads it. #260 refused an answer that is not an
 * invocation on the sync's path; the start stored whatever came back, so a
 * maintenance page Galaxy answered at that moment sat in
 * `analyses.invocation` from the analysis's first second.
 */
describe('runAnalysis: the invocation it stores', () => {
  function start(invocationAnswer: unknown, drizzle: ReturnType<typeof createMockDrizzle>, messages: string[] = []) {
    // the invoke is answered with an invocation either way: what is refused is
    // the answer to the read that follows, `api/invocations/<id>`
    const galaxy = createBodyRecordingGalaxyLayer(url => url.startsWith('api/invocations/') ? invocationAnswer : mockGalaxyInvocation)
    return runAnalysis(
      'Test Analysis',
      'galaxy-history-1',
      { galaxyId: 'galaxy-wf-1', revision: 3 },
      1,
      1,
      'owner-uuid-1',
      {},
      {},
      {},
    ).pipe(
      Effect.provide(drizzle.layer),
      Effect.provide(galaxy.layer),
      Effect.provide(createLogCaptureLayer(messages)),
      Effect.runPromiseExit,
    )
  }

  /** The one error line the refusal wrote. */
  function refusalLog(messages: string[]) {
    const errors = messages.filter(message => message.startsWith('[ERROR]'))
    expect(errors).toHaveLength(1)
    return errors[0]!
  }

  // The caller reads the error's message, so it says what failed in the
  // caller's words; what Galaxy sent is for the log.
  it('refuses a text body, writes no analysis row, and logs what came back', async () => {
    const drizzle = createMockDrizzle()
    drizzle.setResult([{ insertedId: 1 }])
    const page = '<html>\n  <body>Galaxy is down for maintenance</body>\n</html>'
    const messages: string[] = []

    const exit = await start(page, drizzle, messages)

    expectFailureOf(exit, NotAnInvocationError, (error) => {
      expect(error.message).toBe('Galaxy did not confirm that the analysis started')
    })
    expect(drizzle.mock.insert).not.toHaveBeenCalled()
    const log = refusalLog(messages)
    expect(log).toContain('invocation answer is not an invocation')
    expect(log).toContain(`galaxyInvocationId="${mockGalaxyInvocation.id}"`)
    expect(log).toContain(
      `galaxyAnswer=${JSON.stringify(`a text body of ${page.length} characters: "<html> <body>Galaxy is down for maintenance</body> </html>"`)}`,
    )
  })

  it.each([
    ['no steps', { ...mockGalaxyInvocation, steps: undefined }, 'an object whose state is "scheduled" and whose steps are none'],
    ['a state Galaxy never sends', { ...mockGalaxyInvocation, state: 'Service Unavailable' }, 'an object whose state is "Service Unavailable" and whose steps are an array'],
  ])('refuses an object with %s and writes no analysis row', async (_, answer, description) => {
    const drizzle = createMockDrizzle()
    drizzle.setResult([{ insertedId: 1 }])
    const messages: string[] = []

    const exit = await start(answer, drizzle, messages)

    expectFailureOf(exit, NotAnInvocationError, () => {})
    expect(drizzle.mock.insert).not.toHaveBeenCalled()
    expect(refusalLog(messages)).toContain(`galaxyAnswer=${JSON.stringify(description)}`)
  })

  // Read without `step_details`, right after the invoke: 26.1 schedules the
  // steps later, so `steps` is there and empty, and the state is `new`.
  it('stores an invocation Galaxy has not scheduled yet', async () => {
    const drizzle = createMockDrizzle()
    drizzle.setResult([{ insertedId: 1 }])
    const fresh = { ...mockGalaxyInvocation, state: 'new', steps: [] }

    expectSuccess(await start(fresh, drizzle), () => {})

    const analysisValues = drizzle.mock.insert.mock.results[0]?.value.values.mock.calls[0]?.[0]
    expect(analysisValues).toMatchObject({ invocation: fresh })
  })

  // The shape galaxy.pasteur.fr (26.1.2) answered on 2026-12-14 for this read,
  // without `step_details`, on ten invocations: the same top-level and step
  // keys, values made up (!320 R1).
  it('stores an invocation in the shape a real Galaxy answers', async () => {
    const drizzle = createMockDrizzle()
    drizzle.setResult([{ insertedId: 1 }])
    const step = {
      action: null,
      id: 'step-1',
      implicit_collection_jobs_id: null,
      job_id: 'job-1',
      jobs: [],
      model_class: 'WorkflowInvocationStep',
      order_index: 0,
      output_collections: {},
      outputs: {},
      state: 'scheduled',
      subworkflow_invocation_id: null,
      update_time: '2026-12-14T10:00:00.000000',
      workflow_step_id: 'workflow-step-1',
      workflow_step_label: null,
      workflow_step_uuid: '5f0c1c4e-0000-4000-8000-000000000001',
    }
    const real = {
      create_time: '2026-12-14T10:00:00.000000',
      history_id: 'galaxy-history-1',
      id: 'galaxy-invocation-1',
      input_step_parameters: {},
      inputs: {},
      landing_uuid: null,
      messages: [],
      model_class: 'WorkflowInvocation',
      on_complete: [],
      output_collections: {},
      output_values: {},
      outputs: {},
      state: 'completed',
      steps: [step, { ...step, id: 'step-2', order_index: 1 }],
      update_time: '2026-12-14T10:05:00.000000',
      uuid: '5f0c1c4e-0000-4000-8000-000000000002',
      workflow_id: 'galaxy-wf-1',
    }

    expectSuccess(await start(real, drizzle), () => {})

    const analysisValues = drizzle.mock.insert.mock.results[0]?.value.values.mock.calls[0]?.[0]
    expect(analysisValues).toMatchObject({ invocation: real })
  })
})

/**
 * #291. The start reads from Galaxy the dataset each input was given and
 * records the input with the state Galaxy reports. The sync reads again only
 * the inputs whose state has not ended, so a dataset whose upload had already
 * finished gets Galaxy's metadata here or never.
 */
describe('runAnalysis: the inputs', () => {
  const okTabular: GalaxyDataset = {
    ...mockGalaxyDataset,
    state: 'ok',
    extension: 'tabular',
    metadata_data_lines: 3,
    metadata_column_types: ['str', 'int'],
    metadata_column_names: ['gene', 'count'],
    misc_blurb: '3 lines',
    peek: 'gene\tcount',
  }

  function start(drizzle: ReturnType<typeof createMockDrizzle>, galaxy = createRoutedGalaxyLayer({ 'contents/gd-in': okTabular, 'invocations': mockGalaxyInvocation })) {
    return runAnalysis(
      'Test Analysis',
      'galaxy-history-1',
      { galaxyId: 'galaxy-wf-1', revision: 3 },
      1,
      1,
      'owner-uuid-1',
      { 0: { galaxyId: 'gd-in', datasetId: 9 } },
      {},
      {},
    ).pipe(
      Effect.provide(drizzle.layer),
      Effect.provide(galaxy),
      Effect.runPromiseExit,
    )
  }

  // #293. Galaxy 25.0 made `DataRequestHda` a strict model holding `src` and
  // `id` alone, and 26.1 refuses an invocation whose dataset input carries
  // anything else, so the row GaaS stores the dataset in stays on this side.
  it('sends Galaxy each input as the dataset alone, with no key of GaaS\'s own', async () => {
    const drizzle = createMockDrizzle()
    drizzle.setResult([{ insertedId: 1 }])
    const galaxy = createBodyRecordingGalaxyLayer(url => url.includes('contents/gd-in') ? okTabular : mockGalaxyInvocation)

    expectSuccess(await start(drizzle, galaxy.layer), () => {})

    const invocation = galaxy.requests.find(request => request.url === 'api/workflows/galaxy-wf-1/invocations')
    const inputs = invocation?.body?.inputs as Record<string, Record<string, unknown>>
    expect(inputs).toEqual({ 0: { id: 'gd-in', src: 'hda' } })
    for (const input of Object.values(inputs)) {
      expect(Object.keys(input).filter(key => !['id', 'src', 'uuid'].includes(key))).toEqual([])
    }
  })

  // `runAnalysis` builds the Galaxy inputs from the map rather than passing
  // them through, so it is what keeps each one on its step (R2) and records
  // every input, not the first (R3). The steps skip a number, as they do when
  // a parameter input sits between two dataset inputs.
  it('keeps each input on its step and records one input row per input', async () => {
    const drizzle = createMockDrizzle()
    drizzle.setResult([{ insertedId: 1 }])
    const galaxy = createBodyRecordingGalaxyLayer(url => url.includes('contents/gd-') ? okTabular : mockGalaxyInvocation)

    const exit = await runAnalysis(
      'Test Analysis',
      'galaxy-history-1',
      { galaxyId: 'galaxy-wf-1', revision: 3 },
      1,
      1,
      'owner-uuid-1',
      { 1: { galaxyId: 'gd-a', datasetId: 9 }, 3: { galaxyId: 'gd-b', datasetId: 12 } },
      {},
      {},
    ).pipe(
      Effect.provide(drizzle.layer),
      Effect.provide(galaxy.layer),
      Effect.runPromiseExit,
    )
    expectSuccess(exit, () => {})

    const invocation = galaxy.requests.find(request => request.url === 'api/workflows/galaxy-wf-1/invocations')
    expect(invocation?.body?.inputs).toEqual({
      1: { id: 'gd-a', src: 'hda' },
      3: { id: 'gd-b', src: 'hda' },
    })
    const inputRows = drizzle.mock.insert.mock.calls
      .map((call: unknown[], index: number) => call[0] === analysisInputs
        ? drizzle.mock.insert.mock.results[index]?.value.values.mock.calls[0]?.[0]
        : undefined)
      .filter((values: unknown) => values !== undefined)
    expect(inputRows).toEqual(expect.arrayContaining([
      { analysisId: 1, datasetId: 9, state: 'ok' },
      { analysisId: 1, datasetId: 12, state: 'ok' },
    ]))
    expect(inputRows).toHaveLength(2)
  })

  /** The insert of the input row, among the analysis's and its monitoring record's. */
  function inputInsert(drizzle: ReturnType<typeof createMockDrizzle>) {
    const index = drizzle.mock.insert.mock.calls.findIndex((call: unknown[]) => call[0] === analysisInputs)
    return index === -1
      ? undefined
      : {
          values: drizzle.mock.insert.mock.results[index]?.value.values.mock.calls[0]?.[0],
          order: drizzle.mock.insert.mock.invocationCallOrder[index]!,
        }
  }

  it('records Galaxy\'s metadata on the row of the dataset each input was given', async () => {
    const drizzle = createMockDrizzle()
    drizzle.setResult([{ insertedId: 1 }])

    expectSuccess(await start(drizzle), () => {})

    expect(drizzle.mock.update).toHaveBeenCalledWith(datasets)
    const datasetUpdate = drizzle.mock.update.mock.results[0]?.value
    expect(datasetUpdate.set).toHaveBeenCalledWith({
      galaxyMetadata: {
        extension: 'tabular',
        data_lines: 3,
        column_types: ['str', 'int'],
        column_names: ['gene', 'count'],
        misc_blurb: '3 lines',
        peek: 'gene\tcount',
      },
    })
    expect(datasetUpdate.where).toHaveBeenCalledWith(eq(datasets.id, 9))
  })

  // As the sync writes the metadata before the state: an input row is never
  // recorded `ok` over a dataset row that lacks Galaxy's metadata.
  it('writes the metadata before it records the input with the state Galaxy reports', async () => {
    const drizzle = createMockDrizzle()
    drizzle.setResult([{ insertedId: 1 }])

    expectSuccess(await start(drizzle), () => {})

    const input = inputInsert(drizzle)
    expect(input?.values).toEqual({ analysisId: 1, datasetId: 9, state: 'ok' })
    expect(drizzle.mock.update).toHaveBeenCalledWith(datasets)
    expect(drizzle.mock.update.mock.invocationCallOrder[0]).toBeLessThan(input!.order)
  })

  it('fails when the metadata write is refused, recording no input row', async () => {
    const drizzle = createMockDrizzle()
    drizzle.setResult([{ insertedId: 1 }])
    drizzle.mock.update.mockImplementation(mockDrizzleUpdateRejects(['set', 'where'], new Error('refused')))

    const exit = await start(drizzle)

    expectFailureOf(exit, UpdateInputDatasetError, error => expect(error.message).toMatch(/refused/))
    expect(inputInsert(drizzle)).toBeUndefined()
  })
})

describe('insertAnalysis', () => {
  it('should insert an analysis and return the inserted id', async () => {
    const drizzle = createMockDrizzle()
    drizzle.setResult([{ insertedId: 1 }])

    const result = await insertAnalysis({
      name: 'Test Analysis',
      historyId: 1,
      workflowId: 1,
      state: 'scheduled',
      galaxyId: 'galaxy-invocation-1',
      ownerId: 'owner-uuid-1',
      parameters: {},
      datamap: {},
      invocation: mockGalaxyInvocation as any,
    }).pipe(
      Effect.provide(drizzle.layer),
      Effect.runPromise,
    )

    expect(result).toEqual({ insertedId: 1 })
    expect(drizzle.mock.transaction).toHaveBeenCalledTimes(1)
    expect(drizzle.mock.insert).toHaveBeenCalled()
  })

  it('refuses an insert that returned no row', async () => {
    // the row was just written, so none coming back means the database broke
    // a promise rather than that anything was legitimately absent
    const drizzle = createMockDrizzle()
    drizzle.setResult([])

    const exit = await insertAnalysis({
      name: 'Test Analysis',
      historyId: 1,
      workflowId: 1,
      state: 'scheduled',
      galaxyId: 'galaxy-invocation-1',
      ownerId: 'owner-uuid-1',
      parameters: {},
      datamap: {},
      invocation: mockGalaxyInvocation as any,
    }).pipe(
      Effect.provide(drizzle.layer),
      Effect.runPromiseExit,
    )

    expectFailure(exit, (error) => {
      expect((error as { message: string }).message).toContain('Expected exactly one row')
    })
  })

  it('should insert a monitoring row with pending outcome when inserting an analysis', async () => {
    const drizzle = createMockDrizzle()
    drizzle.setResult([{ insertedId: 1 }])

    await insertAnalysis({
      name: 'Test Analysis',
      historyId: 1,
      workflowId: 2,
      state: 'scheduled',
      galaxyId: 'galaxy-invocation-1',
      ownerId: 'owner-uuid-1',
      parameters: {},
      datamap: {},
      invocation: mockGalaxyInvocation as any,
    }).pipe(
      Effect.provide(drizzle.layer),
      Effect.runPromise,
    )

    expect(drizzle.mock.transaction).toHaveBeenCalledTimes(1)
    expect(drizzle.mock.insert).toHaveBeenCalledTimes(2)
    expect(drizzle.mock.insert).toHaveBeenCalledWith(analysisMonitoring)
    const monitoringValues = drizzle.mock.insert.mock.results[1]?.value.values.mock.calls[0]?.[0]
    expect(monitoringValues).toMatchObject({
      analysisId: 1,
      ownerId: 'owner-uuid-1',
      workflowId: 2,
      name: 'Test Analysis',
      galaxyInvocationId: 'galaxy-invocation-1',
      outcome: 'pending',
    })
  })

  it('should write workflow snapshot values to the monitoring row', async () => {
    const drizzle = createMockDrizzle()
    drizzle.setResult([{ insertedId: 1 }])

    await insertAnalysis({
      name: 'Test Analysis',
      historyId: 1,
      workflowId: 2,
      state: 'scheduled',
      galaxyId: 'galaxy-invocation-1',
      ownerId: 'owner-uuid-1',
      parameters: {},
      datamap: {},
      invocation: mockGalaxyInvocation as any,
    }, {
      workflowName: 'My Workflow',
      galaxyWorkflowId: 'galaxy-wf-1',
      workflowVersion: '1.0',
    }).pipe(
      Effect.provide(drizzle.layer),
      Effect.runPromise,
    )

    expect(drizzle.mock.transaction).toHaveBeenCalledTimes(1)
    expect(drizzle.mock.insert).toHaveBeenCalledTimes(2)
    expect(drizzle.mock.insert).toHaveBeenCalledWith(analysisMonitoring)
    const monitoringValues = drizzle.mock.insert.mock.results[1]?.value.values.mock.calls[0]?.[0]
    expect(monitoringValues).toMatchObject({
      analysisId: 1,
      ownerId: 'owner-uuid-1',
      workflowId: 2,
      name: 'Test Analysis',
      galaxyInvocationId: 'galaxy-invocation-1',
      outcome: 'pending',
      workflowName: 'My Workflow',
      galaxyWorkflowId: 'galaxy-wf-1',
      workflowVersion: '1.0',
    })
  })

  it('should persist NULL snapshot columns when no snapshot is provided (D-05)', async () => {
    const drizzle = createMockDrizzle()
    drizzle.setResult([{ insertedId: 1 }])

    const result = await insertAnalysis({
      name: 'Test Analysis',
      historyId: 1,
      workflowId: 2,
      state: 'scheduled',
      galaxyId: 'galaxy-invocation-1',
      ownerId: 'owner-uuid-1',
      parameters: {},
      datamap: {},
      invocation: mockGalaxyInvocation as any,
    }).pipe(
      Effect.provide(drizzle.layer),
      Effect.runPromise,
    )

    expect(result).toEqual({ insertedId: 1 })
    const monitoringValues = drizzle.mock.insert.mock.results[1]?.value.values.mock.calls[0]?.[0]
    expect(monitoringValues.workflowName).toBeNull()
    expect(monitoringValues.galaxyWorkflowId).toBeNull()
    expect(monitoringValues.workflowVersion).toBeNull()
  })

  it('should fail with InsertAnalysisError on database error', async () => {
    const drizzle = createMockDrizzle()
    drizzle.mock.insert.mockImplementation(mockDrizzleInsertRejects(['values', 'returning'], new Error('Insert failed')))

    const exit = await insertAnalysis({
      name: 'Test',
      historyId: 1,
      workflowId: 1,
      state: 'scheduled',
      galaxyId: 'galaxy-inv-1',
      ownerId: 'owner-uuid-1',
      parameters: {},
      datamap: {},
      invocation: mockGalaxyInvocation as any,
    }).pipe(
      Effect.provide(drizzle.layer),
      Effect.runPromiseExit,
    )

    expectFailure(exit, (error) => {
      expect(error).toBeInstanceOf(InsertAnalysisError)
    })
  })

  // #247, R4. The second of the two nested `Effect.runPromise` runs inside
  // a transaction, pinned like the delete path's (its own test sits in the
  // `deleteAnalysis` describe below). Since the v4 bump (#249)
  // `runPromise` rejects with the tagged error itself, so the message the
  // outer `tryPromise` embeds reads `InsertAnalysisMonitoringError: …`. On
  // v3 the rejection was a `FiberFailure` wrapping it, and the message
  // carried a `(FiberFailure) ` prefix.
  it('embeds the nested monitoring insert failure as the tagged error, with no FiberFailure prefix', async () => {
    const drizzle = createMockDrizzle()
    // the analysis insert succeeds, then the monitoring insert refuses, so
    // the nested run is what fails — not the write before it
    drizzle.mock.insert
      .mockImplementationOnce(() => createMockDrizzleResult([{ insertedId: 1 }]))
      .mockImplementationOnce(mockDrizzleInsertRejects(
        ['values', 'returning'],
        new Error('monitoring insert refused'),
      ))

    const exit = await insertAnalysis({
      name: 'Test',
      historyId: 1,
      workflowId: 1,
      state: 'scheduled',
      galaxyId: 'galaxy-inv-1',
      ownerId: 'owner-uuid-1',
      parameters: {},
      datamap: {},
      invocation: mockGalaxyInvocation as any,
    }).pipe(
      Effect.provide(drizzle.layer),
      Effect.runPromiseExit,
    )

    expectFailure(exit, (error) => {
      expect(error).toBeInstanceOf(InsertAnalysisError)
      expect((error as InsertAnalysisError).message).toContain(
        'Error inserting analysis: InsertAnalysisMonitoringError: Error inserting analysis monitoring: Error: monitoring insert refused',
      )
    })
  })
})

describe('getAllAnalyses', () => {
  it('should return all analyses for an owner', async () => {
    const drizzle = createMockDrizzle()
    const analysesResult = [mockDbAnalysis, { ...mockDbAnalysis, id: 2 }]
    drizzle.setResult(analysesResult)

    const result = await getAllAnalyses('owner-uuid-1').pipe(
      Effect.provide(drizzle.layer),
      Effect.runPromise,
    )

    expect(result).toEqual(analysesResult)
  })

  it('should return empty array when no analyses exist', async () => {
    const drizzle = createMockDrizzle()
    drizzle.setResult([])

    const result = await getAllAnalyses('owner-uuid-1').pipe(
      Effect.provide(drizzle.layer),
      Effect.runPromise,
    )

    expect(result).toEqual([])
  })

  // `GetAnalysisError` is shared by several queries in this file. This
  // assertion used to live on `getAnalysis`; it moved here when that function
  // was deleted, so the class keeps a test against a caller that still exists.
  it('should fail with GetAnalysisError on database error', async () => {
    const drizzle = createMockDrizzle()
    drizzle.mock.select.mockImplementation(mockDrizzleSelectRejects(['from', 'where'], new Error('DB error')))

    const exit = await getAllAnalyses('owner-uuid-1').pipe(
      Effect.provide(drizzle.layer),
      Effect.runPromiseExit,
    )

    expectFailure(exit, (error) => {
      expect(error).toBeInstanceOf(GetAnalysisError)
    })
  })
})

describe('getHistoryAnalysis', () => {
  it('should return analysis+history join when found', async () => {
    const drizzle = createMockDrizzle()
    const joinResult = {
      analyses: mockDbAnalysis,
      histories: mockDbHistory,
    }
    drizzle.setResult([joinResult])

    const result = await getHistoryAnalysis(1, 'owner-uuid-1').pipe(
      Effect.provide(drizzle.layer),
      Effect.runPromise,
    )

    expect(result).toEqual(joinResult)
  })

  it('should return null when not found', async () => {
    const drizzle = createMockDrizzle()
    drizzle.setResult([])

    const result = await getHistoryAnalysis(999, 'owner-uuid-1').pipe(
      Effect.provide(drizzle.layer),
      Effect.runPromise,
    )

    expect(result).toBeNull()
  })
})

/**
 * An `AnalysisFiles` that records every `remove` it is asked for, and fails
 * each one with `failure` when it is given one. It answers that it removed
 * every path, or `removed` when it is given that.
 */
function createRecordingAnalysisFiles(failure?: RemoveAnalysisFilesError, removed?: number) {
  const removals: string[][] = []
  const layer = Layer.succeed(AnalysisFiles, AnalysisFiles.of({
    remove: paths => Effect.suspend(() => {
      removals.push([...paths])
      return failure ? Effect.fail(failure) : Effect.succeed(removed ?? paths.length)
    }),
  }))
  return { removals, layer }
}

describe('deleteAnalysis', () => {
  /**
   * Configures the drizzle mock so the delete path resolves. The selects
   * answer in the order `deleteAnalysis` makes them:
   * - the history+analysis join (`getHistoryAnalysis`)
   * - the storage paths of the history's datasets
   * - the analysis row, read in the transaction
   * update answers the monitoring finalize, delete the history delete. The
   * default transaction callback passes the root `mock`, so update/delete
   * land on `drizzle.mock.update` / `drizzle.mock.delete` unless overridden.
   */
  function setupDeletePath(
    drizzle: ReturnType<typeof createMockDrizzle>,
    {
      updateResult = [{ updatedId: 5 }],
      deleteResult = [{ id: 1 }],
      storagePaths = [] as { storagePath: string }[],
      analysisRow = [mockDbAnalysis] as unknown[],
    }: {
      updateResult?: unknown
      deleteResult?: unknown
      storagePaths?: { storagePath: string }[]
      analysisRow?: unknown[]
    } = {},
  ) {
    const selects = [
      [{ analyses: mockDbAnalysis, histories: mockDbHistory }],
      storagePaths,
      analysisRow,
    ]
    let select = 0
    drizzle.mock.select.mockImplementation(() => createMockDrizzleResult(selects[select++] ?? []))
    drizzle.mock.update.mockImplementation(() => createMockDrizzleResult(updateResult))
    drizzle.mock.delete.mockImplementation(() => createMockDrizzleResult(deleteResult))
  }

  function run(
    drizzle: ReturnType<typeof createMockDrizzle>,
    galaxyLayer: Layer.Layer<GalaxyFetch>,
    files: Layer.Layer<AnalysisFiles> = createRecordingAnalysisFiles().layer,
    logs: Layer.Layer<never> = Layer.empty,
  ) {
    return deleteAnalysis(1, 'owner-uuid-1').pipe(
      Effect.provide(drizzle.layer),
      Effect.provide(galaxyLayer),
      Effect.provide(files),
      Effect.provide(logs),
      Effect.runPromiseExit,
    )
  }

  it('deletes the Galaxy history, then finalizes monitoring and deletes the history row in one transaction', async () => {
    const drizzle = createMockDrizzle()
    setupDeletePath(drizzle)

    const exit = await run(drizzle, createMockGalaxyLayer(mockGalaxyHistory))

    expectSuccess(exit, () => {})
    expect(drizzle.mock.transaction).toHaveBeenCalledTimes(1)
    expect(drizzle.mock.update).toHaveBeenCalledWith(analysisMonitoring)
    // #265: the analysis goes with its history, by cascade, and not the
    // other way round — deleting the analysis row left the history behind.
    expect(drizzle.mock.delete).toHaveBeenCalledWith(histories)
    expect(drizzle.mock.delete).not.toHaveBeenCalledWith(analyses)
  })

  it('deletes the history row by its id and the caller as its owner', async () => {
    const drizzle = createMockDrizzle()
    setupDeletePath(drizzle)

    await run(drizzle, createMockGalaxyLayer(mockGalaxyHistory))

    const historyDelete = drizzle.mock.delete.mock.results[0]?.value
    expect(historyDelete.where).toHaveBeenCalledWith(and(
      eq(histories.id, mockDbHistory.id),
      eq(histories.ownerId, 'owner-uuid-1'),
    ))
  })

  // The endpoint answers what this returns; its answer stays the analysis
  // row, not the history row the delete now returns.
  it('answers the deleted analysis row', async () => {
    const drizzle = createMockDrizzle()
    setupDeletePath(drizzle, { deleteResult: [mockDbHistory] })

    const exit = await run(drizzle, createMockGalaxyLayer(mockGalaxyHistory))

    expectSuccess(exit, (value) => {
      expect(value).toEqual([mockDbAnalysis])
    })
  })

  it('should finalize the monitoring row instead of deleting it (migration-survival intent)', async () => {
    const drizzle = createMockDrizzle()
    setupDeletePath(drizzle, { updateResult: [{ updatedId: 5 }] })

    await run(drizzle, createMockGalaxyLayer(mockGalaxyHistory))

    // The monitoring row is finalized (updated to cancelled), never deleted.
    expect(drizzle.mock.update).toHaveBeenCalledWith(analysisMonitoring)
    const setCall = drizzle.mock.update.mock.results[0]?.value.set.mock.calls[0]?.[0]
    expect(setCall).toMatchObject({
      outcome: 'cancelled',
      completedAt: expect.any(Date) as unknown,
    })
    expect(drizzle.mock.delete).toHaveBeenCalledTimes(1)
    expect(drizzle.mock.delete).not.toHaveBeenCalledWith(analysisMonitoring)
  })

  // No row of the caller's: the id names no analysis, or another owner's (#206).
  it('fails with AnalysisNotFoundError when the caller has no analysis of that id', async () => {
    const drizzle = createMockDrizzle()
    drizzle.setResult([]) // no analysis found
    const files = createRecordingAnalysisFiles()

    const exit = await run(drizzle, createMockGalaxyLayer(mockGalaxyHistory), files.layer)

    expectFailure(exit, (error) => {
      expect(error).toBeInstanceOf(AnalysisNotFoundError)
      expect((error as AnalysisNotFoundError).message).toBe('Analysis not found')
    })
    expect(drizzle.mock.transaction).not.toHaveBeenCalled()
    expect(files.removals).toEqual([])
  })

  // The server reaches the database without row level security, so the
  // lookup's owner filter is all that keeps a caller from purging another
  // owner's Galaxy history; the 404 alone cannot tell (#206, decision 2; !216, R2).
  it('looks the analysis up by its id and the caller as its owner', async () => {
    const drizzle = createMockDrizzle()
    setupDeletePath(drizzle)

    await run(drizzle, createMockGalaxyLayer(mockGalaxyHistory))

    const lookup = drizzle.mock.select.mock.results[0]?.value
    expect(lookup.where).toHaveBeenCalledWith(and(
      eq(analyses.id, 1),
      eq(analyses.ownerId, 'owner-uuid-1'),
    ))
  })

  // A failed write is the server's fault, unlike an analysis already gone:
  // it keeps its own tag, which the handler answers as a logged 500 (!216, R1).
  it('fails with DeleteAnalysisError when the transaction fails, and removes no file', async () => {
    const drizzle = createMockDrizzle()
    setupDeletePath(drizzle, { storagePaths: [{ storagePath: 'h/d/out.tsv' }] })
    drizzle.mock.transaction.mockImplementation(() => Promise.reject(new Error('connection reset')))
    const files = createRecordingAnalysisFiles()

    const exit = await run(drizzle, createMockGalaxyLayer(mockGalaxyHistory), files.layer)

    expectFailure(exit, (error) => {
      expect(error).toBeInstanceOf(DeleteAnalysisError)
      expect((error as DeleteAnalysisError).message).toContain('connection reset')
    })
    // A file removed while its rows stay would leave a live analysis with
    // no files: removing a file cascades to its dataset row (#265).
    expect(files.removals).toEqual([])
  })

  // #247. The nested `Effect.runPromise` that runs the monitoring finalize
  // inside the transaction (`analyses.ts`), pinned by its rejection's text.
  // Since the v4 bump (#249) that run rejects with the tagged error itself,
  // so the message the outer `tryPromise` embeds reads
  // `FinalizeAnalysisMonitoringError: …`. On v3 the rejection was a
  // `FiberFailure` wrapping it, and the message carried a
  // `(FiberFailure) ` prefix.
  it('embeds the nested monitoring finalize failure as the tagged error, with no FiberFailure prefix', async () => {
    const drizzle = createMockDrizzle()
    setupDeletePath(drizzle)
    // the finalize's own update refuses, so the nested run is what fails —
    // not the lookup before it, and not the whole transaction rejecting
    drizzle.mock.update.mockImplementation(mockDrizzleUpdateRejects(
      ['set', 'where', 'returning'],
      new Error('monitoring update refused'),
    ))

    const exit = await run(drizzle, createMockGalaxyLayer(mockGalaxyHistory))

    expectFailure(exit, (error) => {
      expect(error).toBeInstanceOf(DeleteAnalysisError)
      expect((error as DeleteAnalysisError).message).toContain(
        'Error deleting analysis: FinalizeAnalysisMonitoringError: Error finalizing analysis monitoring: Error: monitoring update refused',
      )
    })
  })

  // Two deletes of one analysis can both find its row; the later one's
  // transaction then deletes no history row, and the analysis is gone all
  // the same.
  it('fails with AnalysisNotFoundError when the history delete removes no row, and removes no file', async () => {
    const drizzle = createMockDrizzle()
    setupDeletePath(drizzle, { deleteResult: [], storagePaths: [{ storagePath: 'h/d/out.tsv' }] })
    const files = createRecordingAnalysisFiles()

    const exit = await run(drizzle, createMockGalaxyLayer(mockGalaxyHistory), files.layer)

    expectFailure(exit, (error) => {
      expect(error).toBeInstanceOf(AnalysisNotFoundError)
      expect((error as AnalysisNotFoundError).message).toBe('Analysis not found')
    })
    expect(files.removals).toEqual([])
  })

  it('removes the stored files of the history\'s datasets in one call', async () => {
    const drizzle = createMockDrizzle()
    setupDeletePath(drizzle, {
      storagePaths: [{ storagePath: 'h/d1/out.tsv' }, { storagePath: 'h/d2/report.html' }],
    })
    const files = createRecordingAnalysisFiles()

    const exit = await run(drizzle, createMockGalaxyLayer(mockGalaxyHistory), files.layer)

    expectSuccess(exit, () => {})
    expect(files.removals).toEqual([['h/d1/out.tsv', 'h/d2/report.html']])
  })

  it('reads the storage paths of the history\'s datasets only', async () => {
    const drizzle = createMockDrizzle()
    setupDeletePath(drizzle)

    await run(drizzle, createMockGalaxyLayer(mockGalaxyHistory))

    // which rows are a Datasets-page file is the database's to say; the
    // database test proves that half (`test/server/db/deleteAnalysis.test.ts`)
    // the mock takes no arguments in its type, so its calls are typed `[]`
    expect((drizzle.mock.select.mock.calls[1] as unknown[] | undefined)?.[0]).toEqual({ storagePath: datasets.storagePath })
    expect(drizzle.mock.select.mock.results[1]?.value.from).toHaveBeenCalledWith(datasets)
    // R1: the read is narrowed to the deleted analysis's history, and to
    // nothing wider such as the owner: those are the caller's own files, so
    // the bucket's policy would let a wider read remove them all
    const where = new PgDialect().sqlToQuery(drizzle.mock.select.mock.results[1]?.value.where.mock.calls[0]?.[0])
    expect(where.sql.startsWith('(("galaxy"."datasets"."history_id" = $1) and ')).toBe(true)
    expect(where.params[0]).toBe(mockDbHistory.id)
    expect(where.sql).not.toContain('owner_id')
  })

  // R3: the read does not depend on the purge, so it runs before it: a read
  // that fails leaves the Galaxy history as it was, and the analysis too.
  it('reads the stored files before Galaxy is asked for anything', async () => {
    const drizzle = createMockDrizzle()
    setupDeletePath(drizzle)
    const lookup = drizzle.mock.select.getMockImplementation()!
    let select = 0
    drizzle.mock.select.mockImplementation(() => select++ === 1
      ? mockDrizzleSelectRejects(['from', 'where'], new Error('connection reset'))()
      : lookup())
    const galaxy = createRecordingGalaxyLayer(() => mockGalaxyHistory)

    const exit = await run(drizzle, galaxy.layer)

    expectFailure(exit, (error) => {
      expect(error).toBeInstanceOf(DeleteAnalysisError)
    })
    expect(galaxy.calls).toEqual([])
    expect(drizzle.mock.transaction).not.toHaveBeenCalled()
  })

  // Storage answers a removal the caller's session may not make with no
  // error and nothing removed, so the count is what tells.
  it('warns when storage removed fewer files than it was asked to', async () => {
    const drizzle = createMockDrizzle()
    setupDeletePath(drizzle, {
      storagePaths: [{ storagePath: 'h/d1/out.tsv' }, { storagePath: 'h/d2/report.html' }],
    })
    const files = createRecordingAnalysisFiles(undefined, 1)
    const messages: string[] = []

    const exit = await run(drizzle, createMockGalaxyLayer(mockGalaxyHistory), files.layer, createLogCaptureLayer(messages))

    expectSuccess(exit, () => {})
    const warnings = messages.filter(message => message.startsWith('[WARN'))
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain('analysis files partly removed')
    expect(warnings[0]).toContain('paths=2')
    expect(warnings[0]).toContain('removed=1')
    expect(warnings[0]).not.toContain('h/d1')
  })

  it('does not warn when storage removed every file', async () => {
    const drizzle = createMockDrizzle()
    setupDeletePath(drizzle, { storagePaths: [{ storagePath: 'h/d1/out.tsv' }] })
    const messages: string[] = []

    await run(drizzle, createMockGalaxyLayer(mockGalaxyHistory), createRecordingAnalysisFiles().layer, createLogCaptureLayer(messages))

    expect(messages.filter(message => message.startsWith('[WARN') || message.startsWith('[ERROR]'))).toEqual([])
  })

  it('removes the files after the transaction commits', async () => {
    const drizzle = createMockDrizzle()
    setupDeletePath(drizzle, { storagePaths: [{ storagePath: 'h/d1/out.tsv' }] })
    const order: string[] = []
    const commit = drizzle.mock.transaction.getMockImplementation()!
    drizzle.mock.transaction.mockImplementation(async (cb) => {
      const value = await commit(cb)
      order.push('commit')
      return value
    })
    const files = Layer.succeed(AnalysisFiles, AnalysisFiles.of({
      remove: paths => Effect.sync(() => {
        order.push('remove')
        return paths.length
      }),
    }))

    await run(drizzle, createMockGalaxyLayer(mockGalaxyHistory), files)

    expect(order).toEqual(['commit', 'remove'])
  })

  it('makes no removal call for a history with no stored file', async () => {
    const drizzle = createMockDrizzle()
    setupDeletePath(drizzle, { storagePaths: [] })
    const files = createRecordingAnalysisFiles()

    const exit = await run(drizzle, createMockGalaxyLayer(mockGalaxyHistory), files.layer)

    expectSuccess(exit, () => {})
    expect(files.removals).toEqual([])
  })

  // The analysis is gone either way; leftover files are a leak no user sees.
  it('logs a failed removal and still succeeds, naming no path', async () => {
    const drizzle = createMockDrizzle()
    setupDeletePath(drizzle, {
      storagePaths: [{ storagePath: 'h/d1/out.tsv' }, { storagePath: 'h/d2/report.html' }],
    })
    const files = createRecordingAnalysisFiles(new RemoveAnalysisFilesError({ message: 'storage down at h/d1/out.tsv' }))
    const messages: string[] = []

    const exit = await run(drizzle, createMockGalaxyLayer(mockGalaxyHistory), files.layer, createLogCaptureLayer(messages))

    expectSuccess(exit, (value) => {
      expect(value).toEqual([mockDbAnalysis])
    })
    const errors = messages.filter(message => message.startsWith('[ERROR]'))
    expect(errors).toHaveLength(1)
    expect(errors[0]).toContain('analysis files not removed')
    expect(errors[0]).toContain('analysisId=1')
    expect(errors[0]).toContain('paths=2')
    expect(errors[0]).toContain('error="RemoveAnalysisFilesError"')
    expect(errors[0]).not.toContain('h/d1')
  })

  it('finalizes only a pending row, guarded by outcome + analysisId + ownerId (D-08/D-09)', async () => {
    const drizzle = createMockDrizzle()
    setupDeletePath(drizzle, { updateResult: [{ updatedId: 5 }] })

    await run(drizzle, createMockGalaxyLayer(mockGalaxyHistory))

    const whereCall = drizzle.mock.update.mock.results[0]?.value.where.mock.calls[0]?.[0]
    expect(whereCall).toEqual(and(
      eq(analysisMonitoring.analysisId, 1),
      eq(analysisMonitoring.ownerId, 'owner-uuid-1'),
      eq(analysisMonitoring.outcome, 'pending'),
    ))
  })

  it('returns undefined (not a numeric count) when the pending-guarded update matches 0 rows', async () => {
    const drizzle = createMockDrizzle()
    drizzle.mock.update.mockImplementation(() => createMockDrizzleResult([]))

    const finalized = await finalizeAnalysisMonitoringEffect(1, 'owner-uuid-1', drizzle.mock as never)
      .pipe(Effect.runPromise)

    // Drizzle `.returning()` yields rows, not counts: a 0-row no-op is undefined.
    expect(finalized).toBeUndefined()
  })

  it('treats a 0-row finalize match as a no-op and still deletes the analysis without throwing', async () => {
    const drizzle = createMockDrizzle()
    setupDeletePath(drizzle, { updateResult: [] })

    const exit = await run(drizzle, createMockGalaxyLayer(mockGalaxyHistory))

    expectSuccess(exit, (value) => {
      expect(value).toEqual([mockDbAnalysis])
    })
    // The update ran (matched 0 rows) and was a no-op — no throw, delete proceeds.
    expect(drizzle.mock.update).toHaveBeenCalledTimes(1)
  })

  it('runs the finalize UPDATE before the history DELETE inside the same transaction (D-08)', async () => {
    const drizzle = createMockDrizzle()
    setupDeletePath(drizzle)
    const order: string[] = []
    drizzle.mock.update.mockImplementation(() => {
      order.push('update')
      return createMockDrizzleResult([{ updatedId: 5 }])
    })
    drizzle.mock.delete.mockImplementation(() => {
      order.push('delete')
      return createMockDrizzleResult([{ id: 1 }])
    })

    await run(drizzle, createMockGalaxyLayer(mockGalaxyHistory))

    // The finalize must run while `analysis_id` is still set (the ON DELETE SET
    // NULL FK would otherwise null it after the cascade).
    expect(order).toEqual(['update', 'delete'])
    expect(drizzle.mock.transaction).toHaveBeenCalledTimes(1)
  })

  it('never overwrites a real terminal outcome (success) with cancelled (D-09)', async () => {
    const drizzle = createMockDrizzle()
    // Row already at a real terminal outcome -> pending-guard matches 0 rows -> no-op.
    setupDeletePath(drizzle, { updateResult: [] })

    const exit = await run(drizzle, createMockGalaxyLayer(mockGalaxyHistory))

    expectSuccess(exit, () => {})
    // The pending guard is what protects a `success` row from being rewritten.
    const setCall = drizzle.mock.update.mock.results[0]?.value.set.mock.calls[0]?.[0]
    expect(setCall).toMatchObject({ outcome: 'cancelled' })
    const whereCall = drizzle.mock.update.mock.results[0]?.value.where.mock.calls[0]?.[0]
    expect(whereCall).toEqual(and(
      eq(analysisMonitoring.analysisId, 1),
      eq(analysisMonitoring.ownerId, 'owner-uuid-1'),
      eq(analysisMonitoring.outcome, 'pending'),
    ))
  })

  it('does not finalize, delete or remove files when the Galaxy history delete fails (D-07, transaction unreached)', async () => {
    const drizzle = createMockDrizzle()
    setupDeletePath(drizzle, { storagePaths: [{ storagePath: 'h/d/out.tsv' }] })
    const files = createRecordingAnalysisFiles()

    const exit = await run(drizzle, createFailingGalaxyLayer(new Error('Galaxy down')), files.layer)

    // The Galaxy failure propagates; the DB transaction is never entered.
    expectFailure(exit, (error) => {
      expect(error).toBeTruthy()
    })
    expect(drizzle.mock.transaction).not.toHaveBeenCalled()
    expect(drizzle.mock.update).not.toHaveBeenCalled()
    expect(drizzle.mock.delete).not.toHaveBeenCalled()
    expect(files.removals).toEqual([])
  })

  it('runs the finalize and the deletes on the transaction client, not the root mock (distinct tx, D-04/D-07)', async () => {
    const drizzle = createMockDrizzle()
    const tx = {
      // A transaction client exposes the whole query surface; this test
      // drives the analysis read, the finalize and the delete through it.
      select: vi.fn(() => createMockDrizzleResult([mockDbAnalysis])),
      insert: vi.fn(() => createMockDrizzleResult([])),
      update: vi.fn(() => createMockDrizzleResult([{ updatedId: 5 }])),
      delete: vi.fn(() => createMockDrizzleResult([{ id: 1 }])),
    }
    setupDeletePath(drizzle)
    drizzle.mock.transaction.mockImplementation((cb: (client: typeof tx) => Promise<unknown>) => cb(tx))

    const exit = await run(drizzle, createMockGalaxyLayer(mockGalaxyHistory))

    expectSuccess(exit, (value) => {
      expect(value).toEqual([mockDbAnalysis])
    })
    // The helper finalizes on the passed tx, never the root mock.
    expect(tx.update).toHaveBeenCalledWith(analysisMonitoring)
    expect(drizzle.mock.update).not.toHaveBeenCalled()
    expect(tx.delete).toHaveBeenCalledWith(histories)
    expect(drizzle.mock.delete).not.toHaveBeenCalled()
  })
})

/**
 * #237. The on-demand sync endpoint stores its request on the analysis row
 * before it wakes the task, so a request outlives the run that drops it.
 * This is what the endpoint writes, and all it writes: `sync_requested_at`
 * is a request, not sync state, so the write is nothing but the column and
 * the database's own clock.
 */
describe('markAnalysisSyncRequested', () => {
  it('writes sync_requested_at on the analysis row with the database clock', async () => {
    const drizzle = createMockDrizzle()

    await Effect.runPromise(markAnalysisSyncRequested(7).pipe(Effect.provide(drizzle.layer)))

    expect(drizzle.mock.update).toHaveBeenCalledWith(analyses)
    const chain = drizzle.mock.update.mock.results[0]!.value
    // `now()` server-side, not a clock the handler read: the request's
    // timestamp must be the database's, whatever the server's zone.
    expect(chain.set).toHaveBeenCalledWith({ syncRequestedAt: sql`now()` })
    expect(chain.where).toHaveBeenCalledWith(eq(analyses.id, 7))
  })

  it('fails as MarkSyncRequestedError when the write is refused', async () => {
    const drizzle = createMockDrizzle()
    drizzle.mock.update.mockImplementation(
      mockDrizzleUpdateRejects(['set', 'where'], new Error('permission denied')),
    )

    const error = await Effect.runPromise(
      markAnalysisSyncRequested(7).pipe(Effect.provide(drizzle.layer), Effect.flip),
    )

    expect(error).toBeInstanceOf(MarkSyncRequestedError)
  })
})
