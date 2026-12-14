import type { H3Event } from 'h3'
import type { AddressInfo } from 'node:net'
import type { createMockRequestLogger } from '../setup'
import { createServer } from 'node:http'
import { makeGalaxyLayer } from 'blendtype'
import { Effect } from 'effect'
import { useLogger } from 'evlog'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { mockDrizzleTag, mockServerSupabaseClaimsTag, mockServerSupabaseClientTag } from '../mockServices'
import { resetMockStorages } from '../setup'
import { dataInputStep, toolStep, workflowDefinition } from '../workflowDefinition'

/**
 * What each workflow endpoint answers when Galaxy cannot be reached (#320).
 *
 * The endpoints' own tests mock blendtype, so they say what a handler does
 * with a `GalaxyServiceUnavailable` but not whether an unreachable Galaxy
 * produces one. Here blendtype is the real one, its fetch failing at the
 * connection: either at a closed port, or at a fake Galaxy that answers the
 * export and drops every tool lookup, which is how a lookup is reached at
 * all. Only the database and the session are stood in for.
 *
 * Only a 503 from Galaxy becomes `GalaxyServiceUnavailable`; a failed
 * connection carries no status, so the folding handlers answer it with a
 * logged 500, and the description, whose only Galaxy calls are tool lookups,
 * answers 200 with every tool `unreachable`. A Galaxy that does answer 503,
 * on the export or on a tool lookup, is the case these endpoints pass on as
 * 503. The server reference states these, and this file keeps it honest.
 */

const TOOL_ID = 'toolshed.g2.bx.psu.edu/repos/iuc/foo/foo/1.2.3'
const TOOL_VERSION = '1.2.3'
const definition = { ...workflowDefinition({
  0: dataInputStep(0, 'Input'),
  1: toolStep(1, TOOL_ID, TOOL_VERSION),
}), version: 0 }

/** The Galaxy blendtype is pointed at, set per test. */
const galaxy = vi.hoisted(() => ({ url: '' }))

const mocks = vi.hoisted(() => ({
  getRouterParam: vi.fn(),
  readBody: vi.fn(),
  getWorkflowEffect: vi.fn(),
}))

/**
 * A query builder that answers by what was selected: the Galaxy service
 * user for the bare `select()` (a join, so keyed by table name), the stored
 * definition for the description's read, and no published version for the
 * publish's.
 */
function drizzleQuery(fields?: Record<string, unknown>) {
  const rows = fields === undefined
    ? [{ user: { id: 1, email: 'admin@example.org' }, instances: { id: 1, url: galaxy.url } }]
    : 'definition' in fields
      ? [{ definition, revisionUuid: definition.uuid }]
      : []
  const chain = {
    from: () => chain,
    innerJoin: () => chain,
    where: () => chain,
    then: (resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) =>
      Promise.resolve(rows).then(resolve, reject),
  }
  return chain
}

const MockDrizzle = mockDrizzleTag({ select: drizzleQuery })
/** The user-scoped client: only the publish's insert reaches it. */
const supabase = vi.hoisted(() => ({ schema: vi.fn() }))
const MockServerSupabaseClient = mockServerSupabaseClientTag(() => Effect.succeed(supabase))
const MockServerSupabaseClaims = mockServerSupabaseClaimsTag(() => Effect.succeed({ id: 'admin-uuid' }))

vi.mock('../../../src/runtime/server/utils/galaxy', () => ({
  // a layer per call, so each test reaches the Galaxy it set
  useGalaxyLayer: () => makeGalaxyLayer({ url: galaxy.url, apiKey: 'test-api-key' }),
}))

vi.mock('../../../src/runtime/server/utils/drizzle', () => ({ Drizzle: MockDrizzle }))

vi.mock('../../../src/runtime/server/utils/grizzle/supabase', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../../src/runtime/server/utils/grizzle/supabase')>()
  return {
    ...original,
    ServerSupabaseClient: MockServerSupabaseClient,
    ServerSupabaseClaims: MockServerSupabaseClaims,
  }
})

// the version row the state endpoint reads; the publish uses the real module
vi.mock('../../../src/runtime/server/utils/grizzle/workflows', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../../src/runtime/server/utils/grizzle/workflows')>()
  return { ...original, getWorkflowEffect: mocks.getWorkflowEffect }
})

vi.mock('h3', async (importOriginal) => {
  const original = await importOriginal<typeof import('h3')>()
  return { ...original, getRouterParam: mocks.getRouterParam, readBody: mocks.readBody }
})

/** A port nothing listens on: the connection is refused. */
const CLOSED = 'http://127.0.0.1:1'

/** Requests the fake Galaxy received, by path without the query. */
const received: string[] = []

/**
 * How the fake Galaxy fails, set per test: drop the connection on every tool
 * lookup, or answer 503 on the export or on every tool lookup.
 */
const failure = { mode: 'drop' as 'drop' | '503 export' | '503 tool' }

/**
 * A Galaxy that answers the stored workflow and its export, and fails as
 * `failure.mode` says.
 */
const fakeGalaxy = createServer((req, res) => {
  const path = (req.url ?? '').split('?')[0]!
  received.push(path)
  const isTool = path.startsWith('/api/tools/')
  if (isTool && failure.mode === 'drop') {
    req.socket.destroy()
    return
  }
  res.setHeader('content-type', 'application/json')
  if ((isTool && failure.mode === '503 tool') || (path.endsWith('/download') && failure.mode === '503 export')) {
    res.statusCode = 503
    res.end('{"err_msg":"Service Unavailable"}')
    return
  }
  if (path === '/api/workflows/galaxy-wf-1/download') {
    res.end(JSON.stringify(definition))
    return
  }
  if (path === '/api/workflows/galaxy-wf-1') {
    res.end(JSON.stringify({ id: 'galaxy-wf-1', name: definition.name, deleted: false }))
    return
  }
  res.statusCode = 404
  res.end('{}')
})
let reachable = ''

