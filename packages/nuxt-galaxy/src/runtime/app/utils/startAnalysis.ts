import type { UnavailableTool } from '../../types/nuxt-galaxy'
import type { UnconnectedDatasetInput } from './unconnectedDatasetInputs'
import * as z from 'zod'
import { unconnectedInputsRefuseInvocation } from './unconnectedDatasetInputs'

/**
 * Both ways of arriving at an empty name, kept in one place: zod does not
 * cascade a schema-level `error` into `.min()`, so the two have to be written
 * separately and must not drift.
 */
const REQUIRED = 'Required'

/**
 * What an analysis may be named, as a schema a UI validates a name through
 * when it starts an analysis or renames one (#194). The two cannot drift
 * apart, because the start's schema is built from this one.
 *
 * `min(1)` is what makes a name required in fact: plain `z.string()` rejects
 * the untouched `undefined` but accepts the `''` a reader leaves behind by
 * clearing the name in the box. `trim()` comes first so that a name of only
 * spaces is that same `''` rather than a string with a length: the server
 * refuses it either way (#47), but here the reader is told by the field, not
 * after a round trip. What the schema outputs is the trimmed name, and that
 * is what is sent, so the length rule measures what will be stored
 * (`varchar(256)`, 256 allowed).
 */
export const analysisNameSchema = z
  .string({ error: REQUIRED })
  .trim()
  .min(1, REQUIRED)
  .max(256, 'Must be at most 256 characters')

/** What the schema needs to know of one input the workflow declares. */
export interface StartAnalysisInput {
  /** Whether the workflow runs without a dataset for it (#325). */
  readonly optional: boolean
}

/** What the schema needs to know of one Workflow parameter the workflow declares (#324). */
export interface StartAnalysisWorkflowParameter {
  /** Whether the workflow runs without a value for it. */
  readonly optional: boolean
  /** The value the workflow saved for it, which Galaxy runs on when none is sent. */
  readonly default: string | number | boolean | null
}

/** A value a Workflow parameter's field can hold: what its widget writes back. */
export type StartAnalysisWorkflowParameterValue = string | number | boolean | null | undefined

/** A field left with no value: never typed, cleared, or a number box emptied. */
function isEmptyValue(value: StartAnalysisWorkflowParameterValue): value is '' | null | undefined {
  return value === undefined || value === null || value === ''
}

/**
 * Whether a Workflow parameter holding this value would refuse the start
 * (#324): one that is not optional, left empty. The one verdict the start
 * schema refuses by and a UI marks a step by, so a field's error and a
 * graph's Cannot run cannot disagree.
 *
 * Stricter than the server, which refuses only one with no default, since
 * Galaxy runs the others on it: a form opens such a field on its default, so
 * a reader who empties it is told rather than left looking at an empty field
 * Galaxy would fill.
 */
export function workflowParameterMissing(
  parameter: StartAnalysisWorkflowParameter,
  value: StartAnalysisWorkflowParameterValue,
): boolean {
  return !parameter.optional && isEmptyValue(value)
}

/**
 * What a form starting an analysis may send, as a schema a UI validates its
 * state against (#163). It was the invoke form's own until #163 moved it here,
 * so that any UI refuses what `@gaas/ui` refuses and sends what it sends.
 *
 * Rebuilt per workflow, because what the workflow declares is what there is
 * to validate: `inputs` is the description's own `inputs`, keyed by step
 * index, the key the datamap uses. That is also what decides what the datamap
 * may contain: `z.object` keeps nothing it does not name, so a dataset stored
 * against a step the workflow has since dropped is not sent.
 *
 * An optional input may be left empty, chosen or cleared, and is then left
 * out of the datamap (#325): the server accepts a datamap without it, and an
 * entry of `null` is not a dataset it could upload.
 *
 * `workflowParameters` is the description's own `workflowParameters` (#324).
 * Each one's value is a field of the form, keyed by step, so a required one
 * left empty is refused on its own field as a dataset input is. One that is
 * not optional is required (`workflowParameterMissing`).
 * The output is what the request's `parameters` carries for them, each value
 * under its step as `{ input: <value> }`, to merge with the steps' tool
 * parameters. An empty one is left out, so Galaxy runs it on its default.
 *
 * `Dataset` is whatever the UI's picker writes back for an input, typically
 * the uploaded dataset's row; the server reads its `storage_object_id`.
 */
