import type { AddressInfo } from 'node:net'
import { createServer } from 'node:http'
import { inspect } from 'node:util'
import { BlendTypeConfig, HistoryError } from 'blendtype'
import { Cause, Effect, Exit, Layer } from 'effect'
import { useLogger } from 'evlog'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { createFailureLayer, createSuccessLayer } from '../../../../../blendtype/test/fixtures'
import { UrlFetch } from '../../../../src/runtime/server/utils/fetch'
import {
  getStorageObject,
  GetStorageObjectError,
  isDatasetTerminalState,
  MissingStorageObjectIdError,
  ReadStorageObjectError,
  UnexpectedUploadResultError,
  uploadDatasetsEffect,
  uploadSingleDatasetEffect,
} from '../../../../src/runtime/server/utils/grizzle/datasets'
import { CreateSignedUrlError } from '../../../../src/runtime/server/utils/grizzle/supabase'
import { toHttpError } from '../../../../src/runtime/server/utils/httpError'
import {
  createMockDrizzle,
  createMockEvent,
  createMockServerSupabaseClientLayer,
  expectFailure,
  expectFailureOf,
} from '../../fixtures'
import { createMockRequestLogger } from '../../setup'

// ============================================================================
// Test Helpers
// ============================================================================

const mockEvent = createMockEvent()

const mockGalaxyResponse = {
  outputs: [{
    id: 'galaxy-dataset-1',
    name: 'Test Dataset',
    uuid: 'dataset-uuid-1',
    file_ext: 'txt',
    create_time: '2024-01-01T00:00:00.000Z',
  }],
}

function createMockUrlFetchLayer(response: Response) {
  return Layer.succeed(
    UrlFetch,
    (_url: string) => Effect.succeed(response),
  )
}

function unusedUrlFetchLayer() {
  return Layer.succeed(
    UrlFetch,
    (_url: string) => Effect.succeed(new Response()),
  )
}

function emptyBufferResponse(): Response {
  return {
    arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)),
    ok: true,
  } as Response
}

function validBufferResponse(): Response {
  return {
    arrayBuffer: () => Promise.resolve(new ArrayBuffer(100)),
    ok: true,
  } as Response
}

const mockBlendTypeConfig = {
  apiKey: 'test-key',
  url: 'https://galaxy.example.com',
}

function signedUrlSupabaseLayer() {
  return createMockServerSupabaseClientLayer({
    storageResult: { data: { signedUrl: 'https://signed.url/file.txt' }, error: null },
  }).layer
}

// ============================================================================
// Tests: uploadSingleDatasetEffect
// ============================================================================

