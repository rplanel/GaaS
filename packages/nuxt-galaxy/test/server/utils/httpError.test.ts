import type { H3Event } from 'h3'
import { Cause, Data } from 'effect'
import { useLogger } from 'evlog'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { toHttpError } from '../../../src/runtime/server/utils/httpError'
import { createMockRequestLogger } from '../setup'

// The tags the helper answers on every handler's behalf, restated with the
// shape production gives them.
class GetSupabaseUserError extends Data.TaggedError('GetSupabaseUserError')<{ readonly message: string }> {}
class ForbiddenError extends Data.TaggedError('ForbiddenError')<{ readonly message: string }> {}
class GalaxyServiceUnavailable extends Data.TaggedError('GalaxyServiceUnavailable')<{ readonly message: string }> {}
class NotFoundError extends Data.TaggedError('NotFoundError')<{ readonly message: string }> {}
class SomethingElseError extends Data.TaggedError('SomethingElseError')<{ readonly message: string }> {}
class CarryingError extends Data.TaggedError('CarryingError')<{ readonly message: string, readonly cause: unknown }> {}

const event = { path: '/api/db/things', method: 'GET' } as H3Event

/** What the caller actually threw, for the branches that do not throw an h3 error. */
function thrownBy(run: () => never): unknown {
  try {
    run()
  }
  catch (error) {
    return error
  }
  throw new Error('expected toHttpError to throw')
}

