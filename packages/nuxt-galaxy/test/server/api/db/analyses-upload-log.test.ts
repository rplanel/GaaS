import type { H3Event } from 'h3'
import { inspect } from 'node:util'
import { useRuntimeConfig } from '#imports'
import { serverSupabaseClient } from '#supabase/server'
import { GalaxyFetch } from 'blendtype'
import { Effect, Layer } from 'effect'
import { log, useLogger } from 'evlog'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useGalaxyLayer } from '../../../../src/runtime/server/utils/galaxy'
import { createMockSupabaseClient, mockSupabaseUser } from '../../fixtures'
import { createMockRequestLogger } from '../../setup'
import { dataInputStep, workflowDefinition } from '../../workflowDefinition'

/**
 * #255, through the handler. `analyses.test.ts` mocks the upload away, and
 * `datasets.test.ts` hands the upload's cause to `toHttpError` itself, so
 * neither runs what `POST /api/db/analyses` puts between the two:
 * `Effect.onError` and its discard, `toGalaxyServiceUnavailable`, and
 * `runGalaxyEffect`'s logger. Here the upload is the real one, on the blob
 * path, with `UrlFetch`, `withoutUrl` and `toHttpError` real too; what is
 * mocked is only what stands between the request and the upload.
 *
 * #267 uses the same set-up for an upload Galaxy refuses, on the URL path.
 */

const STORAGE_OBJECT_ID = 'storage-object-255'
const token = 'eyJhbGciOiJIUzI1NiJ9.c2lnbmVkLXVybC10b2tlbi1mb3ItMjU1.Zm9vYmFyYmF6cXV4MDEyMzQ1Njc4OQ'
const signedUrl = `https://project.supabase.co/storage/v1/object/sign/analysis_files/user/reads.fastq?token=${token}`

const mocks = vi.hoisted(() => {
  // `getStorageObject`'s query, `select().from().where().then(...)`, answered
  // with the one row it looks for
  const storageObjectQuery = {
    from: () => storageObjectQuery,
    where: () => storageObjectQuery,
    then: (resolve: (rows: unknown) => unknown) =>
      Promise.resolve(resolve([{ id: 'storage-object-255', name: 'user/reads.fastq' }])),
  }
  return {
    drizzle: { select: () => storageObjectQuery },
    getWorkflowEffect: vi.fn(),
    addHistoryEffect: vi.fn(),
    discardPreparedHistoryEffect: vi.fn(),
    checkGalaxyHealthEffect: vi.fn(),
    readBody: vi.fn(),
  }
})

vi.mock('../../../../src/runtime/server/utils/drizzle.js', async (importOriginal) => {
  const { mockDrizzleTag } = await import('../../mockServices')
  return {
    ...await importOriginal<typeof import('../../../../src/runtime/server/utils/drizzle')>(),
    Drizzle: mockDrizzleTag(mocks.drizzle),
  }
})

// Nothing reaches Galaxy before the input is read, and the read is what fails.
// A test that needs Galaxy to answer hands it a layer of its own (#267).
vi.mock('../../../../src/runtime/server/utils/galaxy.js', async importOriginal => ({
  ...await importOriginal<typeof import('../../../../src/runtime/server/utils/galaxy')>(),
  useGalaxyLayer: vi.fn(() => Layer.empty),
}))

vi.mock('../../../../src/runtime/server/utils/health.js', async importOriginal => ({
  ...await importOriginal<typeof import('../../../../src/runtime/server/utils/health')>(),
  checkGalaxyHealthEffect: mocks.checkGalaxyHealthEffect,
}))

vi.mock('../../../../src/runtime/server/utils/grizzle/workflows', async importOriginal => ({
  ...await importOriginal<typeof import('../../../../src/runtime/server/utils/grizzle/workflows')>(),
  getWorkflowEffect: mocks.getWorkflowEffect,
}))

