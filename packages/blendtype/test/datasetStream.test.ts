import type { AddressInfo } from 'node:net'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { Cause, Effect, Layer } from 'effect'
import { createRequestLogger, initLogger } from 'evlog'
import { EvlogLogger } from 'evlog/effect'
import { describe, expect, it } from 'vitest'
import { makeConfigLayer } from '../src/config'
import { HistoryError } from '../src/errors'
import { GalaxyFetch, makeGalaxyLayer } from '../src/galaxy'
import { downloadDatasetStream, downloadDatasetStreamEffect } from '../src/histories'
import { createRequestHoldingLayer, mockGalaxyDataset } from './fixtures'

/**
 * A dataset download answers its headers, and the call that sent it
 * resolves, long before its body is read (#238, R1 of the !255 first
 * review). These tests hold the body to the same limits as the call:
 * `callTimeoutMs` cuts off a body that stops sending, and the scope the
 * stream is read in owns its request, so an interrupted reader — an
 * analysis past its time limit, a shutdown — aborts it.
 */

// evlog's own pipeline prints every emitted event; a no-op drain keeps the
// test output clean while `emit()` still returns the event to inspect.
initLogger({ env: { service: 'wide-event-stream-test' }, pretty: false, drain: () => {} })

/** The call limit, scaled down. */
const callTimeoutMs = 50
/** The budget of whatever reads the stream, as the sync's analysis limit is, scaled down. */
const attemptLimitMs = 300

type GalaxyFetchService = GalaxyFetch['Service']

/**
 * A Galaxy stand-in for one dataset download: it describes the dataset, then
 * answers `/display` at once — its headers — with a body that sends `chunks`
 * and then nothing more, until its request is aborted, which errors the
 * body as a real fetch's abort does. `display` keeps the signal that
 * request was sent with.
 */
function stallingDownload(chunks: Uint8Array[] = [new Uint8Array([1, 2, 3])]) {
  const display: { signal?: AbortSignal } = {}
  const layer = Layer.succeed(
    GalaxyFetch,
    (async (url: string, options?: { signal?: AbortSignal }) => {
      if (!url.endsWith('/display'))
        return mockGalaxyDataset
      const signal = options?.signal
      display.signal = signal
      return new ReadableStream<Uint8Array>({
        start(controller) {
          for (const chunk of chunks)
            controller.enqueue(chunk)
          signal?.addEventListener('abort', () => controller.error(signal.reason))
        },
      })
    }) as unknown as GalaxyFetchService,
  )
  return { layer, display }
}

/**
 * A stand-in whose body keeps sending: `count` chunks, one every `gapMs`,
 * then the end. Each gap is under the call limit, the whole body is not.
 */
function drippingDownload(count: number, gapMs: number) {
  return Layer.succeed(
    GalaxyFetch,
    (async (url: string) => {
      if (!url.endsWith('/display'))
        return mockGalaxyDataset
      let sent = 0
      return new ReadableStream<Uint8Array>({
        async pull(controller) {
          await new Promise(resolve => setTimeout(resolve, gapMs))
          if (sent === count) {
            controller.close()
            return
          }
          sent++
          controller.enqueue(new Uint8Array([sent]))
        },
      }, { highWaterMark: 0 })
    }) as unknown as GalaxyFetchService,
  )
}

function withCallLimit(limitMs?: number) {
  return makeConfigLayer({ apiKey: 'test-key', url: 'https://galaxy.test', callTimeoutMs: limitMs })
}

/** Reads a stream to its end: the chunks it sent, or the error it ended on. */
async function readAll(stream: ReadableStream<Uint8Array>): Promise<{ chunks: Uint8Array[], error?: unknown }> {
  const reader = stream.getReader()
  const chunks: Uint8Array[] = []
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done)
        return { chunks }
      chunks.push(value)
    }
  }
  catch (error) {
    return { chunks, error }
  }
}

