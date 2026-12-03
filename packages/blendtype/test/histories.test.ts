import type * as TusTypes from 'tus-js-client'
import type { TusUploadError } from '../src/histories'
import type { CapturedLogEntry } from './fixtures'
import { Buffer } from 'node:buffer'
import { inspect } from 'node:util'
import { Cause, Effect, Exit, Layer, pipe } from 'effect'
import { createRequestLogger, initLogger } from 'evlog'
import { EvlogLogger } from 'evlog/effect'
import * as tus from 'tus-js-client'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { makeConfigLayer } from '../src/config'
import { HistoryError } from '../src/errors'
import { GalaxyFetch, GalaxyServiceUnavailable } from '../src/galaxy'
import {
  createHistory,
  createHistoryEffect,
  deleteHistory,
  deleteHistoryEffect,
  downloadDataset,
  downloadDatasetEffect,
  downloadDatasetStream,
  downloadDatasetStreamEffect,
  getHistories,
  getHistoriesEffect,
  getHistory,
  getHistoryEffect,
  uploadFileToHistoryFromBufferEffect,
  uploadFileToHistoryFromUrlEffect,
  uploadWithTus,
} from '../src/histories'
import {
  createFailureLayer,
  createHttpErrorLayer,
  createLogCaptureLayer,
  createLogEntryCaptureLayer,
  createServiceUnavailableLayer,
  createSuccessLayer,
  createUrlTrackingLayer,
  ERROR_MESSAGES,
  expectFailure,
  HTTP_STATUS_CODES,
  mockGalaxyDataset,
  mockGalaxyHistory,
} from './fixtures'

// Helper to create a File from string for testing
function createTestFile(content: string, filename: string): File {
  return new File([content], filename, { type: 'application/octet-stream' })
}

// evlog's own pipeline prints every emitted event; a no-op drain keeps the
// test output clean while `emit()` still returns the event to inspect.
initLogger({ env: { service: 'wide-event-upload-test' }, pretty: false, drain: () => {} })

// Store test control variables
let mockUploadInstance: MockUploadInstance | undefined
let mockUrl: string | null | undefined

// Type for tracking captured callbacks from Upload constructor
interface MockUploadInstance {
  url: string | null
  options: TusTypes.UploadOptions
  file: TusTypes.FileSource
  start: ReturnType<typeof vi.fn>
  abort: ReturnType<typeof vi.fn>
  findPreviousUploads: ReturnType<typeof vi.fn>
  resumeFromPreviousUpload: ReturnType<typeof vi.fn>
  triggerSuccess: () => void
  triggerError: (error: Error) => void
}

// Mock tus-js-client using importOriginal pattern
// This ensures the mock stays in sync with actual API changes
vi.mock('tus-js-client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('tus-js-client')>()

  // Create a mock constructor function that behaves like a class constructor
  // and wrap it in vi.fn() to make it spyable
  // eslint-disable-next-line prefer-arrow-callback
  const MockUploadConstructor = vi.fn().mockImplementation(function (_source: any, options: TusTypes.UploadOptions) {
    // Create mock upload instance with captured options
    mockUploadInstance = {
      url: mockUrl ?? null,
      options,
      file: _source,
      start: vi.fn(),
      abort: vi.fn(),
      findPreviousUploads: vi.fn().mockResolvedValue([]),
      resumeFromPreviousUpload: vi.fn().mockResolvedValue(false),
      triggerSuccess: () => {
        // Update the URL before calling success callback
        mockUploadInstance!.url = mockUrl ?? null
        // Call the success callback with a proper OnSuccessPayload
        const payload: tus.OnSuccessPayload = {
          lastResponse: undefined as any,
        }
        options?.onSuccess?.(payload)
      },
      triggerError: (error: Error) => {
        // Create a DetailedError-like object
        const detailedError = new Error(error.message) as tus.DetailedError
        options?.onError?.(detailedError)
      },
    } as unknown as MockUploadInstance

    return mockUploadInstance as unknown as tus.Upload
  })

  // Add static methods from original Upload class
  Object.assign(MockUploadConstructor, actual.Upload)

  return {
    ...actual,
    Upload: MockUploadConstructor,
  }
})

/**
 * Stands in for tus-js-client deciding whether to retry a request that failed
 * with `status`: asks the `onShouldRetry` the upload was given, the way tus's
 * `_emitError` does, and returns its answer.
 */
function askRetry(status: number): boolean {
  const error = Object.assign(new Error(`status ${status}`), {
    originalRequest: {},
    originalResponse: { getStatus: () => status },
  }) as unknown as TusTypes.DetailedError
  const options = mockUploadInstance!.options
  return options.onShouldRetry!(error, 0, options)
}

// ============================================================================
// createHistoryEffect
// ============================================================================

describe('createHistoryEffect', () => {
  it('should successfully create a history', () =>
    pipe(
      Effect.gen(function* () {
        const history = yield* createHistoryEffect('New History')
        expect(history).toEqual(mockGalaxyHistory)
        expect(history.name).toBe('Test History')
      }),
      Effect.provide(createSuccessLayer(mockGalaxyHistory)),
      Effect.runPromise,
    ))

  it('should construct correct API URL', () =>
    pipe(
      Effect.gen(function* () {
        const trackingLayer = createUrlTrackingLayer(mockGalaxyHistory)
        yield* createHistoryEffect('My History').pipe(
          Effect.provide(trackingLayer),
        )
        expect(trackingLayer.getLastUrl()).toBe('api/histories')
      }),
      Effect.runPromise,
    ))

  it('should handle network failures', () =>
    pipe(
      Effect.gen(function* () {
        const exit = yield* Effect.exit(createHistoryEffect('Fail History'))

        expectFailure(exit, (error) => {
          expect(error).toBeInstanceOf(HistoryError)
          expect(error.message).toContain('Error creating history')
        })
      }),
      Effect.provide(
        createFailureLayer(new Error(ERROR_MESSAGES.NETWORK_REFUSED)),
      ),
      Effect.runPromise,
    ))
})

describe('createHistory (Promise wrapper)', () => {
  it('should resolve with history data', async () => {
    const result = await createHistory('New History', createSuccessLayer(mockGalaxyHistory))
    expect(result).toEqual(mockGalaxyHistory)
  })

  it('should map Service Unavailable to GalaxyServiceUnavailable', async () => {
    try {
      await createHistory('Fail History', createServiceUnavailableLayer())
      expect.unreachable('Should have thrown')
    }
    catch (error) {
      expect(error).toBeInstanceOf(GalaxyServiceUnavailable)
    }
  })
})

