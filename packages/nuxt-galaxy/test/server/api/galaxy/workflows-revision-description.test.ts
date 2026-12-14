import { Effect, Layer } from 'effect'
import { useLogger } from 'evlog'
import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * #87 Q13(a), and #88 Q12. One revision described in one call, for the
 * invoke form and the analysis panel: steps, inputs, tool definitions, and
 * the tools that came back as something other than themselves.
 *
 * The description itself has its own tests; here it is the request — which
 * revision is refused before anything is read, and which status each failure
 * answers with.
 */

const FOO = 'toolshed.g2.bx.psu.edu/repos/iuc/foo/foo/1.2.3+galaxy0'

/** What the description effect answers for the revision asked for. */
const mockDescription = {
  steps: { 1: { id: 1, type: 'tool', tool_id: FOO, tool_version: '1.2.3+galaxy0' } },
  inputs: { 0: { label: 'Input FASTQ', value: '', uuid: 'input-uuid' } },
  tools: { [`${FOO}@1.2.3+galaxy0`]: { model_class: 'Tool', id: FOO, version: '1.2.3+galaxy0' } },
  unavailable: [],
}

class MockGalaxyServiceUnavailable extends Error {
  readonly _tag = 'GalaxyServiceUnavailable'
  constructor(opts: { message: string }) {
    super(opts.message)
  }
}

class MockWorkflowRevisionNotFound extends Error {
  readonly _tag = 'WorkflowRevisionNotFound'
  constructor(opts: { message: string }) {
    super(opts.message)
  }
}

class MockStoredDefinitionStale extends Error {
  readonly _tag = 'StoredDefinitionStale'
  constructor(opts: { message: string }) {
    super(opts.message)
  }
}

class MockStoredDefinitionUnreadable extends Error {
  readonly _tag = 'StoredDefinitionUnreadable'
  constructor(opts: { message: string }) {
    super(opts.message)
  }
}

const mocks = vi.hoisted(() => ({
  workflowDescriptionEffect: vi.fn(),
  useGalaxyCache: vi.fn(),
  /** The route parameters of the request under test. */
  params: { workflowId: 'galaxy-workflow-1', revision: '3' } as Record<string, string | undefined>,
}))

vi.mock('blendtype', () => ({
  toGalaxyServiceUnavailable: <A, E, R>(effect: Effect.Effect<A, E, R>) => effect,
  GalaxyServiceUnavailable: MockGalaxyServiceUnavailable,
  makeGalaxyLayer: vi.fn(() => Layer.empty),
}))

vi.mock('../../../../src/runtime/server/utils/grizzle/workflowDescription', () => ({
  workflowDescriptionEffect: mocks.workflowDescriptionEffect,
  WorkflowRevisionNotFound: MockWorkflowRevisionNotFound,
  StoredDefinitionStale: MockStoredDefinitionStale,
  StoredDefinitionUnreadable: MockStoredDefinitionUnreadable,
}))

vi.mock('../../../../src/runtime/server/utils/drizzle', () => ({
  Drizzle: { layer: Layer.empty },
}))

vi.mock('../../../../src/runtime/server/utils/galaxyCache', () => ({
  useGalaxyCache: mocks.useGalaxyCache,
}))

vi.mock('../../../../src/runtime/server/utils/galaxy', () => ({
  useGalaxyLayer: vi.fn(() => Layer.empty),
}))

vi.mock('h3', async (importOriginal) => {
  const original = await importOriginal<typeof import('h3')>()
  return {
    ...original,
    getRouterParam: vi.fn((_event: unknown, param: string) => mocks.params[param]),
  }
})

async function loadHandler() {
  return (await import('../../../../src/runtime/server/api/galaxy/workflows/[workflowId]/revisions/[revision]/description.get')).default
}