describe('uploadSingleDatasetEffect', () => {
  it.skip('uploads via URL and returns result', async () => {
    // TODO: Investigate timeout with Effect.runPromise
    const drizzle = createMockDrizzle()
    drizzle.setResult([{ id: 'storage-object-1', name: 'file.txt' }])

    const result = await uploadSingleDatasetEffect({
      step: '0',
      storageObjectId: 'storage-object-1',
      galaxyHistoryId: 'galaxy-history-1',
      historyId: 1,
      ownerId: 'owner-uuid-1',
      event: mockEvent,
      shouldUseFileUpload: false,
    }).pipe(
      Effect.provide(drizzle.layer),
      Effect.provide(signedUrlSupabaseLayer()),
      Effect.provide(createSuccessLayer(mockGalaxyResponse)),
      Effect.provide(Layer.succeed(BlendTypeConfig, mockBlendTypeConfig)),
      Effect.provide(unusedUrlFetchLayer()),
      Effect.runPromise,
    )

    expect(result).toEqual({
      step: '0',
      insertedId: 1,
      galaxyId: 'galaxy-dataset-1',
    })
  })

  it.skip('uses blob upload when shouldUseFileUpload is true', async () => {
    // TODO: Investigate timeout with Effect.runPromise when UrlFetch is provided
    const drizzle = createMockDrizzle()
    drizzle.setResult([{ id: 'storage-object-1', name: 'file.txt' }])

    const result = await uploadSingleDatasetEffect({
      step: '0',
      storageObjectId: 'storage-object-1',
      galaxyHistoryId: 'galaxy-history-1',
      historyId: 1,
      ownerId: 'owner-uuid-1',
      event: mockEvent,
      shouldUseFileUpload: true,
    }).pipe(
      Effect.provide(drizzle.layer),
      Effect.provide(signedUrlSupabaseLayer()),
      Effect.provide(createSuccessLayer(mockGalaxyResponse)),
      Effect.provide(Layer.succeed(BlendTypeConfig, mockBlendTypeConfig)),
      Effect.provide(createMockUrlFetchLayer(validBufferResponse())),
      Effect.runPromise,
    )

    expect(result).toEqual({
      step: '0',
      insertedId: 1,
      galaxyId: 'galaxy-dataset-1',
    })
  })

  it('fails with MissingStorageObjectIdError when storageObjectId is null', async () => {
    const drizzle = createMockDrizzle()

    const exit = await uploadSingleDatasetEffect({
      step: '0',
      storageObjectId: null,
      galaxyHistoryId: 'galaxy-history-1',
      historyId: 1,
      ownerId: 'owner-uuid-1',
      event: mockEvent,
      shouldUseFileUpload: false,
    }).pipe(
      Effect.provide(drizzle.layer),
      Effect.provide(signedUrlSupabaseLayer()),
      Effect.provide(createSuccessLayer(mockGalaxyResponse)),
      Effect.provide(Layer.succeed(BlendTypeConfig, mockBlendTypeConfig)),
      Effect.provide(unusedUrlFetchLayer()),
      Effect.runPromiseExit,
    )

    expectFailureOf(exit, MissingStorageObjectIdError, (error) => {
      expect(error.message).toContain('has no storage_object_id')
    })
  })

  it('fails with GetStorageObjectError when storage object has no name', async () => {
    const drizzle = createMockDrizzle()
    drizzle.setResult([{ id: 'storage-object-1', name: null }])

    const exit = await uploadSingleDatasetEffect({
      step: '0',
      storageObjectId: 'storage-object-1',
      galaxyHistoryId: 'galaxy-history-1',
      historyId: 1,
      ownerId: 'owner-uuid-1',
      event: mockEvent,
      shouldUseFileUpload: false,
    }).pipe(
      Effect.provide(drizzle.layer),
      Effect.provide(signedUrlSupabaseLayer()),
      Effect.provide(createSuccessLayer(mockGalaxyResponse)),
      Effect.provide(Layer.succeed(BlendTypeConfig, mockBlendTypeConfig)),
      Effect.provide(unusedUrlFetchLayer()),
      Effect.runPromiseExit,
    )

    expectFailureOf(exit, GetStorageObjectError, (error) => {
      expect(error.message).toContain('has no name')
    })
  })

  it('fails when Supabase signed URL fails', async () => {
    const drizzle = createMockDrizzle()
    drizzle.setResult([{ id: 'storage-object-1', name: 'file.txt' }])

    const exit = await uploadSingleDatasetEffect({
      step: '0',
      storageObjectId: 'storage-object-1',
      galaxyHistoryId: 'galaxy-history-1',
      historyId: 1,
      ownerId: 'owner-uuid-1',
      event: mockEvent,
      shouldUseFileUpload: false,
    }).pipe(
      Effect.provide(drizzle.layer),
      Effect.provide(createMockServerSupabaseClientLayer({
        storageResult: { data: null, error: { message: 'No signed URL' } },
      }).layer),
      Effect.provide(createSuccessLayer(mockGalaxyResponse)),
      Effect.provide(Layer.succeed(BlendTypeConfig, mockBlendTypeConfig)),
      Effect.provide(unusedUrlFetchLayer()),
      Effect.runPromiseExit,
    )

    expectFailureOf(exit, CreateSignedUrlError, (error) => {
      expect(error.message).toContain('signed URL')
    })
  })

  // #255. A signed URL's query string is an access token to the storage
  // object, and these failures reach the 500 log of `POST /api/db/analyses`
  // whole: `toHttpError` writes `Cause.pretty`, `[cause]` blocks included.
  // So each names the storage object, and nothing in it holds the token.
  describe('a storage object it cannot read', () => {
    const token = 'eyJhbGciOiJIUzI1NiJ9.c2lnbmVkLXVybC10b2tlbg.abcdef0123456789'
    const signedUrl = `https://project.supabase.co/storage/v1/object/sign/analysis_files/user/file.txt?token=${token}`

    function tokenSignedUrlSupabaseLayer() {
      return createMockServerSupabaseClientLayer({
        storageResult: { data: { signedUrl }, error: null },
      }).layer
    }

    function uploadByBuffer(urlFetchLayer: Layer.Layer<UrlFetch>, galaxyUrl = mockBlendTypeConfig.url) {
      const drizzle = createMockDrizzle()
      drizzle.setResult([{ id: 'storage-object-1', name: 'user/file.txt' }])
      return uploadSingleDatasetEffect({
        step: '0',
        storageObjectId: 'storage-object-1',
        galaxyHistoryId: 'galaxy-history-1',
        historyId: 1,
        ownerId: 'owner-uuid-1',
        event: mockEvent,
        shouldUseFileUpload: true,
      }).pipe(
        Effect.provide(drizzle.layer),
        Effect.provide(tokenSignedUrlSupabaseLayer()),
        Effect.provide(createSuccessLayer(mockGalaxyResponse)),
        Effect.provide(Layer.succeed(BlendTypeConfig, { ...mockBlendTypeConfig, url: galaxyUrl })),
        Effect.provide(urlFetchLayer),
        Effect.runPromiseExit,
      )
    }

    // Storage's answer to a signed URL it refuses: an error status, a JSON
    // body, and, as on a real fetch `Response`, the URL it answered.
    function refusedResponse(status: number): Response {
      const response = new Response(
        JSON.stringify({ statusCode: String(status), error: 'InvalidJWT', message: '"exp" claim timestamp check failed' }),
        { status, headers: { 'content-type': 'application/json' } },
      )
      Object.defineProperty(response, 'url', { value: signedUrl })
      return response
    }

    afterEach(() => {
      vi.unstubAllGlobals()
    })

    it('fails naming the object, without the token, when the fetch rejects', async () => {
      // the production layer, over a fetch that rejects the way undici does
      // for a URL it cannot parse: quoting the URL
      vi.stubGlobal('fetch', vi.fn(async (url: string) => {
        throw new TypeError(`Failed to parse URL from ${url}`)
      }))

      const exit = await uploadByBuffer(UrlFetch.layer)

      expectFailureOf(exit, ReadStorageObjectError, (error) => {
        expect(error.message).toContain('storage-object-1')
        expect(error.storageObjectId).toBe('storage-object-1')
        expect(inspect(error, { depth: 10 })).not.toContain(token)
      })
      expect(Exit.isFailure(exit) && Cause.pretty(exit.cause)).toContain('Failed to parse URL from')
      expect(Exit.isFailure(exit) && Cause.pretty(exit.cause)).not.toContain(token)
    })

    it('fails naming the object, without the token, when reading the body rejects', async () => {
      const exit = await uploadByBuffer(createMockUrlFetchLayer({
        arrayBuffer: () => Promise.reject(new Error(`body of ${signedUrl} terminated`)),
        ok: true,
      } as Response))

      expectFailureOf(exit, ReadStorageObjectError, (error) => {
        expect(error.message).toContain('storage-object-1')
        expect(inspect(error, { depth: 10 })).not.toContain(token)
      })
      expect(Exit.isFailure(exit) && Cause.pretty(exit.cause)).not.toContain(token)
    })

    // #266. `fetch` resolves on an error status, and storage answers an
    // expired or invalid token, or an object removed since, with an error
    // status and a JSON body. That body is not empty, so without a status
    // check it went to Galaxy as the input dataset.
    //
    // The file goes to Galaxy by TUS, over tus-js-client's own HTTP stack and
    // not through `GalaxyFetch`, so a stand-in Galaxy on a local port records
    // every request made to it. It refuses each with a 403, which tus-js-client
    // does not retry, so an upload that does start fails at once.
    //
    // A real fetch `Response` keeps the URL it answered, token included, and
    // `inspect` prints it, so the refusal carries it too: an error that took
    // the response in, or its body, would then fail the no-token checks.
    it.each([400, 403, 404, 500])('fails naming the object and the status, uploading nothing, when storage refuses the signed URL with %i', async (status) => {
      const galaxyRequests: string[] = []
      const galaxy = createServer((request, response) => {
        galaxyRequests.push(`${request.method} ${request.url}`)
        response.writeHead(403).end()
      })
      await new Promise<void>(resolve => galaxy.listen(0, '127.0.0.1', resolve))
      onTestFinished(() => new Promise<void>(resolve => galaxy.close(() => resolve())))
      const { port } = galaxy.address() as AddressInfo
      const exit = await uploadByBuffer(createMockUrlFetchLayer(refusedResponse(status)), `http://127.0.0.1:${port}`)

      expectFailureOf(exit, ReadStorageObjectError, (error) => {
        expect(error.storageObjectId).toBe('storage-object-1')
        expect(error.message).toContain('storage-object-1')
        expect(error.message).toContain(String(status))
        expect(error.message).not.toContain('InvalidJWT')
        expect(inspect(error, { depth: 10 })).not.toContain(token)
      })
      expect(Exit.isFailure(exit) && Cause.pretty(exit.cause)).not.toContain(token)
      expect(galaxyRequests).toEqual([])
    })

    it('fails naming the object, without the token, when the body is empty', async () => {
      const exit = await uploadByBuffer(createMockUrlFetchLayer(emptyBufferResponse()))

      expectFailureOf(exit, ReadStorageObjectError, (error) => {
        expect(error.message).toBe('Empty storage object storage-object-1')
        expect(inspect(error, { depth: 10 })).not.toContain(token)
      })
    })

    // The handler mocks this module away, so its fold is driven here with the
    // real failure: `POST /api/db/analyses` maps neither tag, so both reach
    // `toHttpError`'s unmapped branch and its "create analysis handler
    // failed" log.
    it.each([
      ['the fetch rejects', () => {
        vi.stubGlobal('fetch', vi.fn(async (url: string) => {
          throw new TypeError(`Failed to parse URL from ${url}`)
        }))
        return UrlFetch.layer
      }],
      ['the body is empty', () => createMockUrlFetchLayer(emptyBufferResponse())],
      ['storage refuses the signed URL', () => createMockUrlFetchLayer(refusedResponse(400))],
    ])('keeps the token out of the handler\'s 500 log when %s', async (_case, urlFetchLayer) => {
      const requestLog = createMockRequestLogger()
      vi.mocked(useLogger).mockReturnValue(requestLog)

      const exit = await uploadByBuffer(urlFetchLayer())

      expect(Exit.isFailure(exit)).toBe(true)
      if (!Exit.isFailure(exit))
        return
      expect(() => toHttpError(mockEvent, exit.cause, 'create analysis')).toThrow()
      expect(requestLog.error).toHaveBeenCalledWith(
        'create analysis handler failed',
        expect.objectContaining({ cause: expect.stringContaining('storage-object-1') }),
      )
      expect(inspect(requestLog.error.mock.calls, { depth: 10 })).not.toContain(token)
    })
  })

  it('fails with UnexpectedUploadResultError when Galaxy returns 0 outputs', async () => {
    const drizzle = createMockDrizzle()
    drizzle.setResult([{ id: 'storage-object-1', name: 'file.txt' }])

    const exit = await uploadSingleDatasetEffect({
      step: '0',
      storageObjectId: 'storage-object-1',
      galaxyHistoryId: 'galaxy-history-1',
      historyId: 1,
      ownerId: 'owner-uuid-1',
      event: mockEvent,
      shouldUseFileUpload: false,
    }).pipe(
      Effect.provide(drizzle.layer),
      Effect.provide(signedUrlSupabaseLayer()),
      Effect.provide(createSuccessLayer({ outputs: [] })),
      Effect.provide(Layer.succeed(BlendTypeConfig, mockBlendTypeConfig)),
      Effect.provide(unusedUrlFetchLayer()),
      Effect.runPromiseExit,
    )

    expectFailureOf(exit, UnexpectedUploadResultError, (error) => {
      expect(error.message).toContain('returned 0 outputs')
    })
  })

  it('fails with UnexpectedUploadResultError when Galaxy returns multiple outputs', async () => {
    const drizzle = createMockDrizzle()
    drizzle.setResult([{ id: 'storage-object-1', name: 'file.txt' }])

    const exit = await uploadSingleDatasetEffect({
      step: '0',
      storageObjectId: 'storage-object-1',
      galaxyHistoryId: 'galaxy-history-1',
      historyId: 1,
      ownerId: 'owner-uuid-1',
      event: mockEvent,
      shouldUseFileUpload: false,
    }).pipe(
      Effect.provide(drizzle.layer),
      Effect.provide(signedUrlSupabaseLayer()),
      Effect.provide(createSuccessLayer({
        outputs: [
          { id: 'ds-1', name: 'Dataset 1', uuid: 'uuid-1', file_ext: 'txt', create_time: '2024-01-01' },
          { id: 'ds-2', name: 'Dataset 2', uuid: 'uuid-2', file_ext: 'txt', create_time: '2024-01-01' },
        ],
      })),
      Effect.provide(Layer.succeed(BlendTypeConfig, mockBlendTypeConfig)),
      Effect.provide(unusedUrlFetchLayer()),
      Effect.runPromiseExit,
    )

    expectFailureOf(exit, UnexpectedUploadResultError, (error) => {
      expect(error.message).toContain('returned 2 outputs')
    })
  })

  it('propagates errors on Galaxy upload failure', async () => {
    const drizzle = createMockDrizzle()
    drizzle.setResult([{ id: 'storage-object-1', name: 'file.txt' }])

    const uploadError = new Error('Upload failed')

    const exit = await uploadSingleDatasetEffect({
      step: '0',
      storageObjectId: 'storage-object-1',
      galaxyHistoryId: 'galaxy-history-1',
      historyId: 1,
      ownerId: 'owner-uuid-1',
      event: mockEvent,
      shouldUseFileUpload: false,
    }).pipe(
      Effect.provide(drizzle.layer),
      Effect.provide(signedUrlSupabaseLayer()),
      Effect.provide(createFailureLayer(uploadError)),
      Effect.provide(Layer.succeed(BlendTypeConfig, mockBlendTypeConfig)),
      Effect.provide(unusedUrlFetchLayer()),
      Effect.runPromiseExit,
    )

    // The upload's own failure reaches the caller as it is. Every request on
    // this layer fails, so a history removal from blendtype would fail too
    // and its "Error deleting history" would be the error (#267). Nothing in
    // this package wraps it either — the prepared analysis is unwound by
    // `POST /api/db/analyses` (#39).
    expectFailureOf(exit, HistoryError, (error) => {
      expect(error.message).toMatch(/^Error uploading file .*Upload failed/)
    })
  })
})