// ============================================================================
// getHistoryEffect
// ============================================================================

describe('getHistoryEffect', () => {
  it('should successfully retrieve a history', () =>
    pipe(
      Effect.gen(function* () {
        const history = yield* getHistoryEffect('test-history-id')
        expect(history).toEqual(mockGalaxyHistory)
        expect(history.id).toBe('test-history-id')
      }),
      Effect.provide(createSuccessLayer(mockGalaxyHistory)),
      Effect.runPromise,
    ))

  it('should construct correct API URL', () =>
    pipe(
      Effect.gen(function* () {
        const trackingLayer = createUrlTrackingLayer(mockGalaxyHistory)
        yield* getHistoryEffect('hist-abc').pipe(
          Effect.provide(trackingLayer),
        )
        expect(trackingLayer.getLastUrl()).toBe('api/histories/hist-abc')
      }),
      Effect.runPromise,
    ))

  it('should handle 404 not found', () =>
    pipe(
      Effect.gen(function* () {
        const exit = yield* Effect.exit(getHistoryEffect('non-existent'))

        expectFailure(exit, (error) => {
          expect(error).toBeInstanceOf(HistoryError)
          expect(error.statusCode).toBe(HTTP_STATUS_CODES.NOT_FOUND)
          expect(error.historyId).toBe('non-existent')
        })
      }),
      Effect.provide(
        createHttpErrorLayer(HTTP_STATUS_CODES.NOT_FOUND, 'Not Found'),
      ),
      Effect.runPromise,
    ))
})

describe('getHistory (Promise wrapper)', () => {
  it('should resolve with history data', async () => {
    const result = await getHistory('test-history-id', createSuccessLayer(mockGalaxyHistory))
    expect(result).toEqual(mockGalaxyHistory)
  })

  it('should reject on failure', async () => {
    await expect(
      getHistory('test-history-id', createFailureLayer(new Error(ERROR_MESSAGES.NETWORK_REFUSED))),
    ).rejects.toThrow()
  })

  it('should map Service Unavailable to GalaxyServiceUnavailable', async () => {
    try {
      await getHistory('test-history-id', createServiceUnavailableLayer())
      expect.unreachable('Should have thrown')
    }
    catch (error) {
      expect(error).toBeInstanceOf(GalaxyServiceUnavailable)
    }
  })
})

// ============================================================================
// getHistoriesEffect
// ============================================================================

describe('getHistoriesEffect', () => {
  it('should successfully retrieve histories list', () =>
    pipe(
      Effect.gen(function* () {
        const histories = yield* getHistoriesEffect()
        expect(histories).toEqual([mockGalaxyHistory])
        expect(histories).toHaveLength(1)
      }),
      Effect.provide(createSuccessLayer([mockGalaxyHistory])),
      Effect.runPromise,
    ))

  it('should handle network failures', () =>
    pipe(
      Effect.gen(function* () {
        const exit = yield* Effect.exit(getHistoriesEffect())

        expectFailure(exit, (error) => {
          expect(error).toBeInstanceOf(HistoryError)
          expect(error.message).toContain('Error getting histories')
        })
      }),
      Effect.provide(
        createFailureLayer(new Error(ERROR_MESSAGES.NETWORK_REFUSED)),
      ),
      Effect.runPromise,
    ))
})

describe('getHistories (Promise wrapper)', () => {
  it('should resolve with histories list', async () => {
    const result = await getHistories(createSuccessLayer([mockGalaxyHistory]))
    expect(result).toEqual([mockGalaxyHistory])
  })

  it('should map Service Unavailable to GalaxyServiceUnavailable', async () => {
    try {
      await getHistories(createServiceUnavailableLayer())
      expect.unreachable('Should have thrown')
    }
    catch (error) {
      expect(error).toBeInstanceOf(GalaxyServiceUnavailable)
    }
  })
})

// ============================================================================
// deleteHistoryEffect
// ============================================================================

describe('deleteHistoryEffect', () => {
  it('should successfully delete a history', () =>
    pipe(
      Effect.gen(function* () {
        const result = yield* deleteHistoryEffect('hist-to-delete')
        expect(result).toEqual(mockGalaxyHistory)
      }),
      Effect.provide(createSuccessLayer(mockGalaxyHistory)),
      Effect.runPromise,
    ))

  it('should handle 404 not found', () =>
    pipe(
      Effect.gen(function* () {
        const exit = yield* Effect.exit(deleteHistoryEffect('non-existent'))

        expectFailure(exit, (error) => {
          expect(error).toBeInstanceOf(HistoryError)
          expect(error.statusCode).toBe(HTTP_STATUS_CODES.NOT_FOUND)
          expect(error.historyId).toBe('non-existent')
        })
      }),
      Effect.provide(
        createHttpErrorLayer(HTTP_STATUS_CODES.NOT_FOUND, 'Not Found'),
      ),
      Effect.runPromise,
    ))

  it('logs its success line with the history id as an annotation', async () => {
    const entries: CapturedLogEntry[] = []

    const result = await deleteHistoryEffect('hist-to-delete').pipe(
      Effect.provide(createSuccessLayer(mockGalaxyHistory)),
      Effect.provide(createLogEntryCaptureLayer(entries)),
      Effect.runPromise,
    )

    expect(result).toEqual(mockGalaxyHistory)
    expect(entries).toEqual([{
      level: 'INFO',
      message: '[deleteHistoryEffect] deleted history',
      annotations: { historyId: 'hist-to-delete', function: 'deleteHistoryEffect' },
    }])
  })
})