vi.mock('../../../../src/runtime/server/utils/grizzle/histories', async importOriginal => ({
  ...await importOriginal<typeof import('../../../../src/runtime/server/utils/grizzle/histories')>(),
  addHistoryEffect: mocks.addHistoryEffect,
  discardPreparedHistoryEffect: mocks.discardPreparedHistoryEffect,
}))

vi.mock('h3', async importOriginal => ({
  ...await importOriginal<typeof import('h3')>(),
  readBody: mocks.readBody,
}))

const event = { path: '/api/db/analyses', method: 'POST' } as H3Event

async function loadHandler() {
  return (await import('../../../../src/runtime/server/api/db/analyses.post')).default
}

/** Every call made on the request's logger, and on evlog's global one, as text. */
function everythingLogged(requestLog: ReturnType<typeof createMockRequestLogger>): string {
  const calls = Object.fromEntries(
    Object.entries(requestLog).map(([method, fn]) => [method, fn.mock.calls]),
  )
  return inspect({
    ...calls,
    auditDeny: requestLog.audit.deny.mock.calls,
    global: Object.fromEntries(Object.entries(vi.mocked(log)).map(([method, fn]) => [method, vi.mocked(fn).mock.calls])),
  }, { depth: 10 })
}

describe('post /api/db/analyses, when an input cannot be read from storage', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    // the blob path: the server reads the input through its signed URL
    const config = useRuntimeConfig()
    vi.mocked(useRuntimeConfig).mockReturnValue({
      ...config,
      public: { ...config.public, galaxy: { ...config.public.galaxy, useBlobUpload: true } },
    })
    // the session user and the signed URL, through the real
    // `ServerSupabaseClient` layer, `getSupabaseUser` and `createSignedUrl`
    vi.mocked(serverSupabaseClient).mockResolvedValue(createMockSupabaseClient({
      storageResult: { data: { signedUrl }, error: null },
    }) as any)
    mocks.checkGalaxyHealthEffect.mockReturnValue(Effect.succeed({ status: 'up', maintenance: null }))
    mocks.getWorkflowEffect.mockReturnValue(Effect.succeed({
      id: 1,
      name: 'Test Workflow',
      galaxyId: 'galaxy-wf-1',
      versionKey: '1.0',
      revision: 0,
      active: true,
      definition: workflowDefinition({ 0: dataInputStep(0, 'Input FASTQ') }),
    }))
    mocks.addHistoryEffect.mockReturnValue(Effect.succeed({ id: 1, galaxyId: 'galaxy-history-1' }))
    mocks.discardPreparedHistoryEffect.mockReturnValue(Effect.void)
    mocks.readBody.mockResolvedValue({
      name: 'Test Analysis',
      datamap: { 0: { storage_object_id: STORAGE_OBJECT_ID } },
      parameters: {},
      workflowId: 1,
    })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it.each([
    // undici's rejection for a URL it cannot parse quotes the URL
    ['the fetch rejects', async (url: string) => {
      throw new TypeError(`Failed to parse URL from ${url}`)
    }],
    ['the body is empty', async () => new Response('')],
    // a body that fails half-way, its error quoting the URL
    ['reading the body rejects', async (url: string) => new Response(new ReadableStream({
      pull(controller) {
        controller.error(new TypeError(`terminated while reading ${url}`))
      },
    }))],
  ])('answers 500 and logs the storage object, never the token, when %s', async (_case, fetchImpl) => {
    const requestLog = createMockRequestLogger()
    vi.mocked(useLogger).mockReturnValue(requestLog)
    const fetch = vi.fn(fetchImpl)
    vi.stubGlobal('fetch', fetch)
    const handler = await loadHandler()

    await expect(handler(event)).rejects.toMatchObject({
      statusCode: 500,
      statusMessage: 'Internal Server Error',
    })

    // the blob path was taken, and the prepared analysis taken back out
    expect(fetch).toHaveBeenCalledWith(signedUrl)
    expect(mocks.discardPreparedHistoryEffect).toHaveBeenCalledWith('galaxy-history-1', 1)
    expect(requestLog.error).toHaveBeenCalledWith(
      'create analysis handler failed',
      expect.objectContaining({ cause: expect.stringContaining(STORAGE_OBJECT_ID) }),
    )
    expect(everythingLogged(requestLog)).not.toContain(token)
    // the session user the real `getSupabaseUser` read is the one the
    // analysis was prepared for, so the request did go through it
    expect(mocks.addHistoryEffect).toHaveBeenCalledWith('Test Analysis', mockSupabaseUser.id)
  })
})

