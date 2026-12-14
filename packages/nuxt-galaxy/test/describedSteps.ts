/**
 * Steps in the shape the description endpoint answers with, for the suites
 * that read them (#89).
 *
 * Two ways in, and the choice between them is the point:
 *
 * - `describedRevision` and `describedSteps` take a **recorded** definition
 *   through the real normalisers, so a claim about a shape Galaxy emits — a
 *   fan-in, a subworkflow nested in a subworkflow — is measured against what
 *   the endpoint really serves rather than against what somebody thought of.
 * - `aStep` builds one by hand, for the claims that are about this
 *   application's own code and not about Galaxy.
 *
 * `describedStepsOf` and `describedInputsOf` are the ones `nuxt-galaxy`
 * publishes from its entry, reached here by path because this is their own
 * package. `@gaas/ui`'s graph suites read this file across the workspace
 * (#163): the recordings moved here with the characterisation suites, since
 * the package that depends on the other is the one that may reach into it.
 */

import type { GalaxyTool } from 'blendtype'
import type { GalaxyCache } from '../src/runtime/server/utils/galaxyCache'
import type { ResolvedTools } from '../src/runtime/server/utils/grizzle/workflowTools'
import type { DescribedStep, DescribedWorkflowInput, DescribedWorkflowParameter } from '../src/runtime/types/nuxt-galaxy'
import type { WorkflowFixture } from './characterisation/fixtures'
import { GalaxyApiError, GalaxyFetch, galaxyWorkflowExportSchema } from 'blendtype'
import { Effect, Layer } from 'effect'
import { describedInputsOf, describedStepsOf, describedWorkflowParametersOf } from '../src/runtime/server/utils/grizzle/storedDefinition'
import { pinnedToolsOfSteps, resolvePinnedToolsEffect } from '../src/runtime/server/utils/grizzle/workflowTools'
import { loadFixture } from './characterisation/fixtures'

/**
 * One recording's revision as the description endpoint answers it: the
 * stored definition's steps, normalised, and the inputs derived from those
 * steps.
 *
 * The pair rather than either half, because the pair is what the endpoint
 * builds — `workflowDescriptionEffect` calls `describedInputsOf` on the
 * steps `describedStepsOf` has just returned — and a caller handed only the
 * steps would derive the inputs itself, which is the second copy this module
 * exists to prevent.
 *
 * Takes the loaded fixture rather than its slug: a caller reaching for the
 * description usually holds one already, and `loadFixture` re-reads the
 * manifest, both payloads and every tool definition from disk on each call.
 */
export function describedRevision(fixture: WorkflowFixture): {
  steps: Record<string, DescribedStep>
  inputs: Record<string, DescribedWorkflowInput>
  workflowParameters: Record<string, DescribedWorkflowParameter>
} {
  const steps = describedStepsOf(galaxyWorkflowExportSchema.loose().parse(fixture.exported))
  return { steps, inputs: describedInputsOf(steps), workflowParameters: describedWorkflowParametersOf(steps) }
}

/**
 * The server's `noGalaxyCache`, restated: `galaxyCache.ts` reads Nitro's
 * `useStorage` from `#imports`, which the app-side suites that read this file
 * cannot resolve, and only its type crosses over. A cache that remembers
 * nothing sends every lookup to the replayed Galaxy, which is the point.
 */
const rememberingNothing: GalaxyCache = {
  tool: () => Effect.succeed(undefined),
  writeTool: () => Effect.void,
}

/**
 * One recording's revision as the description endpoint answers it **in
 * full**: the steps and inputs of `describedRevision`, and the split of the
 * tools it pins into `tools` and `unavailable` (#109).
 *
 * The split is the endpoint's own: `resolvePinnedToolsEffect`, over the pins
 * `pinnedToolsOfSteps` reads off the described steps, exactly as
 * `workflowDescriptionEffect` calls them. Only Galaxy is replaced, by one
 * that answers each tool lookup with what the recording says Galaxy
 * answered — a definition, at whichever version it served, or a 404 — so
 * which side a tool lands on is decided by the real code, from a real
 * answer, and never written out here.
 *
 * A recording made `--no-tools` asked Galaxy nothing about its tools, so it
 * has no answer to replay, and inventing one — every tool missing, or every
 * tool fine — would be a claim about a Galaxy nobody asked. Its `tools` and
 * `unavailable` are empty, which is "not recorded", and `toolsRecorded` in
 * its manifest is what says so. A recording made with tools that holds no
 * answer for a pin throws, rather than guess: that recording is incomplete.
 */
export async function describedAnswer(fixture: WorkflowFixture): Promise<ReturnType<typeof describedRevision> & ResolvedTools> {
  const { steps, inputs, workflowParameters } = describedRevision(fixture)
  if (!fixture.manifest.toolsRecorded) {
    return { steps, inputs, workflowParameters, tools: {}, unavailable: [] }
  }
  // Checked here rather than in the replay: a fetch that fails is folded by
  // the split into `unreachable`, so a missing answer would be served as an
  // outage nobody recorded (!277 R1).
  const pinned = pinnedToolsOfSteps(Object.values(steps))
  const unanswered = pinned
    .map(tool => `${tool.toolId}@${tool.toolVersion}`)
    .filter(key => fixture.answers[key] === undefined)
  if (unanswered.length > 0) {
    throw new Error(`${fixture.slug} recorded no answer for ${unanswered.join(', ')}; re-record it`)
  }
  const resolved = await resolvePinnedToolsEffect(
    pinned,
    rememberingNothing,
    `https://${fixture.manifest.instance}`,
  ).pipe(
    Effect.provide(Layer.succeed(GalaxyFetch, replayingGalaxy(fixture))),
    Effect.runPromise,
  )
  return { steps, inputs, workflowParameters, ...resolved }
}

/**
 * A Galaxy that answers a tool lookup with what the recording holds for it,
 * and fails a 404 the way blendtype's own fetch layer fails one.
 */
function replayingGalaxy(fixture: WorkflowFixture): GalaxyFetch['Service'] {
  return (async (url: string) => {
    const asked = /^api\/tools\/(.+)\?io_details=true&tool_version=(.+)$/.exec(url)
    if (!asked) {
      throw new Error(`${fixture.slug}: the replay answers tool lookups only, not ${url}`)
    }
    const key = `${asked[1]}@${decodeURIComponent(asked[2]!)}`
    const answer = fixture.answers[key]
    if (answer === undefined) {
      throw new Error(`${fixture.slug} recorded no answer for ${key}; re-record it`)
    }
    if ('status' in answer) {
      throw new GalaxyApiError({ message: `${key} answered ${answer.status}`, statusCode: answer.status })
    }
    return answer satisfies GalaxyTool
  }) as unknown as GalaxyFetch['Service']
}

/** One recording's stored definition, normalised exactly as the endpoint normalises it. */
export function describedSteps(slug: string): Record<string, DescribedStep> {
  return describedRevision(loadFixture(slug)).steps
}

/** A tool step, fed by nothing and running one tool, unless `over` says otherwise. */
export function aStep(id: number, over: Partial<DescribedStep> = {}): DescribedStep {
  return {
    id,
    type: 'tool',
    label: null,
    uuid: `uuid-${id}`,
    annotation: null,
    tool_id: 'toolshed.g2.bx.psu.edu/repos/iuc/foo/foo/1.2.3',
    tool_version: '1.2.3',
    tool_inputs: {},
    input_connections: {},
    input_defaults: {},
    outputs: [],
    subworkflow: null,
    ...over,
  }
}