describe('uploadFileToHistoryFromUrlEffect', () => {
  it('logs its success line with its identifiers as annotations, and not the signed URL', async () => {
    const entries: CapturedLogEntry[] = []

    const result = await uploadFileToHistoryFromUrlEffect({ historyId: 'history-id', name: 'file.txt', srcUrl: 'https://example.org/file.txt?token=eyJhbGciOiJIUzI1NiJ9' }).pipe(
      Effect.provide(createSuccessLayer({ outputs: [] })),
      Effect.provide(createLogEntryCaptureLayer(entries)),
      Effect.runPromise,
    )

    expect(result).toEqual({ outputs: [] })
    expect(entries).toEqual([{
      level: 'INFO',
      message: '[uploadFileToHistoryFromUrlEffect] uploaded file to history',
      annotations: { historyId: 'history-id', name: 'file.txt', function: 'uploadFileToHistoryFromUrlEffect' },
    }])
  })

  // #255. A host passes a signed URL, whose token is an access token no log
  // may carry, and the failure reaches a log whole: nuxt-galaxy's 500 log is
  // `Cause.pretty` of it, `[cause]` block included.
  it('fails without the signed URL\'s token anywhere in the error, and names the file instead', async () => {
    const token = 'eyJhbGciOiJIUzI1NiJ9.c2lnbmVkLXVybC10b2tlbg.abcdef0123456789'
    const srcUrl = `https://project.supabase.co/storage/v1/object/sign/analysis_files/reads.fastq?token=${token}`
    // What ofetch rejects with when Galaxy refuses the upload: the request it
    // sent under `options`, and Galaxy's own sentence, which can quote the
    // URL back (`_fetch_util.py`, "Invalid URL [<url>] found in src
    // definition."), under `data`.
    const refusal = Object.assign(
      new Error('[POST] "https://galaxy.example.com/api/tools/fetch": 400 Bad Request'),
      {
        statusCode: 400,
        options: { body: JSON.stringify({ targets: [{ elements: [{ url: srcUrl }] }] }) },
        data: { err_msg: `Invalid URL [${srcUrl}] found in src definition.`, err_code: 400008 },
      },
    )
    const layer = Layer.succeed(GalaxyFetch, (async (path: string) => {
      if (path === 'api/tools/fetch')
        throw refusal
      return {}
    }) as never)

    const exit = await uploadFileToHistoryFromUrlEffect({ historyId: 'history-id', name: 'reads.fastq', srcUrl }).pipe(
      Effect.provide(layer),
      Effect.runPromiseExit,
    )

    expect(Exit.isFailure(exit)).toBe(true)
    if (!Exit.isFailure(exit))
      return
    const error = Cause.squash(exit.cause) as HistoryError
    expect(error).toBeInstanceOf(HistoryError)
    // the file is the message's subject, not the URL (R1 on !268)
    expect(error.message).toMatch(/^Error uploading file reads\.fastq: /)
    expect(error.message).toContain('Invalid URL')
    expect(error.statusCode).toBe(400)
    expect(Cause.pretty(exit.cause)).not.toContain(token)
    expect(inspect(error, { depth: 10 })).not.toContain(token)
  })

  // #267. The caller created the history, so removing it is the caller's
  // call: nuxt-galaxy already does, and a removal here too sent a second one,
  // whose own failure then replaced the upload's.
  it('fails with the upload\'s own error and leaves the history alone, even where its removal would fail', async () => {
    const paths: string[] = []
    const layer = Layer.succeed(GalaxyFetch, (async (path: string) => {
      paths.push(path)
      if (path === 'api/tools/fetch')
        throw Object.assign(new Error('Galaxy refused the upload'), { statusCode: 400 })
      throw Object.assign(new Error('Galaxy is down'), { statusCode: 502 })
    }) as never)

    const exit = await uploadFileToHistoryFromUrlEffect({ historyId: 'history-id', name: 'reads.fastq', srcUrl: 'https://example.org/reads.fastq' }).pipe(
      Effect.provide(layer),
      Effect.runPromiseExit,
    )

    expect(Exit.isFailure(exit)).toBe(true)
    if (!Exit.isFailure(exit))
      return
    const error = Cause.squash(exit.cause) as HistoryError
    expect(error).toBeInstanceOf(HistoryError)
    expect(error.message).toMatch(/^Error uploading file reads\.fastq: /)
    expect(error.statusCode).toBe(400)
    expect(paths).toEqual(['api/tools/fetch'])
  })

  // R5 on !268: a redaction that throws would make the upload die rather than
  // fail
  it('fails with a HistoryError for a URL whose password does not decode', async () => {
    const srcUrl = 'https://user:pa%zzssword123@example.org/reads.fastq'
    const paths: string[] = []
    const layer = Layer.succeed(GalaxyFetch, (async (path: string) => {
      paths.push(path)
      if (path === 'api/tools/fetch')
        throw Object.assign(new Error(`refused ${srcUrl}`), { statusCode: 400 })
      return {}
    }) as never)

    const exit = await uploadFileToHistoryFromUrlEffect({ historyId: 'history-id', name: 'reads.fastq', srcUrl }).pipe(
      Effect.provide(layer),
      Effect.runPromiseExit,
    )

    expect(Exit.isFailure(exit) && Cause.hasDies(exit.cause)).toBe(false)
    expect(Exit.isFailure(exit) && Cause.squash(exit.cause)).toBeInstanceOf(HistoryError)
    expect(paths).toEqual(['api/tools/fetch'])
    expect(Exit.isFailure(exit) && Cause.pretty(exit.cause)).not.toContain('pa%zzssword123')
  })

  // R10 on !268: a host's own `GalaxyFetch` can reject with an error whose
  // fields are not strings
  it('fails with a HistoryError for a caught error with a null stack', async () => {
    const srcUrl = 'https://project.supabase.co/storage/v1/object/sign/reads.fastq?token=eyJhbGciOiJIUzI1NiJ9.abcdef0123456789'
    const paths: string[] = []
    const layer = Layer.succeed(GalaxyFetch, (async (path: string) => {
      paths.push(path)
      if (path === 'api/tools/fetch')
        throw Object.assign(new Error(`refused ${srcUrl}`), { stack: null, statusCode: 400 })
      return {}
    }) as never)

    const exit = await uploadFileToHistoryFromUrlEffect({ historyId: 'history-id', name: 'reads.fastq', srcUrl }).pipe(
      Effect.provide(layer),
      Effect.runPromiseExit,
    )

    expect(Exit.isFailure(exit) && Cause.hasDies(exit.cause)).toBe(false)
    expect(Exit.isFailure(exit) && Cause.squash(exit.cause)).toBeInstanceOf(HistoryError)
    expect(paths).toEqual(['api/tools/fetch'])
  })
})

