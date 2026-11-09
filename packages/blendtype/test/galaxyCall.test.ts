import type { GalaxyFetch } from '../src/galaxy'
import { readdir, readFile } from 'node:fs/promises'
import { Effect } from 'effect'
import { describe, expect, it } from 'vitest'
import { getDatasetEffect } from '../src/datasets'
import { getVersionEffect } from '../src/galaxy'
import { createHistoryEffect, deleteHistoryEffect, downloadDatasetEffect, downloadDatasetStreamEffect, getHistoriesEffect, getHistoryEffect, uploadFileToHistoryFromUrlEffect } from '../src/histories'
import * as blendtype from '../src/index'
import { getInvocationEffect, getInvocationJobsSummaryEffect } from '../src/invocations'
import { getJobEffect } from '../src/jobs'
import { getToolEffect } from '../src/tools'
import { exportWorkflowEffect, getWorkflowEffect, getWorkflowRevisionsEffect, getWorkflowsEffect, invokeWorkflowEffect } from '../src/workflows'
import { createRequestHoldingLayer } from './fixtures'

/**
 * Every Galaxy HTTP call goes through one wrapper (`galaxyCall`,
 * `src/galaxyCall.ts`), which passes Effect's `AbortSignal` to the request
 * (#246). An interrupted call — a timeout, a cancelled request, a shutdown —
 * then aborts its HTTP request instead of running on.
 *
 * Left out:
 * - `uploadFileToHistoryFromBufferEffect`: its TUS upload goes through
 *   tus-js-client before its `api/tools/fetch` call, and no `GalaxyFetch`
 *   stand-in reaches the TUS part, so its call is never sent here.
 */

type Operation = Effect.Effect<unknown, unknown, GalaxyFetch>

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
  ['downloadDatasetStreamEffect', downloadDatasetStreamEffect('history-id', 'dataset-id')],
  ['createHistoryEffect', createHistoryEffect('history name')],
  ['deleteHistoryEffect', deleteHistoryEffect('history-id')],
  ['uploadFileToHistoryFromUrlEffect', uploadFileToHistoryFromUrlEffect({ historyId: 'history-id', name: 'file.txt', srcUrl: 'https://example.org/file.txt' })],
  ['invokeWorkflowEffect', invokeWorkflowEffect('history-id', 'workflow-id', {}, {})],
]

/**
 * A fetch that records the `AbortSignal` each request was handed, and never
 * answers: it holds the request open until its signal aborts, as a request
 * in flight does.
 */
async function signalsHandedTo(operation: Operation): Promise<Array<AbortSignal | undefined>> {
  const standin = createRequestHoldingLayer()
  await Effect.runPromiseExit(
    operation.pipe(Effect.provide(standin), Effect.timeout('50 millis')),
  )
  return standin.signals
}

describe('an interrupted call aborts its request', () => {
  it.concurrent.each(operations)('%s', async (_name, operation) => {
    const signals = await signalsHandedTo(operation)

    expect(signals.length).toBeGreaterThan(0)
    for (const signal of signals) {
      expect(signal, 'the request was handed an AbortSignal').toBeInstanceOf(AbortSignal)
      expect(signal?.aborted, 'the request was aborted by the interruption').toBe(true)
    }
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
  })
})