// #267. blendtype's upload used to remove the history itself when Galaxy
// refused it, and then the handler's discard removed it again; the second
// removal failed, and blendtype's own failed removal replaced the upload's
// error. The history is the handler's, so the handler's discard is the only
// removal.
describe('post /api/db/analyses, when Galaxy refuses an input\'s upload', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    // the URL path: Galaxy fetches the input through its signed URL
    const config = useRuntimeConfig()
    vi.mocked(useRuntimeConfig).mockReturnValue({
      ...config,
      public: { ...config.public, galaxy: { ...config.public.galaxy, useBlobUpload: false } },
    })
    vi.mocked(serverSupabaseClient).mockResolvedValue(createMockSupabaseClient({
      storageResult: { data: { signedUrl }, error: null },
    }) as any)
    mocks.checkGalaxyHealthEffect.mockReturnValue(Effect.succeed({ status: 'up', maintenance: null }))
    mocks.getWorkflowEffect.mockReturnValue(Effect.succeed({
      id: 1,
      name: 'Test Workflow',
      galaxyId: 'galaxy-wf-1',
      versionKey: '1.0',
      revision: 0,
      active: true,
      definition: workflowDefinition({ 0: dataInputStep(0, 'Input FASTQ') }),
    }))
    mocks.addHistoryEffect.mockReturnValue(Effect.succeed({ id: 1, galaxyId: 'galaxy-history-1' }))
    mocks.discardPreparedHistoryEffect.mockReturnValue(Effect.void)
    mocks.readBody.mockResolvedValue({
      name: 'Test Analysis',
      datamap: { 0: { storage_object_id: STORAGE_OBJECT_ID } },
      parameters: {},
      workflowId: 1,
    })
  })

  // `vi.clearAllMocks` keeps a `mockReturnValue`, so the layer is put back
  afterEach(() => {
    vi.mocked(useGalaxyLayer).mockReturnValue(Layer.empty as never)
  })

  it('removes the Galaxy history once, through the discard, and answers with the upload\'s failure', async () => {
    const requestLog = createMockRequestLogger()
    vi.mocked(useLogger).mockReturnValue(requestLog)
    // Galaxy refuses the upload, and would refuse a removal too: a removal
    // from inside the upload would then be the failure the handler logs.
    const paths: string[] = []
    vi.mocked(useGalaxyLayer).mockReturnValue(Layer.succeed(GalaxyFetch, (async (path: string) => {
      paths.push(path)
      if (path === 'api/tools/fetch')
        throw Object.assign(new Error('Galaxy refused the upload'), { statusCode: 400 })
      throw Object.assign(new Error('Galaxy is down'), { statusCode: 502 })
    }) as never) as never)
    const handler = await loadHandler()

    await expect(handler(event)).rejects.toMatchObject({ statusCode: 500 })

    expect(paths).toEqual(['api/tools/fetch'])
    expect(mocks.discardPreparedHistoryEffect).toHaveBeenCalledTimes(1)
    expect(mocks.discardPreparedHistoryEffect).toHaveBeenCalledWith('galaxy-history-1', 1)
    expect(requestLog.error).toHaveBeenCalledWith(
      'create analysis handler failed',
      expect.objectContaining({ cause: expect.stringContaining('Error uploading file') }),
    )
    expect(everythingLogged(requestLog)).not.toContain('Error deleting history')
  })
})