describe('uploadFileToHistoryFromBufferEffect', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockUploadInstance = undefined
    mockUrl = undefined
  })

  it('logs the TUS upload\'s start, session and completion with their identifiers as annotations', async () => {
    const entries: CapturedLogEntry[] = []
    const apiKey = 'secret-api-key-0123'
    mockUrl = 'https://galaxy.example.com/api/upload/resumable_upload/session-abc123'
    setTimeout(() => mockUploadInstance?.triggerSuccess(), 10)

    const result = await uploadFileToHistoryFromBufferEffect({
      historyId: 'history-id',
      name: 'reads.fastq',
      buffer: Buffer.from('ACGTACGT'),
    }).pipe(
      Effect.provide(createSuccessLayer({ outputs: [] })),
      Effect.provide(makeConfigLayer({ apiKey, url: 'https://galaxy.example.com' })),
      Effect.provide(createLogEntryCaptureLayer(entries)),
      Effect.runPromise,
    )

    expect(result).toEqual({ outputs: [] })
    const upload = { historyId: 'history-id', name: 'reads.fastq', function: 'uploadFileToHistoryFromBufferEffect' }
    expect(entries.filter(e => e.message !== 'initialized')).toEqual([
      {
        level: 'INFO',
        message: '[uploadFileToHistoryFromBufferEffect] starting TUS upload',
        annotations: { ...upload, size: 8 },
      },
      {
        level: 'INFO',
        message: '[uploadFileToHistoryFromBufferEffect] TUS upload complete',
        annotations: { ...upload, sessionId: 'session-abc123', retries: 0 },
      },
      {
        level: 'INFO',
        message: '[uploadFileToHistoryFromBufferEffect] uploaded file to history',
        annotations: upload,
      },
    ])
    // The key travels in the upload's headers; no line may carry it (#117).
    expect(JSON.stringify(entries)).not.toContain(apiKey)
  })

  it('records the upload on the wide event under galaxy.upload', async () => {
    mockUrl = 'https://galaxy.example.com/api/upload/resumable_upload/session-abc123'
    setTimeout(() => mockUploadInstance?.triggerSuccess(), 10)
    const logger = createRequestLogger()

    const result = await uploadFileToHistoryFromBufferEffect({
      historyId: 'history-id',
      name: 'reads.fastq',
      buffer: Buffer.from('ACGTACGT'),
    }).pipe(
      Effect.provide(createSuccessLayer({ outputs: [] })),
      Effect.provide(makeConfigLayer({ apiKey: 'secret-api-key-0123', url: 'https://galaxy.example.com' })),
      Effect.provideService(EvlogLogger, logger),
      Effect.runPromise,
    )

    expect(result).toEqual({ outputs: [] })
    const event = logger.emit() as Record<string, unknown>
    // The upload's `api/tools/fetch` call is one of the totals too: a mock
    // fetch reports no status, so `statuses` stays empty.
    expect(event.galaxy).toEqual({
      calls: {
        count: 1,
        retries: 0,
        timeouts: 0,
        totalMs: expect.any(Number),
        slowestMs: expect.any(Number),
        statuses: {},
      },
      upload: {
        sessionId: 'session-abc123',
        bytes: 8,
        retries: 0,
        durationMs: expect.any(Number),
      },
    })
    // The mock's success fires after its 10 ms timer, armed before the effect
    // ran, so the span is a few milliseconds — but never zero: a stuck-at-0
    // durationMs is a recording bug, not a fast upload.
    expect((event.galaxy as { upload: { durationMs: number } }).upload.durationMs).toBeGreaterThan(0)
  })

  it('replaces an earlier upload\'s fields with the second\'s', async () => {
    const logger = createRequestLogger()
    mockUrl = 'https://galaxy.example.com/api/upload/resumable_upload/session-abc123'
    setTimeout(() => mockUploadInstance?.triggerSuccess(), 10)
    await uploadFileToHistoryFromBufferEffect({
      historyId: 'history-id',
      name: 'a.fastq',
      buffer: Buffer.from('ACGTACGT'),
    }).pipe(
      Effect.provide(createSuccessLayer({ outputs: [] })),
      Effect.provide(makeConfigLayer({ apiKey: 'secret-api-key-0123', url: 'https://galaxy.example.com' })),
      Effect.provideService(EvlogLogger, logger),
      Effect.runPromise,
    )

    mockUrl = 'https://galaxy.example.com/api/upload/resumable_upload/session-def456'
    setTimeout(() => mockUploadInstance?.triggerSuccess(), 10)
    await uploadFileToHistoryFromBufferEffect({
      historyId: 'history-id',
      name: 'b.fastq',
      buffer: Buffer.from('GGGGGGGGGG'),
    }).pipe(
      Effect.provide(createSuccessLayer({ outputs: [] })),
      Effect.provide(makeConfigLayer({ apiKey: 'secret-api-key-0123', url: 'https://galaxy.example.com' })),
      Effect.provideService(EvlogLogger, logger),
      Effect.runPromise,
    )

    const event = logger.emit() as Record<string, unknown>
    // One `galaxy.upload` per event: the second upload's fields, not a merge
    // that keeps the first's session or size.
    expect((event.galaxy as { upload: unknown }).upload).toEqual({
      sessionId: 'session-def456',
      bytes: 10,
      retries: 0,
      durationMs: expect.any(Number),
    })
    // The mock's success fires after its 10 ms timer, armed before the effect
    // ran, so the span is a few milliseconds — but never zero.
    expect((event.galaxy as { upload: { durationMs: number } }).upload.durationMs).toBeGreaterThan(0)
  })

  // #267, as for the URL upload: the history is the caller's to remove
  it('fails with the upload\'s own error and leaves the history alone, even where its removal would fail', async () => {
    mockUrl = 'https://galaxy.example.com/api/upload/resumable_upload/session-abc123'
    setTimeout(() => mockUploadInstance?.triggerSuccess(), 10)
    const paths: string[] = []
    const layer = Layer.succeed(GalaxyFetch, (async (path: string) => {
      paths.push(path)
      if (path === 'api/tools/fetch')
        throw Object.assign(new Error('Galaxy refused the upload'), { statusCode: 400 })
      throw Object.assign(new Error('Galaxy is down'), { statusCode: 502 })
    }) as never)

    const exit = await uploadFileToHistoryFromBufferEffect({
      historyId: 'history-id',
      name: 'reads.fastq',
      buffer: Buffer.from('ACGTACGT'),
    }).pipe(
      Effect.provide(layer),
      Effect.provide(makeConfigLayer({ apiKey: 'secret-api-key-0123', url: 'https://galaxy.example.com' })),
      Effect.runPromiseExit,
    )

    expect(Exit.isFailure(exit)).toBe(true)
    if (!Exit.isFailure(exit))
      return
    const error = Cause.squash(exit.cause) as HistoryError
    expect(error).toBeInstanceOf(HistoryError)
    expect(error.message).toMatch(/^Error uploading file reads\.fastq: /)
    expect(error.statusCode).toBe(400)
    expect(paths).toEqual(['api/tools/fetch'])
  })

  it('logs the retries and the status an upload gave up on, and not Galaxy\'s response body (!257 R2, R3)', async () => {
    const entries: CapturedLogEntry[] = []
    // What tus hands `onError` when it gives up: its message ends with the
    // response's body (tus-js-client 4.3.1, lib.esm/error.js), here a proxy's
    // error page.
    const body = `<html><body>${'Bad Gateway '.repeat(400)}</body></html>`
    const gaveUp = Object.assign(
      new Error(`tus: unexpected response while uploading chunk, originated from request (method: PATCH, url: https://galaxy.example.com/api/upload/resumable_upload/abc, response code: 502, response text: ${body}, request id: n/a)`),
      { originalRequest: {}, originalResponse: { getStatus: () => 502 } },
    ) as unknown as TusTypes.DetailedError
    setTimeout(() => {
      askRetry(503)
      askRetry(502)
      mockUploadInstance?.options.onError?.(gaveUp)
    }, 10)

    const logger = createRequestLogger()

    const exit = await uploadFileToHistoryFromBufferEffect({
      historyId: 'history-id',
      name: 'reads.fastq',
      buffer: Buffer.from('ACGTACGT'),
    }).pipe(
      Effect.provide(createSuccessLayer({ outputs: [] })),
      Effect.provide(makeConfigLayer({ apiKey: 'secret-api-key-0123', url: 'https://galaxy.example.com' })),
      Effect.provide(createLogEntryCaptureLayer(entries)),
      Effect.provideService(EvlogLogger, logger),
      Effect.runPromiseExit,
    )

    expect(exit._tag).toBe('Failure')
    expect(entries.filter(e => e.level === 'ERROR')).toEqual([{
      level: 'ERROR',
      message: '[uploadFileToHistoryFromBufferEffect] TUS upload failed',
      annotations: {
        historyId: 'history-id',
        name: 'reads.fastq',
        function: 'uploadFileToHistoryFromBufferEffect',
        retries: 2,
        status: 502,
      },
    }])
    // Effect's own runtime adds a debug line holding the whole failure when a
    // test runs the failing effect bare; a host folds the exit first
    // (nuxt-galaxy's handlers end in `Effect.exit`). blendtype's lines are the
    // ones under test.
    const blendtypeLines = entries.filter(e => e.message.startsWith('[uploadFileToHistoryFromBufferEffect]'))
    expect(JSON.stringify(blendtypeLines)).not.toContain('Bad Gateway')

    // The spec's promise, pinned: an upload that gave up records nothing, so
    // a request that retried the whole upload shows only the one that
    // completed — the event carries the calls the attempt made, and no
    // `galaxy.upload`.
    expect(logger.emit() as Record<string, unknown>).not.toHaveProperty('galaxy.upload')
  })
})

