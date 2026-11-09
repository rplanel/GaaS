import type { GalaxyFetch } from '../src/galaxy'
import type { SeenRequest } from './fixtures'
import { Buffer } from 'node:buffer'
import { readdir, readFile } from 'node:fs/promises'
import { Effect } from 'effect'
import { describe, expect, it, vi } from 'vitest'
import { makeConfigLayer } from '../src/config'
import { getDatasetEffect } from '../src/datasets'
import { getVersionEffect } from '../src/galaxy'
import { createHistoryEffect, deleteHistoryEffect, downloadDatasetEffect, downloadDatasetStreamEffect, getHistoriesEffect, getHistoryEffect, uploadFileToHistoryFromBufferEffect, uploadFileToHistoryFromUrlEffect } from '../src/histories'
import * as blendtype from '../src/index'
import { getInvocationEffect, getInvocationJobsSummaryEffect } from '../src/invocations'
import { getJobEffect } from '../src/jobs'
import { getToolEffect } from '../src/tools'
import { exportWorkflowEffect, getWorkflowEffect, getWorkflowRevisionsEffect, getWorkflowsEffect, invokeWorkflowEffect } from '../src/workflows'
import { createRequestHoldingLayer, mockGalaxyDataset } from './fixtures'

/**
 * A TUS upload that succeeds at once, so the buffer upload reaches its
 * `api/tools/fetch` call. It shares the shape of the one in
 * `histories.test.ts`, without the controls a focused TUS test needs.
 */
vi.mock('tus-js-client', () => {
  interface UploadOptions {
    onSuccess?: (payload: unknown) => void
  }

  class Upload {
    url: string | null = 'https://galaxy.test/api/upload/resumable_upload/session-id'

    constructor(_source: unknown, private options: UploadOptions) {}

    start(): void {
      this.options.onSuccess?.({})
    }
  }

  return { Upload }
})

/**
 * Every Galaxy HTTP call goes through one wrapper (`galaxyCall`,
 * `src/galaxyCall.ts`), which passes Effect's `AbortSignal` to the request
 * (#246). An interrupted call — a timeout, a cancelled request, a shutdown —
 * then aborts its HTTP request instead of running on. Each request here must
 * be handed a *live* signal (one already aborted would fail every real call
 * at once), so a wrapper that hands out a dead signal does not pass for an
 * aborting one.
 *
 * The two downloads send their dataset-description request first; the
 * stand-in answers it, as `retries.test.ts` does, so their own `/display`
 * request is the one held. The buffer upload's TUS upload is mocked to
 * succeed at once, so its `api/tools/fetch` call is sent and held.
 */

type Operation = Effect.Effect<unknown, unknown, GalaxyFetch>

/** The requests an operation must answer before the one that gets held. */
const answersFor: Record<string, Record<string, unknown>> = {
  downloadDatasetEffect: { 'api/histories/history-id/contents/dataset-id': mockGalaxyDataset },
  downloadDatasetStreamEffect: { 'api/histories/history-id/contents/dataset-id': mockGalaxyDataset },
}

const operations: ReadonlyArray<readonly [string, Operation]> = [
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
  ['createHistoryEffect', createHistoryEffect('history name')],
  ['deleteHistoryEffect', deleteHistoryEffect('history-id')],
  ['uploadFileToHistoryFromUrlEffect', uploadFileToHistoryFromUrlEffect({ historyId: 'history-id', name: 'file.txt', srcUrl: 'https://example.org/file.txt' })],
  ['invokeWorkflowEffect', invokeWorkflowEffect('history-id', 'workflow-id', {}, {})],
]

/**
 * Runs the operation until `Effect.timeout` interrupts it, and answers the
 * requests its stand-in saw. A request only passes when it was handed a
 * live `AbortSignal`, and one the stand-in held open only passes when the
 * interruption aborted it.
 */
async function requestsSeenBy(name: string, operation: Operation): Promise<SeenRequest[]> {
  const standin = createRequestHoldingLayer(answersFor[name] ?? {})
  await Effect.runPromiseExit(
    operation.pipe(Effect.provide(standin), Effect.timeout('50 millis')),
  )
  return standin.requests
}

describe('an interrupted call aborts its request', () => {
  it.concurrent.each(operations)('%s', async (name, operation) => {
    for (const { url, signal, abortedWhenSent, held } of await requestsSeenBy(name, operation)) {
      expect(signal, `${name}: ${url} was handed an AbortSignal`).toBeInstanceOf(AbortSignal)
      expect(abortedWhenSent, `${name}: ${url} was sent a live signal, not an already aborted one`).toBe(false)
      if (held) {
        expect(signal?.aborted, `${name}: ${url} was aborted by the interruption`).toBe(true)
      }
    }
  })

  it('uploadFileToHistoryFromBufferEffect', async () => {
    const standin = createRequestHoldingLayer()
    const exit = await Effect.runPromiseExit(
      uploadFileToHistoryFromBufferEffect({ historyId: 'history-id', name: 'file.txt', buffer: Buffer.from('content') })
        .pipe(
          Effect.provide(standin),
          Effect.provide(makeConfigLayer({ apiKey: 'test-key', url: 'https://galaxy.test' })),
          Effect.timeout('50 millis'),
        ),
    )

    expect(exit._tag).toBe('Failure')
    expect(standin.requests.length).toBeGreaterThan(0)
    const [request] = standin.requests
    expect(request?.url).toBe('api/tools/fetch')
    expect(request?.signal).toBeInstanceOf(AbortSignal)
    expect(request?.abortedWhenSent).toBe(false)
    expect(request?.signal?.aborted).toBe(true)
  })
})

describe('one wrapper wraps every Galaxy call', () => {
  it('only galaxyCall.ts wraps a Promise in Effect.tryPromise', async () => {
    const src = new URL('../src/', import.meta.url)
    const files = (await readdir(src, { recursive: true })).filter(
      (file): file is string => typeof file === 'string' && file.endsWith('.ts'),
    )
    const offenders: string[] = []
    for (const file of files) {
      const content = await readFile(new URL(file, src), 'utf8')
      if (content.includes('Effect.tryPromise') && file !== 'galaxyCall.ts') {
        offenders.push(file)
      }
    }

    expect(offenders).toEqual([])
  })

  it('galaxyCall is not part of the package surface', () => {
    expect(Object.keys(blendtype)).not.toContain('galaxyCall')
    expect(Object.keys(blendtype)).not.toContain('galaxyStreamCall')
  })
})