// ============================================================================
// Tests: uploadDatasetsEffect
// ============================================================================

describe('uploadDatasetsEffect', () => {
  it('uploads multiple datasets in parallel', async () => {
    const drizzle = createMockDrizzle()
    drizzle.setResult([{ id: 'storage-object-1', name: 'file.txt' }])

    const result = await uploadDatasetsEffect({
      datamap: {
        0: { storage_object_id: 'storage-object-1' },
        1: { storage_object_id: 'storage-object-2' },
      },
      galaxyHistoryId: 'galaxy-history-1',
      historyId: 1,
      ownerId: 'owner-uuid-1',
      event: mockEvent,
    }).pipe(
      Effect.provide(drizzle.layer),
      Effect.provide(signedUrlSupabaseLayer()),
      Effect.provide(createSuccessLayer(mockGalaxyResponse)),
      Effect.provide(Layer.succeed(BlendTypeConfig, mockBlendTypeConfig)),
      Effect.provide(unusedUrlFetchLayer()),
      Effect.runPromise,
    )

    expect(result).toHaveLength(2)
  })

  it.skip('forces blob upload when Supabase is localhost', async () => {
    // TODO: Fix - useRuntimeConfig() is not mocked for URL upload auto-detection
    const drizzle = createMockDrizzle()
    drizzle.setResult([{ id: 'storage-object-1', name: 'file.txt' }])

    const result = await uploadDatasetsEffect({
      datamap: {
        0: { storage_object_id: 'storage-object-1' },
      },
      galaxyHistoryId: 'galaxy-history-1',
      historyId: 1,
      ownerId: 'owner-uuid-1',
      event: mockEvent,
    }).pipe(
      Effect.provide(drizzle.layer),
      Effect.provide(signedUrlSupabaseLayer()),
      Effect.provide(createSuccessLayer(mockGalaxyResponse)),
      Effect.provide(Layer.succeed(BlendTypeConfig, mockBlendTypeConfig)),
      Effect.provide(createMockUrlFetchLayer(validBufferResponse())),
      Effect.runPromise,
    )

    expect(result).toHaveLength(1)
  })

  it('uses URL upload in production', async () => {
    const drizzle = createMockDrizzle()
    drizzle.setResult([{ id: 'storage-object-1', name: 'file.txt' }])

    const result = await uploadDatasetsEffect({
      datamap: {
        0: { storage_object_id: 'storage-object-1' },
      },
      galaxyHistoryId: 'galaxy-history-1',
      historyId: 1,
      ownerId: 'owner-uuid-1',
      event: mockEvent,
    }).pipe(
      Effect.provide(drizzle.layer),
      Effect.provide(signedUrlSupabaseLayer()),
      Effect.provide(createSuccessLayer(mockGalaxyResponse)),
      Effect.provide(Layer.succeed(BlendTypeConfig, mockBlendTypeConfig)),
      Effect.provide(unusedUrlFetchLayer()),
      Effect.runPromise,
    )

    expect(result).toHaveLength(1)
  })
})

