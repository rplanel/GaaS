import type { CapturedLogEntry } from './fixtures'
import { Effect, Layer } from 'effect'
import { describe, expect, it, vi } from 'vitest'
import { downloadDatasetStream, downloadDatasetStreamEffect } from '../src/histories'
import { createHttpErrorLayer, createLogEntryCaptureLayer, createSuccessLayer } from './fixtures'

// blendtype logs through Effect's own logger (#245): a host decides where the
// lines go by replacing that logger, as nuxt-galaxy's evlog bridge does, and
// nothing else. These pin that a replaced logger sees every line, with its
// level and its annotations.
describe('blendtype logging through Effect\'s logger', () => {
  it('reaches a logger the host puts in place of the default one', async () => {
    const entries: CapturedLogEntry[] = []

    await downloadDatasetStreamEffect('hid', 'did').pipe(
      Effect.provide(createSuccessLayer({ file_size: 0, id: 'did', state: 'ok' })),
      Effect.provide(createLogEntryCaptureLayer(entries)),
      Effect.scoped,
      Effect.runPromise,
    )

    expect(entries[0]).toEqual({
      level: 'INFO',
      message: '[downloadDatasetStreamEffect] start',
      annotations: { historyId: 'hid', datasetId: 'did', function: 'downloadDatasetStreamEffect' },
    })
  })

  it('logs a failure at error level, where an error query finds it', async () => {
    const entries: CapturedLogEntry[] = []

    const exit = await downloadDatasetStreamEffect('hid', 'did').pipe(
      Effect.provide(createHttpErrorLayer(404, 'Not Found')),
      Effect.provide(createLogEntryCaptureLayer(entries)),
      Effect.scoped,
      Effect.runPromiseExit,
    )

    expect(exit._tag).toBe('Failure')
    // Effect adds a debug line of its own when the fiber fails; this asks only
    // for the error-level ones.
    expect(entries.filter(e => e.level === 'ERROR')).toEqual([{
      level: 'ERROR',
      message: '[downloadDatasetStreamEffect] error getting dataset',
      // The message only: no Cause, so no stack trace reaches the sync path.
      annotations: {
        historyId: 'hid',
        datasetId: 'did',
        function: 'downloadDatasetStreamEffect',
        error: expect.stringContaining('404'),
      },
    }])
  })
})

// The Promise wrappers take the Layer the caller already builds, and `Layer`
// is covariant in what it provides — so merging a logger into it is the
// injection point, without widening a single wrapper signature.
describe('the Promise API', () => {
  it('routes through a logger merged into the layer the caller already passes', async () => {
    const entries: CapturedLogEntry[] = []
    const layer = Layer.merge(
      createSuccessLayer({ file_size: 0, id: 'did', state: 'ok' }),
      createLogEntryCaptureLayer(entries),
    )

    const result = await downloadDatasetStream('hid', 'did', layer)

    expect(result).toBeNull()
    expect(entries.map(e => e.message)).toEqual([
      '[downloadDatasetStreamEffect] start',
      '[downloadDatasetStreamEffect] dataset file_size and state',
      '[downloadDatasetStreamEffect] returning null because file_size === 0',
    ])
  })

  it('logs through Effect default logger when the caller passes only a fetch layer', async () => {
    // The wrapper calls `Effect.runPromise` itself, so there is no seam to
    // inject a capture layer through: the console is what a standalone
    // consumer actually sees, so it is what this asserts on.
    const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => {})

    try {
      const result = await downloadDatasetStream(
        'hid',
        'did',
        createSuccessLayer({ file_size: 0, id: 'did', state: 'ok' }),
      )

      expect(result).toBeNull()
      const written = consoleLog.mock.calls.map(call => call.join(' ')).join('\n')
      expect(written).toContain('[downloadDatasetStreamEffect] start')
    }
    finally {
      consoleLog.mockRestore()
    }
  })
})