describe('deleteHistory (Promise wrapper)', () => {
  it('should resolve on successful deletion', async () => {
    const result = await deleteHistory('hist-to-delete', createSuccessLayer(mockGalaxyHistory))
    expect(result).toEqual(mockGalaxyHistory)
  })

  it('should map Service Unavailable to GalaxyServiceUnavailable', async () => {
    try {
      await deleteHistory('hist-to-delete', createServiceUnavailableLayer())
      expect.unreachable('Should have thrown')
    }
    catch (error) {
      expect(error).toBeInstanceOf(GalaxyServiceUnavailable)
    }
  })
})

// ============================================================================
// downloadDatasetEffect
// ============================================================================

describe('downloadDatasetEffect', () => {
  it('should return empty blob when file_size is 0', () =>
    pipe(
      Effect.gen(function* () {
        // The first call to fetchApi returns the dataset description (via getDatasetEffect),
        // the second would return the blob. With file_size=0, only one call is made.
        const result = yield* downloadDatasetEffect('hist-1', 'ds-1')
        expect(result).toBeInstanceOf(Blob)
        expect(result.size).toBe(0)
      }),
      Effect.provide(createSuccessLayer({ ...mockGalaxyDataset, file_size: 0 })),
      Effect.runPromise,
    ))

  it('should handle network failures', () =>
    pipe(
      Effect.gen(function* () {
        const exit = yield* Effect.exit(
          downloadDatasetEffect('hist-1', 'ds-1'),
        )

        // downloadDatasetEffect first calls getDatasetEffect, which fails
        // with DatasetError when the fetch layer fails
        expectFailure(exit, (error) => {
          expect((error as any)._tag).toBeDefined()
        })
      }),
      Effect.provide(
        createFailureLayer(new Error(ERROR_MESSAGES.NETWORK_REFUSED)),
      ),
      Effect.runPromise,
    ))
})

describe('downloadDataset (Promise wrapper)', () => {
  it('should resolve with empty blob for zero-size dataset', async () => {
    const result = await downloadDataset(
      'hist-1',
      'ds-1',
      createSuccessLayer({ ...mockGalaxyDataset, file_size: 0 }),
    )
    expect(result).toBeInstanceOf(Blob)
    expect(result.size).toBe(0)
  })

  it('should map Service Unavailable to GalaxyServiceUnavailable', async () => {
    try {
      await downloadDataset('hist-1', 'ds-1', createServiceUnavailableLayer())
      expect.unreachable('Should have thrown')
    }
    catch (error) {
      expect(error).toBeInstanceOf(GalaxyServiceUnavailable)
    }
  })
})

function createMockGalaxyLayer(responses: Record<string, unknown>): Layer.Layer<GalaxyFetch> {
  return Layer.succeed(
    GalaxyFetch,
    (async (url: string, _options?: unknown) => {
      const response = responses[url]
      if (response !== undefined)
        return response
      throw new Error(`Unexpected request URL: ${url}`)
    }) as unknown as GalaxyFetch['Service'],
  )
}

// ============================================================================
// downloadDatasetStreamEffect
// ============================================================================

