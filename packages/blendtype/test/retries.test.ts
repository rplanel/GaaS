import type { GalaxyFetch } from '../src/galaxy'
import { Effect, Layer } from 'effect'
import { describe, expect, it } from 'vitest'
import { getDatasetEffect } from '../src/datasets'
import { GalaxyFetch as GalaxyFetchTag, getVersionEffect } from '../src/galaxy'
import { createHistoryEffect, deleteHistoryEffect, getHistoriesEffect, getHistoryEffect, uploadFileToHistoryFromUrlEffect } from '../src/histories'
import { getInvocationEffect, getInvocationJobsSummaryEffect } from '../src/invocations'
import { getJobEffect } from '../src/jobs'
import { getToolEffect } from '../src/tools'
import { exportWorkflowEffect, getWorkflowEffect, getWorkflowRevisionsEffect, getWorkflowsEffect, invokeWorkflowEffect } from '../src/workflows'

/**
 * Which calls retry, pinned (packages/blendtype/AGENTS.md, "An operation's
 * shape"). A read ends in `withRetry`, so a 503 is asked again, three times
 * at most. A write runs once: a retried POST or DELETE can land twice in
 * Galaxy, starting a second invocation or creating a second history.
 *
 * Each operation is handed a fetch that always answers 503, and the test
 * counts how many times its first request was sent: once means no retry,
 * four times means the default policy's three retries. Only repeats of that
 * request count, because a failed URL upload then deletes its history, a
 * second request that is not a retry.
 *
 * Left out:
 * - `uploadFileToHistoryFromBufferEffect`: its upload goes through
 *   tus-js-client, which no `GalaxyFetch` stand-in reaches.
 * - `downloadDatasetStreamEffect`: it wraps a `getDatasetEffect` that already
 *   retries in a `withRetry` of its own, so a 503 sends that request 16 times
 *   (#221).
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
]

const writes: ReadonlyArray<readonly [string, Operation]> = [
  ['createHistoryEffect', createHistoryEffect('history name')],
  ['deleteHistoryEffect', deleteHistoryEffect('history-id')],
  ['uploadFileToHistoryFromUrlEffect', uploadFileToHistoryFromUrlEffect({ historyId: 'history-id', name: 'file.txt', srcUrl: 'https://example.org/file.txt' })],
  ['invokeWorkflowEffect', invokeWorkflowEffect('history-id', 'workflow-id', {}, {})],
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
  await Effect.runPromise(operation.pipe(Effect.provide(fetch.layer), Effect.either))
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