// ============================================================================
// Tests: isDatasetTerminalState
// ============================================================================

describe('isDatasetTerminalState', () => {
  it('returns true for terminal states', () => {
    expect(isDatasetTerminalState('ok')).toBe(true)
    expect(isDatasetTerminalState('error')).toBe(true)
    expect(isDatasetTerminalState('empty')).toBe(true)
    expect(isDatasetTerminalState('discarded')).toBe(true)
    expect(isDatasetTerminalState('failed_metadata')).toBe(true)
  })

  it('returns false for non-terminal states', () => {
    expect(isDatasetTerminalState('new')).toBe(false)
    expect(isDatasetTerminalState('upload')).toBe(false)
    expect(isDatasetTerminalState('queued')).toBe(false)
    expect(isDatasetTerminalState('running')).toBe(false)
    expect(isDatasetTerminalState('setting_metadata')).toBe(false)
    expect(isDatasetTerminalState('paused')).toBe(false)
    expect(isDatasetTerminalState('deferred')).toBe(false)
  })
})

// ============================================================================
// Tests: getStorageObject
// ============================================================================

describe('getStorageObject', () => {
  it('returns a storage object when found', async () => {
    const drizzle = createMockDrizzle()
    const storageObject = {
      id: 'storage-object-1',
      name: 'path/to/file.txt',
      bucket_id: 'analysis_files',
    }
    drizzle.setResult([storageObject])

    const result = await getStorageObject('storage-object-1').pipe(
      Effect.provide(drizzle.layer),
      Effect.runPromise,
    )

    expect(result).toEqual(storageObject)
  })

  it('returns null when not found', async () => {
    const drizzle = createMockDrizzle()
    drizzle.setResult([])

    const result = await getStorageObject('nonexistent').pipe(
      Effect.provide(drizzle.layer),
      Effect.runPromise,
    )

    expect(result).toBeNull()
  })

  it('fails with GetStorageObjectError on DB error', async () => {
    const drizzle = createMockDrizzle()
    drizzle.mock.select.mockImplementation(() => {
      throw new Error('DB error')
    })

    const exit = await getStorageObject('storage-object-1').pipe(
      Effect.provide(drizzle.layer),
      Effect.runPromiseExit,
    )

    expectFailure(exit, (error) => {
      expect(error).toBeInstanceOf(GetStorageObjectError)
    })
  })
})
