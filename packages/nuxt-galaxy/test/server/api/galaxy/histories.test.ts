import { Effect, Layer } from 'effect'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { mockServerSupabaseClientTag } from '../../mockServices'

const mockGalaxyHistories = [
  { id: 'galaxy-h-1', name: 'History 1', state: 'ok' },
  { id: 'galaxy-h-2', name: 'History 2', state: 'ok' },
]

/**
 * What the `histories` select answers. Each test sets it before calling the
 * handler, so one mock covers the rows, the empty table and the failed query.
 */
let selectResult: unknown = {
  data: [
    { galaxy_id: 'galaxy-h-1' },
    { galaxy_id: 'galaxy-h-2' },
  ],
  error: null,
}

/** What `getHistoryEffect` does with a galaxy id, so a test can make Galaxy fail. */
let resolveHistory: (galaxyId: string) => Effect.Effect<unknown, unknown> = (galaxyId) => {
  const histories: Record<string, unknown> = {
    'galaxy-h-1': { id: 'galaxy-h-1', name: 'History 1', state: 'ok' },
    'galaxy-h-2': { id: 'galaxy-h-2', name: 'History 2', state: 'ok' },
  }
  return Effect.succeed(histories[galaxyId])
}

// The mock tag comes from test/server/mockServices.ts, keyed on the real
// service's id, so a stale id cannot pass for the real one. It is not in
// fixtures.ts: that module imports the real service modules, which would
// evaluate the mock's factory too early (see mockServices.ts).
const MockServerSupabaseClient = mockServerSupabaseClientTag((_event: any) => {
  return Effect.succeed({
    schema: () => ({
      from: () => ({
        select: () => Promise.resolve(selectResult),
      }),
    }),
  })
})

const logError = vi.fn()

// Mock blendtype
vi.mock('blendtype', async () => ({
  // The real tag, not a stand-in: `evlog-effect` builds a Layer keyed on it.
  BlendTypeLogger: (await vi.importActual<typeof import('blendtype')>('blendtype')).BlendTypeLogger,
  getHistoryEffect: vi.fn((galaxyId: string) => resolveHistory(galaxyId)),
  toGalaxyServiceUnavailable: <A, E, R>(effect: Effect.Effect<A, E, R>) => effect,
  makeGalaxyLayer: vi.fn(() => ({})),
}))

// Mock galaxy utility
vi.mock('../../../../src/runtime/server/utils/galaxy', () => ({
  useGalaxyLayer: vi.fn(() => Layer.empty),
}))

// Mock supabase
vi.mock('../../../../src/runtime/server/utils/grizzle/supabase', () => ({
  ServerSupabaseClient: MockServerSupabaseClient,
}))

// `toHttpError` reaches for the request logger; the handler under test has no
// real h3 event behind it.
vi.mock('evlog', () => ({
  useLogger: vi.fn(() => ({
    set: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: logError,
  })),
  log: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}))

const mockEvent = { node: { req: {}, res: {} }, context: {} }

async function callHandler() {
  const handler = (await import('../../../../src/runtime/server/api/galaxy/histories.get')).default
  return handler(mockEvent as any)
}

describe('get /api/galaxy/histories', () => {
  beforeEach(() => {
    logError.mockClear()
    selectResult = {
      data: [
        { galaxy_id: 'galaxy-h-1' },
        { galaxy_id: 'galaxy-h-2' },
      ],
      error: null,
    }
    resolveHistory = (galaxyId) => {
      const histories: Record<string, unknown> = {
        'galaxy-h-1': { id: 'galaxy-h-1', name: 'History 1', state: 'ok' },
        'galaxy-h-2': { id: 'galaxy-h-2', name: 'History 2', state: 'ok' },
      }
      return Effect.succeed(histories[galaxyId])
    }
  })

  it('should fetch histories from Supabase and resolve each from Galaxy', async () => {
    expect(await callHandler()).toEqual(mockGalaxyHistories)
  })

  it('answers an empty list when no history is stored', async () => {
    selectResult = { data: [], error: null }

    expect(await callHandler()).toEqual([])
  })

  it('refuses with 500 and keeps the database error out of the response', async () => {
    selectResult = {
      data: null,
      error: { message: 'relation "galaxy.histories" does not exist', code: '42P01' },
    }

    await expect(callHandler()).rejects.toMatchObject({
      statusCode: 500,
      statusMessage: 'Internal Server Error',
    })

    // the reason is worth keeping, just not worth telling the caller
    expect(logError).toHaveBeenCalledWith(
      'galaxy histories handler failed',
      expect.objectContaining({ cause: expect.stringContaining('42P01') }),
    )
  })

  it('answers 503 rather than 500 when Galaxy is unavailable', async () => {
    resolveHistory = () => Effect.fail({
      _tag: 'GalaxyServiceUnavailable',
      message: 'Galaxy is unavailable',
    })

    await expect(callHandler()).rejects.toMatchObject({
      statusCode: 503,
      statusMessage: 'Galaxy is unavailable',
    })
  })

  it('answers 500 and logs the cause when the handler throws a bug', async () => {
    // A `throw` inside `Effect.gen` is a defect, not a failure, so it is not
    // in the channel `Effect.either` recovered. This request used to reject
    // with a `FiberFailureImpl`, never reach `toHttpError` and write nothing
    // at all — the one class of failure worth seeing was the one class that
    // left no trace (#40). The status was always going to be 500; what the
    // fold over `Exit` buys is the line below it.
    resolveHistory = () => {
      throw new TypeError('boom: a real bug')
    }

    await expect(callHandler()).rejects.toMatchObject({
      statusCode: 500,
      statusMessage: 'Internal Server Error',
    })

    expect(logError).toHaveBeenCalledWith(
      'galaxy histories handler failed',
      expect.objectContaining({ cause: expect.stringContaining('boom: a real bug') }),
    )
  })
})
