import type { H3Event } from 'h3'
import * as bt from 'blendtype'
import { Data, Effect, Layer } from 'effect'
import { useLogger } from 'evlog'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { answerGalaxyProxy } from '../../../src/runtime/server/utils/galaxyProxy'
import { createMockRequestLogger } from '../setup'

// The Galaxy layer is not what these tests reach: `toGalaxyServiceUnavailable`
// and the fold are, and every program here succeeds or fails without ever
// reading Galaxy, so an empty layer serves.
vi.mock('../../../src/runtime/server/utils/galaxy', () => ({
  useGalaxyLayer: vi.fn(() => Layer.empty),
}))

class NoSuchThingError extends Data.TaggedError('NoSuchThingError')<{ readonly message: string }> {}

const event = { path: '/api/galaxy/things', method: 'GET' } as H3Event

// These drive the helper directly because no endpoint test can: every one of
// them mocks `toGalaxyServiceUnavailable` as the identity and `useGalaxyLayer`
// with an empty layer, so a mutation that removed the call from the envelope
// survived all 44 of them (MR !227, R2).
describe('answerGalaxyProxy', () => {
  let requestLog: ReturnType<typeof createMockRequestLogger>

  beforeEach(() => {
    vi.clearAllMocks()
    requestLog = createMockRequestLogger()
    vi.mocked(useLogger).mockReturnValue(requestLog)
  })

  it('answers the program\'s value', async () => {
    await expect(answerGalaxyProxy(event, 'test proxy', Effect.succeed({ answer: 42 })))
      .resolves
      .toEqual({ answer: 42 })
  })

  it('translates a Galaxy 503 itself, the one promise the endpoints cannot test', async () => {
    // the error shape Galaxy sends when it is unwell, which
    // `toGalaxyServiceUnavailable` exists to fold into `GalaxyServiceUnavailable`
    const outage = new bt.GalaxyApiError({ message: 'Service Unavailable', statusCode: 503 })
    await expect(answerGalaxyProxy(event, 'test proxy', Effect.fail(outage)))
      .rejects
      .toMatchObject({ statusCode: 503 })
  })

  it('answers a caller-mapped tag with its status and the error\'s words', async () => {
    const refusal = new NoSuchThingError({ message: 'no such thing' })
    await expect(answerGalaxyProxy(event, 'test proxy', Effect.fail(refusal), {
      statuses: { NoSuchThingError: 404 },
    })).rejects.toMatchObject({ statusCode: 404, statusMessage: 'no such thing' })
  })

  it('answers a logged 500 for a failure nothing maps', async () => {
    const fault = new NoSuchThingError({ message: 'no such thing' })
    await expect(answerGalaxyProxy(event, 'test proxy', Effect.fail(fault)))
      .rejects
      .toMatchObject({ statusCode: 500 })
    expect(requestLog.error).toHaveBeenCalled()
  })
})