describe('a dataset download with callTimeoutMs', () => {
  it('ends the body with the operation\'s own error once Galaxy sends nothing for the limit, and aborts its request', async () => {
    const galaxy = stallingDownload()
    const started = Date.now()

    const outcome = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const stream = yield* downloadDatasetStreamEffect('hid', 'did')
      const read = yield* Effect.promise(() => readAll(stream as ReadableStream<Uint8Array>))
      // Asked inside the scope, before it closes: the stall itself ended
      // the request, not the scope's finalizer.
      return { read, abortedByTheStall: galaxy.display.signal?.aborted }
    })).pipe(
      Effect.provide(galaxy.layer),
      Effect.provide(withCallLimit(callTimeoutMs)),
      Effect.timeout(attemptLimitMs),
      Effect.result,
    ))

    const elapsedMs = Date.now() - started
    expect(outcome._tag, 'the read ended before the reader\'s own budget ran out').toBe('Success')
    const { read, abortedByTheStall } = (outcome as Extract<typeof outcome, { _tag: 'Success' }>).success
    // The chunk Galaxy did send arrived; then the body failed, as a call
    // past its limit does: with the operation's own domain error and the
    // timeout as its cause.
    expect(read.chunks).toEqual([new Uint8Array([1, 2, 3])])
    expect(read.error).toBeInstanceOf(HistoryError)
    expect((read.error as HistoryError).message).toContain('Galaxy sent no data within 50 ms')
    expect(Cause.isTimeoutError((read.error as HistoryError).cause)).toBe(true)
    expect(abortedByTheStall).toBe(true)
    expect(elapsedMs).toBeGreaterThanOrEqual(callTimeoutMs)
    expect(elapsedMs).toBeLessThan(attemptLimitMs)
  })

  it('fails a download whose headers never come once the limit passes, and aborts its request then, not when the scope closes', async () => {
    const standin = createRequestHoldingLayer({ 'api/histories/hid/contents/did': mockGalaxyDataset })

    const { result, abortedBeforeTheScopeClosed } = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const result = yield* Effect.result(downloadDatasetStreamEffect('hid', 'did'))
      const display = standin.requests.find(request => request.url.endsWith('/display'))
      return { result, abortedBeforeTheScopeClosed: display?.signal?.aborted }
    })).pipe(
      Effect.provide(standin),
      Effect.provide(withCallLimit(callTimeoutMs)),
      Effect.timeout(attemptLimitMs),
    ))

    expect(result._tag).toBe('Failure')
    const error = (result as Extract<typeof result, { _tag: 'Failure' }>).failure
    expect(error).toBeInstanceOf(HistoryError)
    expect(Cause.isTimeoutError(error.cause)).toBe(true)
    expect(abortedBeforeTheScopeClosed).toBe(true)
  })

  it('lets a body that keeps sending run past the limit: the limit is on silence, not on the whole body', async () => {
    const started = Date.now()

    const read = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const stream = yield* downloadDatasetStreamEffect('hid', 'did')
      return yield* Effect.promise(() => readAll(stream as ReadableStream<Uint8Array>))
    })).pipe(
      Effect.provide(drippingDownload(6, 20)),
      Effect.provide(withCallLimit(100)),
    ))

    expect(read.error).toBeUndefined()
    expect(read.chunks).toHaveLength(6)
    expect(Date.now() - started).toBeGreaterThan(100)
  })
})

describe('a dataset download read in a scope', () => {
  it('aborts its request, and fails the read under way, when an interruption closes the scope', async () => {
    // No call limit: only the reader's budget can end this read.
    const galaxy = stallingDownload()
    const readerBudgetMs = 50
    let read: Promise<{ chunks: Uint8Array[], error?: unknown }> | undefined
    const logger = createRequestLogger()

    const outcome = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const stream = yield* downloadDatasetStreamEffect('hid', 'did')
      read = readAll(stream as ReadableStream<Uint8Array>)
      return yield* Effect.promise(() => read!)
    })).pipe(
      Effect.provide(galaxy.layer),
      Effect.provide(withCallLimit()),
      Effect.provideService(EvlogLogger, logger),
      Effect.timeout(readerBudgetMs),
      Effect.result,
    ))

    expect(outcome._tag).toBe('Failure')
    expect(Cause.isTimeoutError((outcome as Extract<typeof outcome, { _tag: 'Failure' }>).failure)).toBe(true)
    expect(galaxy.display.signal?.aborted).toBe(true)
    // The reader the interruption left behind — the sync's upload — stops
    // too: its read fails instead of waiting for a body that may still come.
    const { error } = await read!
    expect(error).toBeInstanceOf(HistoryError)
    // An interruption is not a timeout: the abort the scope's close brought
    // is not the stall timer's `TimeoutError`, so no timeout is recorded.
    expect(logger.emit() as Record<string, unknown>).toHaveProperty('galaxy.calls.timeouts', 0)
  })

  it('leaves the request alone until the scope closes, so the stream can be read', async () => {
    const galaxy = stallingDownload([new Uint8Array([7])])

    await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      yield* downloadDatasetStreamEffect('hid', 'did')
      expect(galaxy.display.signal?.aborted).toBe(false)
    })).pipe(
      Effect.provide(galaxy.layer),
      Effect.provide(withCallLimit()),
    ))

    expect(galaxy.display.signal?.aborted).toBe(true)
  })
})

describe('the Promise wrapper', () => {
  it('hands the request to the stream: cancelling the stream aborts it', async () => {
    const galaxy = stallingDownload()

    const stream = await downloadDatasetStream('hid', 'did', Layer.merge(galaxy.layer, withCallLimit()))

    // No scope closed under the caller: the request is still open, and
    // what Galaxy sent can be read.
    expect(galaxy.display.signal?.aborted).toBe(false)
    const reader = (stream as ReadableStream<Uint8Array>).getReader()
    expect((await reader.read()).value).toEqual(new Uint8Array([1, 2, 3]))
    await reader.cancel()
    expect(galaxy.display.signal?.aborted).toBe(true)
  })
})

