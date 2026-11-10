import { GalaxyFetch, WorkflowError } from 'blendtype'
import { Cause, Effect, Exit, Layer } from 'effect'
import { describe, expect, it, vi } from 'vitest'
import { versionStateEffect } from '../../../../src/runtime/server/utils/grizzle/versionState'

/**
 * #247. What `Effect.catchIf` does with a cause that holds a defect beside
 * the typed error, pinned at one representative site — the reading of a
 * version's state, whose first step hands `bt.getWorkflowEffect`'s failure
 * to its own `catchIf` (`versionState.ts`, `galaxyHasNoSuchThing`).
 *
 * Since the v4 bump (#249) the handler is skipped and both the typed error
 * and the defect become defects, so the cause kills the reading
 * (`migration/error-handling.md`; the research note, §3.2). On v3 the
 * handler ran and the defect was dropped: the reading went on and answered
 * 'missing in Galaxy'.
 *
 * This file mocks `blendtype` file-wide, so it cannot share
 * `versionState.test.ts`, whose every case reads the real client. The mock
 * stands where `getWorkflowEffect`'s own body sits: what it returns is the
 * effect the real `catchIf` in production code receives, so the mixed cause
 * is driven through the site itself, not a copy of its shape.
 *
 * Of the six `catchIf` sites, this one is enough: the behaviour lives in the
 * operator, not in any one predicate. The other five are the reading's
 * second step (`versionState.ts` again), the publish dialog's export
 * (`workflows.ts`), the tools check (`workflowTools.ts`) and the two
 * workflow proxy handlers.
 */

const mocks = vi.hoisted(() => ({
  getWorkflowEffect: vi.fn(),
}))

vi.mock('blendtype', async () => {
  // The real exports the reading needs at runtime: the tag, so the test can
  // satisfy the reading's requirement type with a layer of it, and the
  // tagged error, so the failure the mock fails with is production's own
  // shape, not a restatement that can drift.
  const actual = await vi.importActual<typeof import('blendtype')>('blendtype')
  return {
    GalaxyFetch: actual.GalaxyFetch,
    WorkflowError: actual.WorkflowError,
    getWorkflowEffect: mocks.getWorkflowEffect,
  }
})

/** The version whose state is read, as `versionStateEffect` takes it. */
const version = { galaxyId: 'galaxy-wf-1', revision: 3, revisionUuid: 'fa95ecd4-ed11-49e2-b3d6-8f178b807256' }

/** A Galaxy client that was never meant to be asked; asking it fails loudly. */
const galaxyNeverAsked = Layer.succeed(
  GalaxyFetch,
  (async () => {
    throw new Error('Galaxy must not be asked: the mocked read already holds the cause')
  }) as unknown as GalaxyFetch['Service'],
)

describe('versionStateEffect catches a defect sitting beside the typed error', () => {
  it('skips the catchIf handler and dies with both, the typed error made a defect', async () => {
    mocks.getWorkflowEffect.mockReturnValue(
      // a cause holding both: the typed failure the handler is for, and a
      // defect beside it, as a dying compensation leaves behind
      Effect.fail(new WorkflowError({ message: 'Galaxy answered 404', statusCode: 404 })).pipe(
        Effect.onError(() => Effect.die(new TypeError('a defect beside the typed error'))),
      ),
    )

    const exit = await Effect.runPromiseExit(versionStateEffect(version).pipe(
      Effect.provide(galaxyNeverAsked),
    ))

    // v4's outcome: the handler did not run (it would have answered
    // 'missing in Galaxy'), and the cause holds no typed failure left to
    // fold, only the two defects: the WorkflowError and the TypeError.
    expect(Exit.isFailure(exit)).toBe(true)
    const cause = Exit.isFailure(exit) ? exit.cause : Cause.empty
    expect(Cause.hasFails(cause)).toBe(false)
    expect(cause.reasons.filter(Cause.isDieReason).map(reason => reason.defect)).toEqual([
      expect.any(WorkflowError),
      expect.any(TypeError),
    ])
  })
})
