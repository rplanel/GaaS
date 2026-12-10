import type { GalaxyFetch } from '../src/galaxy'
import { Effect, Layer, Stream } from 'effect'
import { describe, expect, it } from 'vitest'
import { getDatasetEffect } from '../src/datasets'
import { streamGalaxyEventsEffect } from '../src/events'
import { GalaxyFetch as GalaxyFetchTag, getVersionEffect } from '../src/galaxy'
import { createHistoryEffect, deleteHistoryEffect, downloadDatasetEffect, downloadDatasetStreamEffect, getHistoriesEffect, getHistoryEffect, uploadFileToHistoryFromUrlEffect } from '../src/histories'
import { getInvocationEffect, getInvocationJobsSummaryEffect } from '../src/invocations'
import { getJobEffect } from '../src/jobs'
import { getToolEffect } from '../src/tools'
import { exportWorkflowEffect, getWorkflowEffect, getWorkflowRevisionsEffect, getWorkflowsEffect, invokeWorkflowEffect } from '../src/workflows'
import { mockGalaxyDataset } from './fixtures'

/**
 * Which calls retry, pinned (packages/blendtype/AGENTS.md, "An operation's
 * shape"). A read retries each Galaxy request it sends with one `withRetry`
 * and never two, so a 503 is asked again, three times at most; an effect
 * that calls another read inherits its retries, and a second `withRetry`
 * around it multiplies them, so a read that sends its own request wraps
 * that request, not the whole effect. A write runs once: a retried POST or
 * DELETE can land twice in Galaxy, starting a second invocation or
 * creating a second history.
 *
 * Each operation is handed a fetch that always answers 503, and the test
 * counts how many times its first request was sent: once means no retry,
 * four times means the default policy's three retries. Only repeats of that
 * request count, because a failed URL upload then deletes its history, a
 * second request that is not a retry.
 *
 * Galaxy's event stream is neither: it is opened once and never retried,
 * a refused connection included, since reconnecting is its caller's
 * (ADR 0012).
 *
 * Left out:
 * - `uploadFileToHistoryFromBufferEffect`: its upload goes through
 *   tus-js-client, which no `GalaxyFetch` stand-in reaches.
 */

type Operation = Effect.Effect<unknown, unknown, GalaxyFetch>

const reads: ReadonlyArray<readonly [string, Operation]> = [
  ['getVersionEffect', getVersionEffect],
  ['getDatasetEffect', getDatasetEffect('dataset-id', 'history-id')],
  ['getHistoryEffect', getHistoryEffect('history-id')],
  ['getHistoriesEffect', getHistoriesEffect()],
  ['getInvocationEffect', getInvocationEffect('invocation-id')],
  ['getInvocationJobsSummaryEffect', getInvocationJobsSummaryEffect('invocation-id')],
  ['getJobEffect', getJobEffect('job-id')],
  ['getToolEffect', getToolEffect('tool-id', '1.0.0')],
  ['getWorkflowEffect', getWorkflowEffect('workflow-id')],
  ['exportWorkflowEffect', exportWorkflowEffect('workflow-id')],
  ['getWorkflowsEffect', getWorkflowsEffect()],
  ['getWorkflowRevisionsEffect', getWorkflowRevisionsEffect('workflow-id')],
  ['downloadDatasetEffect', downloadDatasetEffect('history-id', 'dataset-id')],
  ['downloadDatasetStreamEffect', Effect.scoped(downloadDatasetStreamEffect('history-id', 'dataset-id'))],
]

const writes: ReadonlyArray<readonly [string, Operation]> = [
  ['createHistoryEffect', createHistoryEffect('history name')],
  ['deleteHistoryEffect', deleteHistoryEffect('history-id')],
  ['uploadFileToHistoryFromUrlEffect', uploadFileToHistoryFromUrlEffect({ historyId: 'history-id', name: 'file.txt', srcUrl: 'https://example.org/file.txt' })],
  ['invokeWorkflowEffect', invokeWorkflowEffect('history-id', 'workflow-id', {}, {})],
]

const streams: ReadonlyArray<readonly [string, Operation]> = [
  ['streamGalaxyEventsEffect', Stream.runDrain(streamGalaxyEventsEffect())],
]

const downloads: ReadonlyArray<readonly [string, Operation]> = [
  ['downloadDatasetEffect', downloadDatasetEffect('history-id', 'dataset-id')],
  ['downloadDatasetStreamEffect', Effect.scoped(downloadDatasetStreamEffect('history-id', 'dataset-id'))],
]