describe('get /api/galaxy/workflows/:workflowId/revisions/:revision/description', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.params = { workflowId: 'galaxy-workflow-1', revision: '3' }
    mocks.workflowDescriptionEffect.mockReturnValue(Effect.succeed(mockDescription))
    mocks.useGalaxyCache.mockReturnValue({})
  })

  it('describes the revision asked for, in one answer with no envelope', async () => {
    const handler = await loadHandler()

    const result = await handler({} as any)

    expect(mocks.workflowDescriptionEffect).toHaveBeenLastCalledWith(
      'galaxy-workflow-1',
      3,
      expect.anything(),
      'https://galaxy.example.com',
      expect.any(String),
    )
    expect(result).toEqual(mockDescription)
  })

  it('names the tools that came back as something else, rather than leaving them out', async () => {
    mocks.workflowDescriptionEffect.mockReturnValue(Effect.succeed({
      ...mockDescription,
      tools: {},
      unavailable: [
        { toolId: FOO, toolVersion: '1.2.3+galaxy0', reason: 'version_mismatch', servedVersion: '1.3.0' },
      ],
    }))

    const handler = await loadHandler()
    const result = await handler({} as any)

    expect(result.unavailable).toEqual([
      { toolId: FOO, toolVersion: '1.2.3+galaxy0', reason: 'version_mismatch', servedVersion: '1.3.0' },
    ])
  })

  // Galaxy's `get_internal_version` indexes a list, so only a non-negative
  // integer names a revision. It is mandatory here on purpose (Q15): the
  // unpinned read answers whatever Galaxy's latest is, which must not be
  // cached, so it is given no route at all.
  it.each([
    ['a word', 'abc'],
    ['a negative index', '-1'],
    ['a fraction', '1.5'],
    ['an empty segment', ''],
    // `Number('10000000000000000001')` is 1e19: not an integer Galaxy can
    // index a list with, and two such requests one apart would build the
    // same cache key and share one permanent entry.
    ['an index past what a number holds exactly', '10000000000000000001'],
  ])('refuses %s as a revision with 400 before asking Galaxy', async (_label, revision) => {
    mocks.params = { workflowId: 'galaxy-workflow-1', revision }

    const handler = await loadHandler()

    await expect(handler({} as any)).rejects.toMatchObject({ statusCode: 400 })
    expect(mocks.workflowDescriptionEffect).not.toHaveBeenCalled()
  })

  it('answers 404 for an empty workflow id, which a middle segment lets through', async () => {
    mocks.params = { workflowId: '', revision: '3' }

    const handler = await loadHandler()

    await expect(handler({} as any)).rejects.toMatchObject({ statusCode: 404 })
    expect(mocks.workflowDescriptionEffect).not.toHaveBeenCalled()
  })

  it('answers 404 when no published version pins that revision', async () => {
    mocks.workflowDescriptionEffect.mockReturnValue(
      Effect.fail(new MockWorkflowRevisionNotFound({ message: 'No published version pins revision 3 of workflow galaxy-workflow-1' })),
    )

    const handler = await loadHandler()

    await expect(handler({} as any)).rejects.toMatchObject({ statusCode: 404 })
  })

  // #88. Neither is a fault of this request's, and both are mended the same
  // way — republish the version — so the sentence is what tells them apart.
  // The alternative, answering a stale or unreadable row with the shape it
  // does hold, is the one thing this endpoint must not do: a graph of the
  // wrong revision looks exactly like a graph of the right one.
  it.each([
    ['a definition that is not the revision the version pinned', MockStoredDefinitionStale],
    ['a definition stored before the schema kept its connections', MockStoredDefinitionUnreadable],
  ])('answers 409 for %s, with the sentence that says which', async (_label, Failure) => {
    mocks.workflowDescriptionEffect.mockReturnValue(
      Effect.fail(new Failure({ message: 'Republish the version.' })),
    )

    const handler = await loadHandler()

    await expect(handler({} as any)).rejects.toMatchObject({
      statusCode: 409,
      statusMessage: 'Republish the version.',
    })
  })

  // The effect asks Galaxy only for tools, and a tool Galaxy fails to answer
  // for is named `unavailable` rather than failing the request, so no 503
  // reaches here (#320). What is left is this server's own fault.
  it.each([
    ['no row for the Galaxy service account', 'GalaxyUserNotFoundError'],
    ['a database read that failed', 'ReadStoredDefinitionError'],
  ])('answers a logged 500 for %s, which is this server\'s fault rather than the caller\'s', async (_label, tag) => {
    mocks.workflowDescriptionEffect.mockReturnValue(
      Effect.fail(Object.assign(new Error('fault'), { _tag: tag })),
    )

    const handler = await loadHandler()

    await expect(handler({} as any)).rejects.toMatchObject({ statusCode: 500 })
    const errors = vi.mocked(useLogger).mock.results.flatMap(result => result.value.error.mock.calls.map(([message]: [string]) => message))
    expect(errors).toContain('workflow description handler failed')
  })
})