beforeAll(async () => {
  await new Promise<void>(resolve => fakeGalaxy.listen(0, '127.0.0.1', resolve))
  reachable = `http://127.0.0.1:${(fakeGalaxy.address() as AddressInfo).port}`
})

afterAll(async () => {
  await new Promise(resolve => fakeGalaxy.close(resolve))
})

const event = { path: '/api/test', method: 'GET' } as H3Event

/** The status a handler answers, whether it resolves or throws. */
async function statusOf(run: () => Promise<unknown>): Promise<{ status: number, body?: unknown }> {
  try {
    return { status: 200, body: await run() }
  }
  catch (error) {
    return { status: (error as { statusCode: number }).statusCode }
  }
}

/** Whether any request logger this test handed out logged `message`. */
function logged(message: string): boolean {
  return vi.mocked(useLogger).mock.results.some(result =>
    (result.value as ReturnType<typeof createMockRequestLogger>).error.mock.calls.some(([logMessage]) => logMessage === message))
}

/** Whether the fake Galaxy was asked about a tool. */
function lookedUpATool(): boolean {
  return received.some(path => path.startsWith('/api/tools/'))
}

/** The state endpoint is addressed by the version row's id, not Galaxy's. */
function addressTheVersionRow(): void {
  mocks.getRouterParam.mockImplementation((_event: unknown, name: string) => name === 'workflowId' ? '7' : undefined)
}

/** Each folding endpoint, with the name its 500 is logged under. */
const folding = [
  {
    endpoint: 'the publish',
    load: async () => (await import('../../../src/runtime/server/api/db/workflows.post')).default,
    fault: 'publish version handler failed',
    setUp: () => {},
  },
  {
    endpoint: 'the version state',
    load: async () => (await import('../../../src/runtime/server/api/db/workflows/[workflowId]/state.get')).default,
    fault: 'version state handler failed',
    setUp: addressTheVersionRow,
  },
  {
    endpoint: 'the tools check',
    load: async () => (await import('../../../src/runtime/server/api/galaxy/workflows/[workflowId]/revisions/[revision]/tools.get')).default,
    fault: 'galaxy revision tools handler failed',
    setUp: () => {},
  },
]

async function loadDescription() {
  return (await import('../../../src/runtime/server/api/galaxy/workflows/[workflowId]/revisions/[revision]/description.get')).default
}

describe('an unreachable Galaxy, through blendtype\'s real fetch', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    resetMockStorages()
    received.length = 0
    failure.mode = 'drop'
    const params: Record<string, string> = { workflowId: 'galaxy-wf-1', revision: '0' }
    mocks.getRouterParam.mockImplementation((_event: unknown, name: string) => params[name])
    mocks.readBody.mockResolvedValue({ galaxyId: 'galaxy-wf-1', name: 'satelliteFinder', label: '0.11' })
    mocks.getWorkflowEffect.mockReturnValue(Effect.succeed({
      id: 7,
      galaxyId: 'galaxy-wf-1',
      revision: 0,
      revisionUuid: definition.uuid,
    }))
  })

  describe('at a closed port', () => {
    beforeEach(() => {
      galaxy.url = CLOSED
    })

    it.each(folding)('fails $endpoint with a logged 500, not a 503', async ({ load, fault, setUp }) => {
      setUp()
      const handler = await load()
      expect(await statusOf(() => handler(event))).toEqual({ status: 500 })
      expect(logged(fault)).toBe(true)
    })

    it('answers the description 200, naming every tool unreachable', async () => {
      const handler = await loadDescription()
      const answer = await statusOf(() => handler(event))
      expect(answer.status).toBe(200)
      expect(answer.body).toMatchObject({
        tools: {},
        unavailable: [{ toolId: TOOL_ID, toolVersion: TOOL_VERSION, reason: 'unreachable' }],
      })
    })
  })

  describe('dropping the connection on a tool lookup, after answering the export', () => {
    beforeEach(() => {
      galaxy.url = reachable
    })

    it.each(folding)('fails $endpoint with a logged 500, not a 503', async ({ load, fault, setUp }) => {
      setUp()
      const handler = await load()
      expect(await statusOf(() => handler(event))).toEqual({ status: 500 })
      expect(logged(fault)).toBe(true)
      // the export was answered, so it is the lookup that failed
      expect(received).toContain('/api/workflows/galaxy-wf-1/download')
      expect(lookedUpATool()).toBe(true)
      // and the publish stopped there, before the insert
      expect(supabase.schema).not.toHaveBeenCalled()
    })
  })

  // The other side of the line: Galaxy's own 503 is the one answer these
  // endpoints pass on as 503, whichever call it comes back on.
  describe.each(['503 export', '503 tool'] as const)('galaxy answering %s', (mode) => {
    beforeEach(() => {
      galaxy.url = reachable
      failure.mode = mode
    })

    it.each(folding)('answers $endpoint 503', async ({ load, setUp }) => {
      setUp()
      const handler = await load()
      expect(await statusOf(() => handler(event))).toEqual({ status: 503 })
      expect(lookedUpATool()).toBe(mode === '503 tool')
    })
  })
})