describe('downloadDatasetStreamEffect', () => {
  it('returns null for zero-byte dataset', async () => {
    const logs: string[] = []
    const logLayer = createLogCaptureLayer(logs)
    const layer = createMockGalaxyLayer({
      'api/histories/hid/contents/did': { file_size: 0, id: 'did', state: 'ok' },
    })
    const result = await downloadDatasetStreamEffect('hid', 'did').pipe(
      Effect.scoped,
      Effect.provide(layer),
      Effect.provide(logLayer),
      Effect.runPromise,
    )
    expect(result).toBeNull()
    expect(logs).toHaveLength(3)
    expect(logs.some(l => l.includes('[INFO] [downloadDatasetStreamEffect] start'))).toBe(true)
    expect(logs.some(l => l.includes('file_size=0'))).toBe(true)
    expect(logs.some(l => l.includes('state="ok"'))).toBe(true)
    expect(logs.some(l => l.includes('returning null because file_size === 0'))).toBe(true)
    expect(logs.every(l => l.includes('historyId="hid"') && l.includes('datasetId="did"') && l.includes('function="downloadDatasetStreamEffect"'))).toBe(true)
  })

  it('logs every line at info with the dataset\'s identifiers as annotations', async () => {
    const entries: CapturedLogEntry[] = []
    const layer = createMockGalaxyLayer({
      'api/histories/hid/contents/did': { file_size: 0, id: 'did', state: 'ok' },
    })

    const result = await downloadDatasetStreamEffect('hid', 'did').pipe(
      Effect.scoped,
      Effect.provide(layer),
      Effect.provide(createLogEntryCaptureLayer(entries)),
      Effect.runPromise,
    )

    expect(result).toBeNull()
    expect(entries).toHaveLength(3)
    expect(entries.every(e => e.level === 'INFO')).toBe(true)
    expect(entries[0]).toEqual({
      level: 'INFO',
      message: '[downloadDatasetStreamEffect] start',
      annotations: { historyId: 'hid', datasetId: 'did', function: 'downloadDatasetStreamEffect' },
    })
    expect(entries[1]?.annotations).toMatchObject({ historyId: 'hid', datasetId: 'did', file_size: 0, state: 'ok' })
    expect(entries[2]?.message).toContain('returning null because file_size === 0')
  })

  it('returns a stream for non-empty dataset', async () => {
    const logs: string[] = []
    const logLayer = createLogCaptureLayer(logs)
    const stream = new ReadableStream({
      start(c) {
        c.enqueue(new Uint8Array([1, 2, 3]))
        c.close()
      },
    })
    const layer = createMockGalaxyLayer({
      'api/histories/hid/contents/did/display': stream,
      'api/histories/hid/contents/did': { file_size: 3, id: 'did', state: 'ok' },
    })
    // The stream is read inside the scope, which owns its request.
    const bytes = await downloadDatasetStreamEffect('hid', 'did').pipe(
      Effect.flatMap(result => Effect.promise(() => new Response(result as ReadableStream<Uint8Array>).arrayBuffer())),
      Effect.scoped,
      Effect.provide(layer),
      Effect.provide(logLayer),
      Effect.runPromise,
    )
    expect(new Uint8Array(bytes)).toEqual(new Uint8Array([1, 2, 3]))
    expect(logs).toHaveLength(4)
    expect(logs.some(l => l.includes('[INFO] [downloadDatasetStreamEffect] start'))).toBe(true)
    expect(logs.some(l => l.includes('file_size=3'))).toBe(true)
    expect(logs.some(l => l.includes('state="ok"'))).toBe(true)
    expect(logs.some(l => l.includes('fetching stream'))).toBe(true)
    expect(logs.some(l => l.includes('url="api/histories/hid/contents/did/display"'))).toBe(true)
    expect(logs.some(l => l.includes('stream fetched successfully'))).toBe(true)
    expect(logs.some(l => l.includes('streamType="ReadableStream"'))).toBe(true)
    expect(logs.every(l => l.includes('historyId="hid"') && l.includes('datasetId="did"') && l.includes('function="downloadDatasetStreamEffect"'))).toBe(true)
  })

  it('wraps getDatasetEffect failures in HistoryError', async () => {
    const entries: CapturedLogEntry[] = []
    const logLayer = createLogEntryCaptureLayer(entries)
    const layer = Layer.succeed(
      GalaxyFetch,
      (async (url: string) => {
        if (url === 'api/histories/hid/contents/did')
          throw new Error('dataset lookup failed')
        throw new Error(`Unexpected request URL: ${url}`)
      }) as unknown as GalaxyFetch['Service'],
    )

    const exit = await downloadDatasetStreamEffect('hid', 'did').pipe(
      Effect.scoped,
      Effect.provide(layer),
      Effect.provide(logLayer),
      Effect.exit,
      Effect.runPromise,
    )

    expectFailure(exit, (error) => {
      expect(error).toBeInstanceOf(HistoryError)
      expect(error.message).toContain('Error getting dataset')
      expect(error.historyId).toBe('hid')
    })
    // Effect adds a debug line of its own when the fiber fails.
    expect(entries.filter(e => e.level !== 'DEBUG')).toEqual([
      { level: 'INFO', message: '[downloadDatasetStreamEffect] start', annotations: { historyId: 'hid', datasetId: 'did', function: 'downloadDatasetStreamEffect' } },
      {
        level: 'ERROR',
        message: '[downloadDatasetStreamEffect] error getting dataset',
        annotations: { historyId: 'hid', datasetId: 'did', function: 'downloadDatasetStreamEffect', error: 'Error getting dataset did: dataset lookup failed' },
      },
    ])
  })

  it('wraps display fetch failures in HistoryError', async () => {
    const entries: CapturedLogEntry[] = []
    const logLayer = createLogEntryCaptureLayer(entries)
    const layer = Layer.succeed(
      GalaxyFetch,
      (async (url: string) => {
        if (url === 'api/histories/hid/contents/did')
          return { file_size: 3, id: 'did', state: 'ok' }
        if (url === 'api/histories/hid/contents/did/display')
          throw new Error('stream fetch failed')
        throw new Error(`Unexpected request URL: ${url}`)
      }) as unknown as GalaxyFetch['Service'],
    )

    const exit = await downloadDatasetStreamEffect('hid', 'did').pipe(
      Effect.scoped,
      Effect.provide(layer),
      Effect.provide(logLayer),
      Effect.exit,
      Effect.runPromise,
    )

    expectFailure(exit, (error) => {
      expect(error).toBeInstanceOf(HistoryError)
      expect(error.message).toContain('Error downloading stream')
      expect(error.historyId).toBe('hid')
    })
    expect(entries.filter(e => e.level !== 'DEBUG')).toEqual([
      { level: 'INFO', message: '[downloadDatasetStreamEffect] start', annotations: { historyId: 'hid', datasetId: 'did', function: 'downloadDatasetStreamEffect' } },
      {
        level: 'INFO',
        message: '[downloadDatasetStreamEffect] dataset file_size and state',
        annotations: { ...{ historyId: 'hid', datasetId: 'did', function: 'downloadDatasetStreamEffect' }, file_size: 3, state: 'ok' },
      },
      {
        level: 'INFO',
        message: '[downloadDatasetStreamEffect] fetching stream',
        annotations: { ...{ historyId: 'hid', datasetId: 'did', function: 'downloadDatasetStreamEffect' }, url: 'api/histories/hid/contents/did/display' },
      },
      {
        level: 'ERROR',
        message: '[downloadDatasetStreamEffect] error fetching stream',
        annotations: { historyId: 'hid', datasetId: 'did', function: 'downloadDatasetStreamEffect', error: 'Error: stream fetch failed' },
      },
    ])
  })
})