describe('against a real HTTP server', () => {
  it('closes the connection of a body that stalls past callTimeoutMs', async () => {
    let displayClosed: Promise<unknown> | undefined
    const server = createServer((request, response) => {
      if (request.url?.endsWith('/display')) {
        displayClosed = once(response, 'close')
        response.writeHead(200, { 'content-type': 'application/octet-stream' })
        // One chunk, then silence, with the connection held open.
        response.write(new Uint8Array([1, 2, 3]))
        return
      }
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify(mockGalaxyDataset))
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const { port } = server.address() as AddressInfo

    try {
      const layer = makeGalaxyLayer({ apiKey: 'test-key', url: `http://127.0.0.1:${port}`, callTimeoutMs })
      const started = Date.now()

      const read = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
        const stream = yield* downloadDatasetStreamEffect('hid', 'did')
        const outcome = yield* Effect.promise(() => readAll(stream as ReadableStream<Uint8Array>))
        // Galaxy's side of the request closed while the scope was still
        // open: the stall aborted it, not the scope.
        yield* Effect.promise(() => displayClosed!)
        return outcome
      })).pipe(
        Effect.provide(layer),
        Effect.timeout(attemptLimitMs),
      ))

      expect(read.error).toBeInstanceOf(HistoryError)
      expect(Cause.isTimeoutError((read.error as HistoryError).cause)).toBe(true)
      expect(Date.now() - started).toBeLessThan(attemptLimitMs)
    }
    finally {
      server.closeAllConnections()
      server.close()
    }
  })

  it('counts the dataset description and the display call, statuses included', async () => {
    const server = createServer((request, response) => {
      if (request.url?.endsWith('/display')) {
        response.writeHead(200, { 'content-type': 'application/octet-stream' })
        response.end(new Uint8Array([1, 2, 3]))
        return
      }
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify(mockGalaxyDataset))
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const { port } = server.address() as AddressInfo

    try {
      const logger = createRequestLogger()
      // The stream is read inside the scope: closing it aborts the request,
      // so a read left until after the scope has closed loses its body.
      const read = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
        const stream = yield* downloadDatasetStreamEffect('hid', 'did')
        return yield* Effect.promise(() => readAll(stream as ReadableStream<Uint8Array>))
      })).pipe(
        Effect.provide(makeGalaxyLayer({ apiKey: 'test-key', url: `http://127.0.0.1:${port}` })),
        Effect.provideService(EvlogLogger, logger),
      ))
      expect(read.error).toBeUndefined()
      expect(read.chunks).toEqual([new Uint8Array([1, 2, 3])])

      // The body request carries the transfer's signal, not the call's, so
      // the attempt's sink must follow it there (M4): the display response's
      // status reaches the event beside the dataset description's.
      expect(logger.emit() as Record<string, unknown>).toHaveProperty('galaxy.calls', {
        count: 2,
        retries: 0,
        timeouts: 0,
        totalMs: expect.any(Number),
        slowestMs: expect.any(Number),
        statuses: { 200: 2 },
      })
    }
    finally {
      server.closeAllConnections()
      server.close()
    }
  })

  it('counts a stalled body under timeouts, its headers already counted', async () => {
    const server = createServer((request, response) => {
      if (request.url?.endsWith('/display')) {
        response.writeHead(200, { 'content-type': 'application/octet-stream' })
        // One chunk, then silence, with the connection held open.
        response.write(new Uint8Array([1, 2, 3]))
        return
      }
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify(mockGalaxyDataset))
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const { port } = server.address() as AddressInfo

    try {
      const logger = createRequestLogger()
      // The stream is read inside the scope: closing it aborts the request,
      // so a read left until after the scope has closed loses its body.
      const read = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
        const stream = yield* downloadDatasetStreamEffect('hid', 'did')
        return yield* Effect.promise(() => readAll(stream as ReadableStream<Uint8Array>))
      })).pipe(
        Effect.provide(makeGalaxyLayer({ apiKey: 'test-key', url: `http://127.0.0.1:${port}`, callTimeoutMs })),
        Effect.provideService(EvlogLogger, logger),
        Effect.timeout(attemptLimitMs),
      ))

      expect(read.error).toBeInstanceOf(HistoryError)
      expect(Cause.isTimeoutError((read.error as HistoryError).cause)).toBe(true)

      // The stall adds to `timeouts` and to nothing else: the attempt
      // already settled at its headers, which the call counted, so `count`
      // and `statuses` are the description's and the display's.
      expect(logger.emit() as Record<string, unknown>).toHaveProperty('galaxy.calls', {
        count: 2,
        retries: 0,
        timeouts: 1,
        totalMs: expect.any(Number),
        slowestMs: expect.any(Number),
        statuses: { 200: 2 },
      })
    }
    finally {
      server.closeAllConnections()
      server.close()
    }
  })
})