export function startAnalysisSchema<Dataset = unknown>(
  inputs: Readonly<Record<string, StartAnalysisInput>>,
  workflowParameters: Readonly<Record<string, StartAnalysisWorkflowParameter>> = {},
) {
  return z.object({
    analysisName: analysisNameSchema,
    inputs: z.object(
      Object.fromEntries(
        Object.entries(inputs).map(([stepId, input]) => {
          // There is nothing to check about a selection beyond its being
          // there: the picker writes back one of the rows it was given.
          const chosen = z.custom<Dataset>(
            selection => selection !== undefined && selection !== null,
            REQUIRED,
          )
          // `null` folds into absent, so a cleared picker and one never
          // opened send the same datamap.
          return [stepId, input.optional ? chosen.nullish().transform(selection => selection ?? undefined) : chosen]
        }),
      ),
    ).transform(datamap => Object.fromEntries(
      Object.entries(datamap).filter(([, selection]) => selection !== undefined),
    ) as Record<string, Dataset>),
    workflowParameters: z.object(
      Object.fromEntries(
        Object.entries(workflowParameters).map(([stepId, parameter]) => {
          const scalar = z.custom<StartAnalysisWorkflowParameterValue>(
            value => value === undefined || value === null || ['string', 'number', 'boolean'].includes(typeof value),
          )
          return [stepId, scalar.refine(value => !workflowParameterMissing(parameter, value), REQUIRED)]
        }),
      ),
    // `prefault`, not `default`: zod 4 hands a `default` back unparsed, so a
    // form that never held the record would get past a required one.
    ).prefault({}).transform(values => Object.fromEntries(
      Object.entries(values)
        .filter((entry): entry is [string, string | number | boolean] => !isEmptyValue(entry[1]))
        .map(([stepId, value]) => [stepId, { input: value }]),
    ) as Record<string, { input: string | number | boolean }>),
  })
}

/** What `startAnalysisRefused` reads, all of it from the workflow's description and the Galaxy release. */
export interface StartAnalysisGate {
  /** The tools Galaxy does not hold at the versions the revision pins. */
  readonly blockingTools: readonly UnavailableTool[]
  /** The dataset inputs nothing feeds, by step. */
  readonly unconnectedInputsByStep: Readonly<Record<string, readonly UnconnectedDatasetInput[]>>
  /** The release the Galaxy instance runs, as `version_major` names it; `undefined` until it is known. */
  readonly galaxyRelease: string | undefined
  /** Whether the workflow's description could not be read. */
  readonly descriptionFailed: boolean
}

/**
 * Whether starting this analysis is refused before anything is sent (#163).
 *
 * One answer for everything that refuses, so that a disabled Start button and
 * the refusal a submission meets when Enter submits past it cannot disagree.
 *
 * A step's unconnected inputs refuse by `unconnectedInputsRefuseInvocation`,
 * the verdict a UI also colours that step by, so the two cannot disagree
 * either. A release not known yet refuses nothing on its account.
 *
 * A description that *failed* refuses: the UI then knows neither the inputs
 * nor the tools, so what it would send is whatever the reader could see,
 * which is nothing. A description still *in flight* deliberately does not.
 * It would silently reject a reader who types a name and presses Enter
 * before the answer lands, and the worst it risks is the start Galaxy would
 * have refused anyway. Refusing without being able to say why is worse than
 * refusing late.
 */
export function startAnalysisRefused(gate: StartAnalysisGate): boolean {
  return gate.blockingTools.length > 0
    || Object.values(gate.unconnectedInputsByStep).some(inputs => unconnectedInputsRefuseInvocation(inputs, gate.galaxyRelease))
    || gate.descriptionFailed
}