describe('toHttpError', () => {
  let requestLog: ReturnType<typeof createMockRequestLogger>

  beforeEach(() => {
    vi.clearAllMocks()
    requestLog = createMockRequestLogger()
    vi.mocked(useLogger).mockReturnValue(requestLog)
  })

  it('answers a caller with no session 401, saying only that', () => {
    // the reason authentication failed is not something to hand back to
    // someone who has not authenticated, so the message is fixed here rather
    // than taken from the error
    expect(() => toHttpError(
      event,
      Cause.fail(new GetSupabaseUserError({ message: 'Failed to get auth user: token expired at 12:04' })),
      'list things',
    )).toThrowError(expect.objectContaining({
      statusCode: 401,
      statusMessage: 'Unauthorized',
    }))
  })

  it('answers a refusal 403 and passes the reason on', () => {
    // unlike a 401, a denial reason is actionable: `requireRole` writes one
    // worth reading
    expect(() => toHttpError(
      event,
      Cause.fail(new ForbiddenError({ message: 'Forbidden: admin role required' })),
      'list things',
    )).toThrowError(expect.objectContaining({
      statusCode: 403,
      statusMessage: 'Forbidden: admin role required',
    }))
  })

  it('answers 503 when Galaxy is unavailable, without the handler asking', () => {
    // every handler that pipes `toGalaxyServiceUnavailable` can raise this;
    // two of them used to forget it and answered 500
    expect(() => toHttpError(
      event,
      Cause.fail(new GalaxyServiceUnavailable({ message: 'Galaxy service is unavailable' })),
      'list things',
    )).toThrowError(expect.objectContaining({
      statusCode: 503,
      statusMessage: 'Galaxy service is unavailable',
    }))
  })

  it('answers a tag the handler maps with that status and the error message', () => {
    expect(() => toHttpError(
      event,
      Cause.fail(new NotFoundError({ message: 'Analysis not found' })),
      'sync analysis',
      { statuses: { NotFoundError: 404 } },
    )).toThrowError(expect.objectContaining({
      statusCode: 404,
      statusMessage: 'Analysis not found',
    }))
  })

  it('answers 500 for a tag nobody mapped, and logs the cause under the handler name', () => {
    expect(() => toHttpError(
      event,
      Cause.fail(new SomethingElseError({ message: 'the database fell over' })),
      'sync analysis',
    )).toThrowError(expect.objectContaining({
      statusCode: 500,
      statusMessage: 'Internal Server Error',
    }))

    expect(requestLog.error).toHaveBeenCalledWith(
      'sync analysis handler failed',
      expect.objectContaining({ cause: expect.stringContaining('the database fell over') }),
    )
  })

  it('logs the error a failure carries as its cause, in a [cause] block', () => {
    // Effect v4's `Cause.pretty` renders an error's own `cause` below its
    // stack (#249): the caught Galaxy error's text now reaches the 500 log
    // beside the named failure that wraps it.
    const galaxyError = Object.assign(new Error('[GET] "/api/histories/hid": 502 Bad Gateway'), { statusCode: 502 })
    expect(() => toHttpError(
      event,
      Cause.fail(new CarryingError({ message: 'Error getting history hid', cause: galaxyError })),
      'galaxy histories',
    )).toThrow()

    const [, context] = vi.mocked(requestLog.error).mock.calls[0] as [string, { cause: string }]
    expect(context.cause).toContain('CarryingError: Error getting history hid')
    expect(context.cause).toMatch(/\[cause\]: Error: \[GET\] "\/api\/histories\/hid": 502 Bad Gateway/)
  })

  it('keeps the extra context a handler attaches to its 500 log', () => {
    // `sync.post` records which analysis it was; folding the tail must not
    // throw that away
    expect(() => toHttpError(
      event,
      Cause.fail(new SomethingElseError({ message: 'boom' })),
      'sync analysis',
      { context: { analysisId: 1 } },
    )).toThrow()

    expect(requestLog.error).toHaveBeenCalledWith(
      'sync analysis handler failed',
      expect.objectContaining({ analysisId: 1, cause: expect.stringContaining('boom') }),
    )
  })

  it('says nothing to the caller about a cause it only logged', () => {
    expect(() => toHttpError(
      event,
      Cause.fail(new SomethingElseError({ message: 'connection string user=admin password=hunter2' })),
      'sync analysis',
    )).toThrowError(expect.objectContaining({ statusMessage: 'Internal Server Error' }))
  })

  it('answers a tag the handler maps alongside one it may not', () => {
    // The type argument is spelled out because control flow would otherwise
    // narrow `error` to `NotFoundError` and `E` would never be the union.
    const error: ForbiddenError | NotFoundError = new NotFoundError({ message: 'gone' })

    expect(() => toHttpError<ForbiddenError | NotFoundError>(event, Cause.fail(error), 'sync analysis', {
      statuses: { NotFoundError: 404 },
    })).toThrowError(expect.objectContaining({ statusCode: 404 }))
  })

  it('refuses a shared tag alongside one the handler may map', () => {
    // 401/403/503 are the same answer everywhere by design, so `SharedTag` is
    // excluded from the map's key type and no handler can name one. This is a
    // compile-time assertion: drop the `Exclude` in `toHttpError` and the map
    // below starts compiling, so `pnpm typecheck` fails on the now-unused
    // directive (TS2578).
    const error: ForbiddenError | NotFoundError = new NotFoundError({ message: 'gone' })

    expect(() => toHttpError<ForbiddenError | NotFoundError>(event, Cause.fail(error), 'list things', {
      // @ts-expect-error `ForbiddenError` is a shared tag, so it is not a key
      // a handler may remap; only `NotFoundError` is.
      statuses: { NotFoundError: 404, ForbiddenError: 418 },
    })).toThrowError(expect.objectContaining({ statusCode: 404 }))
  })

  it('refuses a tag the handler cannot raise', () => {
    // The other half of the key check: a map naming a tag absent from the
    // handler's own union is a typo, and `vue-tsc` is what catches it. Same
    // compile-time assertion as above — widen the key type and TS2578 fires.
    const error: ForbiddenError | NotFoundError = new NotFoundError({ message: 'gone' })

    expect(() => toHttpError<ForbiddenError | NotFoundError>(event, Cause.fail(error), 'list things', {
      // @ts-expect-error `SomethingElseError` is not in this handler's union.
      statuses: { SomethingElseError: 418 },
    })).toThrowError(expect.objectContaining({ statusCode: 500 }))
  })

  it('still puts a shared rule first for a caller that casts past the type', () => {
    // What this pins is the runtime order, which the type above makes
    // unreachable through an honest call and so is only drivable by casting.
    expect(() => toHttpError(
      event,
      Cause.fail(new ForbiddenError({ message: 'nope' })),
      'list things',
      { statuses: { ForbiddenError: 418 } as never },
    )).toThrowError(expect.objectContaining({ statusCode: 403 }))
  })

  it('falls back to the standard reason phrase for a failure with no message', () => {
    // Effect's own framework types reach these unions — `Empty` from `Cause`,
    // by way of the config layer — and carry no message. The body must not
    // become the string "undefined".
    const noMessage = { _tag: 'GalaxyServiceUnavailable' } as const

    expect(() => toHttpError(event, Cause.fail(noMessage), 'list things'))
      .toThrowError(expect.objectContaining({
        statusCode: 503,
        statusMessage: undefined,
      }))
  })

  it('logs nothing when it answers a status the caller can act on', () => {
    expect(() => toHttpError(
      event,
      Cause.fail(new NotFoundError({ message: 'Analysis not found' })),
      'sync analysis',
      { statuses: { NotFoundError: 404 } },
    )).toThrow()

    expect(requestLog.error).not.toHaveBeenCalled()
  })

  it('answers 500 and logs the pretty cause for a defect', () => {
    // The reason this takes a `Cause` at all (#40). A plain `throw` inside
    // `Effect.gen` is a defect, not a failure: it never reached the old
    // `Either`-shaped fold, so the bug most worth seeing was the one that
    // wrote nothing.
    expect(() => toHttpError(
      event,
      Cause.die(new TypeError('boom: a real bug')),
      'galaxy histories',
    )).toThrowError(expect.objectContaining({
      statusCode: 500,
      statusMessage: 'Internal Server Error',
    }))

    expect(requestLog.error).toHaveBeenCalledWith(
      'galaxy histories handler failed',
      expect.objectContaining({ cause: expect.stringContaining('boom: a real bug') }),
    )
  })

  it('keeps the stack of a defect in the logged cause', () => {
    // `Cause.pretty` is the whole reason the cause goes to the log rather than
    // the message: a defect's stack is what says which line threw.
    expect(() => toHttpError(event, Cause.die(new TypeError('boom')), 'galaxy histories')).toThrow()

    const [, logged] = vi.mocked(requestLog.error).mock.calls[0] as [string, { cause: string }]
    expect(logged.cause).toMatch(/TypeError: boom/)
    expect(logged.cause).toMatch(/\n\s+at /)
  })

  it('logs the defect rather than answering the failure it travelled with', () => {
    // A compensating finalizer that dies leaves a composite: a named failure
    // and a defect together. Answering the failure's mapped status would drop
    // the defect on the floor, which is the loss this helper exists to stop,
    // so the bug wins and the whole cause is logged.
    const cause = Cause.combine(
      Cause.fail(new NotFoundError({ message: 'Analysis not found' })),
      Cause.die(new TypeError('discard failed')),
    )

    expect(() => toHttpError(event, cause, 'sync analysis', { statuses: { NotFoundError: 404 } }))
      .toThrowError(expect.objectContaining({ statusCode: 500 }))

    expect(requestLog.error).toHaveBeenCalledWith(
      'sync analysis handler failed',
      expect.objectContaining({ cause: expect.stringContaining('discard failed') }),
    )
  })

  it('rethrows an interruption and logs nothing', () => {
    // An aborted request has nobody left to answer, and giving up is not a
    // fault: there is no status worth inventing and nothing worth recording.
    const thrown = thrownBy(() => toHttpError(event, Cause.interrupt(), 'galaxy histories'))

    // v4 squashes a cause holding interruptions alone to this plain Error;
    // v3 threw an `InterruptedException`, which v4 no longer has.
    expect(thrown).toBeInstanceOf(Error)
    expect(thrown).toHaveProperty('message', 'All fibers interrupted without error')
    expect(thrown).not.toHaveProperty('statusCode')
    expect(requestLog.error).not.toHaveBeenCalled()
  })

  it('logs a 500 for a defect beside an interruption, rather than rethrowing it', () => {
    // Review R4: an `Effect.all` arm that dies while a sibling is
    // interrupted leaves both in the cause. Only interruptions alone are
    // rethrown unanswered; a defect still reaches the log (#40).
    const cause = Cause.combine(
      Cause.die(new TypeError('an arm died')),
      Cause.interrupt(),
    )

    expect(() => toHttpError(event, cause, 'galaxy histories'))
      .toThrowError(expect.objectContaining({ statusCode: 500 }))
    expect(requestLog.error).toHaveBeenCalledWith(
      'galaxy histories handler failed',
      expect.objectContaining({ cause: expect.stringContaining('an arm died') }),
    )
  })

  it('answers the failure an interrupted fiber carries, rather than the interruption', () => {
    // Interruption after a real failure is still a real failure: something
    // named it before the fiber went away, and the caller may still be there.
    const cause = Cause.combine(
      Cause.fail(new NotFoundError({ message: 'Analysis not found' })),
      Cause.interrupt(),
    )

    expect(() => toHttpError(event, cause, 'sync analysis', { statuses: { NotFoundError: 404 } }))
      .toThrowError(expect.objectContaining({ statusCode: 404 }))
  })
})