describe('downloadDatasetStream (Promise wrapper)', () => {
  it('should resolve with null for zero-byte dataset', async () => {
    const result = await downloadDatasetStream(
      'hid',
      'did',
      createMockGalaxyLayer({
        'api/histories/hid/contents/did': { file_size: 0, id: 'did', state: 'ok' },
      }),
    )
    expect(result).toBeNull()
  })

  it('should resolve with a stream for non-empty dataset', async () => {
    const stream = new ReadableStream({
      start(c) {
        c.enqueue(new Uint8Array([1, 2, 3]))
        c.close()
      },
    })
    const result = await downloadDatasetStream(
      'hid',
      'did',
      createMockGalaxyLayer({
        'api/histories/hid/contents/did/display': stream,
        'api/histories/hid/contents/did': { file_size: 3, id: 'did', state: 'ok' },
      }),
    )
    // Read after the wrapper resolved: no scope closed under the caller.
    const bytes = await new Response(result as ReadableStream<Uint8Array>).arrayBuffer()
    expect(new Uint8Array(bytes)).toEqual(new Uint8Array([1, 2, 3]))
  })

  // The Promise wrappers' contract (#249): a caller receives the tagged
  // error itself, so `instanceof` matches it.
  it('rejects with GalaxyServiceUnavailable when Galaxy answers 503', async () => {
    await expect(downloadDatasetStream('hid', 'did', createServiceUnavailableLayer()))
      .rejects
      .toBeInstanceOf(GalaxyServiceUnavailable)
  })

  it('rejects with the HistoryError itself on any other failure', async () => {
    const rejection = downloadDatasetStream('hid', 'did', createHttpErrorLayer(HTTP_STATUS_CODES.NOT_FOUND, 'Not Found'))
    await expect(rejection).rejects.toBeInstanceOf(HistoryError)
    await expect(rejection).rejects.toMatchObject({ statusCode: HTTP_STATUS_CODES.NOT_FOUND })
  })
})

// ============================================================================
// uploadWithTus
// ============================================================================