/** A fetch that always answers 503, and every request it was sent, as `METHOD url`. */
function alwaysUnavailable() {
  const requests: string[] = []
  const layer = Layer.succeed(
    GalaxyFetchTag,
    (async (url: string, options?: { method?: string }) => {
      requests.push(`${options?.method ?? 'GET'} ${url}`)
      throw Object.assign(new Error('Service Unavailable'), { statusCode: 503 })
    }) as unknown as typeof GalaxyFetchTag.Service,
  )
  return { layer, requests }
}

/** How many times the operation sent its first request. */
async function requestsSentFor(operation: Operation): Promise<number> {
  const fetch = alwaysUnavailable()
  await Effect.runPromise(operation.pipe(Effect.provide(fetch.layer), Effect.result))
  const [first] = fetch.requests
  return fetch.requests.filter(request => request === first).length
}

describe('a read retries a 503 three times', () => {
  it.concurrent.each(reads)('%s', async (_name, operation) => {
    expect(await requestsSentFor(operation)).toBe(4)
  })
})

describe('a write is sent once, even on a 503', () => {
  it.concurrent.each(writes)('%s', async (_name, operation) => {
    expect(await requestsSentFor(operation)).toBe(1)
  })
})

describe('a stream is opened once, even on a 503', () => {
  it.concurrent.each(streams)('%s', async (_name, operation) => {
    expect(await requestsSentFor(operation)).toBe(1)
  })
})

/** A fetch that answers the dataset request and fails its display request. */
function datasetDescribedButDisplayRefused(statusCode: number) {
  const requests: string[] = []
  const layer = Layer.succeed(
    GalaxyFetchTag,
    (async (url: string, options?: { method?: string }) => {
      if (url.endsWith('/display')) {
        requests.push(`${options?.method ?? 'GET'} ${url}`)
        throw Object.assign(new Error(`HTTP ${statusCode}`), { statusCode })
      }
      return mockGalaxyDataset
    }) as unknown as typeof GalaxyFetchTag.Service,
  )
  return { layer, requests }
}

/**
 * How many times a download sent its display request, once the dataset
 * request it starts from succeeds and Galaxy answers the display request
 * with the given status.
 */
async function displayRequestsSentFor(operation: Operation, statusCode: number): Promise<number> {
  const fetch = datasetDescribedButDisplayRefused(statusCode)
  await Effect.runPromise(operation.pipe(Effect.provide(fetch.layer), Effect.result))
  return fetch.requests.filter(request => request.endsWith('/display')).length
}

describe('a download retries its display request on a 503', () => {
  it.concurrent.each(downloads)('%s', async (_name, operation) => {
    expect(await displayRequestsSentFor(operation, 503)).toBe(4)
  })
})

describe('a download sends its display request once on a 404, which the retry policy leaves alone', () => {
  it.concurrent.each(downloads)('%s', async (_name, operation) => {
    expect(await displayRequestsSentFor(operation, 404)).toBe(1)
  })
})

/**
 * The waits the default policy makes between those attempts, pinned. The
 * counts above pass while every wait is 0 ms or while the waits move to
 * another shape, so only the waits say either happened. The v4 bump (#249)
 * rewrote this policy's `Schedule.intersect(recurs(3))` — v4 has no
 * `intersect` — as `Schedule.max` of the exponential and `recurs(3)` (the
 * research note, §2.2), and these waits are what show it kept them; a
 * rewrite that loses the waits, or doubles them, shows up here. The bounds
 * sit around the nominal 100/200/400 ms with room for a loaded machine's
 * overshoot (measured 106/202/404 in the note); a 0 ms wait fails every
 * lower bound; the first upper bound fails a tripled base (300 ms) and any
 * constant wait over 250 ms, so no schedule of one wait length can pass it
 * together with the third's 350 lower bound; the third wait's upper bound
 * fails a doubled base (800 ms) or a factor of 3 (900 ms).
 */
describe('the default policy waits before each retry', () => {
  it('a read waits about 100, 200 and 400 ms between its four sends', async () => {
    const sentAt: number[] = []
    const layer = Layer.succeed(
      GalaxyFetchTag,
      (async () => {
        sentAt.push(Date.now())
        throw Object.assign(new Error('Service Unavailable'), { statusCode: 503 })
      }) as unknown as typeof GalaxyFetchTag.Service,
    )

    await Effect.runPromise(getVersionEffect.pipe(Effect.provide(layer), Effect.result))

    expect(sentAt).toHaveLength(4)
    const waits = sentAt.slice(1).map((sent, index) => sent - sentAt[index]!)
    const [first, second, third] = waits
    expect(first).toBeGreaterThanOrEqual(50)
    expect(first).toBeLessThanOrEqual(250)
    expect(second).toBeGreaterThanOrEqual(150)
    expect(second).toBeLessThanOrEqual(400)
    expect(third).toBeGreaterThanOrEqual(350)
    expect(third).toBeLessThanOrEqual(550)
  })
})