describe('uploadWithTus', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockUploadInstance = undefined
    mockUrl = undefined
  })

  describe('success cases', () => {
    it('should successfully upload and extract session ID from URL', () => {
      return pipe(
        Effect.gen(function* () {
          const file = createTestFile('test content', 'test.txt')
          const metadata = {
            history_id: 'test-history-id',
            name: 'test.txt',
            file_type: 'auto',
            dbkey: '?',
          }

          // Set the URL that will be returned
          mockUrl = 'https://galaxy.example.com/api/upload/resumable_upload/session-abc123'

          const effect = uploadWithTus(
            file,
            'https://galaxy.example.com/api/upload/resumable_upload/',
            metadata,
            'test-api-key',
            10485760,
          )

          // Trigger success callback asynchronously
          setTimeout(() => mockUploadInstance?.triggerSuccess(), 10)

          const result = yield* effect
          expect(result).toEqual({ sessionId: 'session-abc123', retries: 0 })
        }),
        Effect.runPromise,
      )
    })

    it('should handle URL with multiple path segments', () => {
      return pipe(
        Effect.gen(function* () {
          const file = createTestFile('test content', 'data.csv')
          const metadata = {
            history_id: 'history-456',
            name: 'data.csv',
            file_type: 'csv',
            dbkey: '?',
          }

          mockUrl = 'https://galaxy.example.com/upload/api/v1/resumable_upload/uploads/session-xyz789'

          const effect = uploadWithTus(
            file,
            'https://galaxy.example.com/upload/api/v1/resumable_upload/',
            metadata,
            'api-key-123',
            10485760,
          )

          setTimeout(() => mockUploadInstance?.triggerSuccess(), 10)

          const result = yield* effect
          expect(result).toEqual({ sessionId: 'session-xyz789', retries: 0 })
        }),
        Effect.runPromise,
      )
    })

    it('should use custom chunk size when provided', () => {
      return pipe(
        Effect.gen(function* () {
          const file = createTestFile('a'.repeat(100), 'small.txt')
          const customChunkSize = 5242880 // 5MB
          const metadata = {
            history_id: 'history-123',
            name: 'small.txt',
            file_type: 'auto',
            dbkey: '?',
          }

          mockUrl = 'https://galaxy.example.com/api/upload/resumable_upload/session-chunk'

          const effect = uploadWithTus(
            file,
            'https://galaxy.example.com/api/upload/resumable_upload/',
            metadata,
            'api-key',
            customChunkSize,
          )

          setTimeout(() => mockUploadInstance?.triggerSuccess(), 10)

          yield* effect

          // Verify Upload was called with custom chunk size
          expect(vi.mocked(tus.Upload)).toHaveBeenCalledWith(
            file,
            expect.objectContaining({
              chunkSize: customChunkSize,
            }),
          )
        }),
        Effect.runPromise,
      )
    })

    it('should pass correct configuration to TUS Upload', () => {
      return pipe(
        Effect.gen(function* () {
          const file = createTestFile('test', 'myfile.txt')
          const endpoint = 'https://galaxy.example.com/api/upload/resumable_upload/'
          const apiKey = 'my-api-key'
          const metadata = {
            history_id: 'hist-123',
            name: 'myfile.txt',
            file_type: 'txt',
            dbkey: '?',
          }

          mockUrl = 'https://galaxy.example.com/api/upload/resumable_upload/session-123'

          const effect = uploadWithTus(file, endpoint, metadata, apiKey)

          setTimeout(() => mockUploadInstance?.triggerSuccess(), 10)

          yield* effect

          expect(vi.mocked(tus.Upload)).toHaveBeenCalledWith(
            file,
            expect.objectContaining({
              endpoint,
              retryDelays: [0, 3000, 10000],
              metadata,
              headers: {
                'x-api-key': apiKey,
              },
            }),
          )
        }),
        Effect.runPromise,
      )
    })
  })

  // tus-js-client decides on its own whether to retry a failed request; the
  // upload counts the times it said yes. These stand in for tus by asking the
  // `onShouldRetry` it was given (`askRetry`), the way `_emitError` does.
  describe('retries', () => {
    it('keeps tus\'s own decision and counts the retries it makes', async () => {
      mockUrl = 'https://galaxy.example.com/api/upload/resumable_upload/session-abc123'
      const upload = uploadWithTus(createTestFile('x', 'x.txt'), 'https://galaxy.example.com/api/upload/resumable_upload/', {}, 'key')
      const decisions: boolean[] = []
      setTimeout(() => {
        decisions.push(askRetry(503), askRetry(404), askRetry(409))
        mockUploadInstance?.triggerSuccess()
      }, 10)

      const result = await Effect.runPromise(upload)

      // tus retries a 5xx and a 409, never another 4xx
      expect(decisions).toEqual([true, false, true])
      expect(result).toEqual({ sessionId: 'session-abc123', retries: 2 })
    })

    it('reports the retries made before the upload failed', async () => {
      const upload = uploadWithTus(createTestFile('x', 'x.txt'), 'https://galaxy.example.com/api/upload/resumable_upload/', {}, 'key')
      setTimeout(() => {
        askRetry(503)
        mockUploadInstance?.triggerError(new Error('gave up'))
      }, 10)

      const exit = await Effect.runPromiseExit(upload)

      expectFailure(exit, (error: TusUploadError) => {
        expect(error.retries).toBe(1)
      })
    })
  })

  describe('error cases', () => {
    it('should fail with TusUploadError on upload failure', () => {
      return pipe(
        Effect.gen(function* () {
          const file = createTestFile('test', 'test.txt')
          const metadata = {
            history_id: '123',
            name: 'test.txt',
            file_type: 'auto',
            dbkey: '?',
          }

          const effect = uploadWithTus(
            file,
            'https://galaxy.example.com/api/upload/resumable_upload/',
            metadata,
            'api-key',
          )

          // Trigger error callback asynchronously
          setTimeout(() => mockUploadInstance?.triggerError(new Error('Upload failed: network timeout')), 10)

          const exit = yield* Effect.exit(effect)

          expectFailure(exit, (error: TusUploadError) => {
            expect(error).toBeInstanceOf(Error)
            expect('_tag' in error && error._tag).toBe('TusUploadError')
            expect('message' in error && error.message).toBe('TUS upload failed: Upload failed: network timeout')
            expect('cause' in error && error.cause).toBeInstanceOf(Error)
          })
        }),
        Effect.runPromise,
      )
    })

    it('should handle error with empty message', () => {
      return pipe(
        Effect.gen(function* () {
          const file = createTestFile('test', 'test.txt')
          const metadata = {
            history_id: '123',
            name: 'test.txt',
            file_type: 'auto',
            dbkey: '?',
          }

          const effect = uploadWithTus(
            file,
            'https://galaxy.example.com/api/upload/resumable_upload/',
            metadata,
            'api-key',
          )

          setTimeout(() => mockUploadInstance?.triggerError(new Error('Empty error happened')), 10)

          const exit = yield* Effect.exit(effect)

          expectFailure(exit, (error: TusUploadError) => {
            expect('_tag' in error && error._tag).toBe('TusUploadError')
            expect('message' in error && error.message).toBe('TUS upload failed: Empty error happened')
          })
        }),
        Effect.runPromise,
      )
    })
  })

  describe('edge cases', () => {
    it('should return empty string when URL is undefined', () => {
      return pipe(
        Effect.gen(function* () {
          const file = createTestFile('test', 'test.txt')
          const metadata = {
            history_id: '123',
            name: 'test.txt',
            file_type: 'auto',
            dbkey: '?',
          }

          mockUrl = undefined

          const effect = uploadWithTus(
            file,
            'https://galaxy.example.com/api/upload/resumable_upload/',
            metadata,
            'api-key',
          )

          setTimeout(() => mockUploadInstance?.triggerSuccess(), 10)

          const result = yield* effect
          expect(result).toEqual({ sessionId: '', retries: 0 })
        }),
        Effect.runPromise,
      )
    })

    it('should handle URL ending with trailing slash', () => {
      return pipe(
        Effect.gen(function* () {
          const file = createTestFile('test', 'test.txt')
          const metadata = {
            history_id: '123',
            name: 'test.txt',
            file_type: 'auto',
            dbkey: '?',
          }

          mockUrl = 'https://galaxy.example.com/api/upload/resumable_upload/session-trailing/'

          const effect = uploadWithTus(
            file,
            'https://galaxy.example.com/api/upload/resumable_upload/',
            metadata,
            'api-key',
          )

          setTimeout(() => mockUploadInstance?.triggerSuccess(), 10)

          const result = yield* effect
          expect(result).toEqual({ sessionId: '', retries: 0 })
        }),
        Effect.runPromise,
      )
    })

    it('should handle empty file', () => {
      return pipe(
        Effect.gen(function* () {
          const file = createTestFile('', 'empty.txt')
          const metadata = {
            history_id: '123',
            name: 'empty.txt',
            file_type: 'auto',
            dbkey: '?',
          }

          mockUrl = 'https://galaxy.example.com/api/upload/resumable_upload/session-empty'

          const effect = uploadWithTus(
            file,
            'https://galaxy.example.com/api/upload/resumable_upload/',
            metadata,
            'api-key',
          )

          setTimeout(() => mockUploadInstance?.triggerSuccess(), 10)

          const result = yield* effect
          expect(result).toEqual({ sessionId: 'session-empty', retries: 0 })

          // Verify file was passed correctly
          expect(vi.mocked(tus.Upload)).toHaveBeenCalledWith(
            file,
            expect.any(Object),
          )
        }),
        Effect.runPromise,
      )
    })

    it('should default chunk size to 10485760 when not specified', () => {
      return pipe(
        Effect.gen(function* () {
          const file = createTestFile('test', 'test.txt')
          const metadata = {
            history_id: '123',
            name: 'test.txt',
            file_type: 'auto',
            dbkey: '?',
          }

          mockUrl = 'https://galaxy.example.com/api/upload/resumable_upload/session-default'

          const effect = uploadWithTus(
            file,
            'https://galaxy.example.com/api/upload/resumable_upload/',
            metadata,
            'api-key',
            // No chunkSize parameter - should use default
          )

          setTimeout(() => mockUploadInstance?.triggerSuccess(), 10)

          yield* effect

          expect(vi.mocked(tus.Upload)).toHaveBeenCalledWith(
            expect.any(File),
            expect.objectContaining({
              chunkSize: 10485760,
            }),
          )
        }),
        Effect.runPromise,
      )
    })

    it('should handle URL with only domain (no path)', () => {
      return pipe(
        Effect.gen(function* () {
          const file = createTestFile('test', 'test.txt')
          const metadata = {
            history_id: '123',
            name: 'test.txt',
            file_type: 'auto',
            dbkey: '?',
          }

          mockUrl = 'https://galaxy.example.com'

          const effect = uploadWithTus(
            file,
            'https://galaxy.example.com/api/upload/resumable_upload/',
            metadata,
            'api-key',
          )

          setTimeout(() => mockUploadInstance?.triggerSuccess(), 10)

          const result = yield* effect
          expect(result).toEqual({ sessionId: 'galaxy.example.com', retries: 0 })
        }),
        Effect.runPromise,
      )
    })
  })
})
