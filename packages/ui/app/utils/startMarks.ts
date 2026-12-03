/**
 * What the Start form's graph marks on each step (#91).
 *
 * The canvas takes no mode (Q2'): following an analysis and starting one
 * differ only in which marks are supplied. `stepMarks` supplies a running
 * analysis's; this supplies the Start form's, and Q10 says what those are:
 * **only what would refuse the submission**. A decorative warning on a graph
 * is noise a reader has to learn to ignore, so a step that would merely run
 * with something missing, or whose tool Galaxy could not be reached for, is
 * left unmarked here and named in the form instead.
 *
 * Every verdict is read, never re-derived: which unavailable tools block is
 * `blockingTools`'s call and which unconnected inputs refuse is
 * `unconnectedInputsRefuseInvocation`'s, the same two the Start form's Run
 * button is disabled by, so a node and the button cannot disagree.
 */

import type { UnavailableTool } from 'nuxt-galaxy'
import type { StepMark } from './stepMarks'
import { unconnectedInputsRefuseInvocation } from '#imports'

/** What `startMarks` reads: the workflow's description, the Galaxy release and the datasets chosen so far. */
export interface StartMarksGate {
  /** The tools Galaxy does not hold at the versions the revision pins. */
  readonly blockingTools: readonly UnavailableTool[]
  /** Every step whose tool came back unavailable, for whatever reason. */
  readonly unavailableByStep: Readonly<Record<string, UnavailableTool>>
  /** The dataset parameters nothing feeds, by step. */
  readonly unconnectedInputsByStep: Readonly<Record<string, Parameters<typeof unconnectedInputsRefuseInvocation>[0]>>
  /** The release the Galaxy instance runs; `undefined` until it is known. */
  readonly galaxyRelease: string | undefined
  /** The workflow's input steps, by id. Every one of them needs a dataset. */
  readonly inputs: readonly string[]
  /** The dataset chosen for each input so far; an absent or empty key is none. */
  readonly chosenInputs: Readonly<Record<string, unknown>>
}

/** The one mark this module hands out. */
const CANNOT_RUN: StepMark = Object.freeze({ state: 'cannotRun', isRunning: false, counts: [], total: 0 })

function pinnedToolKey(tool: Pick<UnavailableTool, 'toolId' | 'toolVersion'>): string {
  return `${tool.toolId}@${tool.toolVersion}`
}

/**
 * The steps that would refuse the submission, each marked Cannot run. A step
 * absent from the answer is drawn unmarked.
 */
export function startMarks(gate: StartMarksGate): Record<string, StepMark> {
  const marks: Record<string, StepMark> = {}
  const blocking = new Set(gate.blockingTools.map(pinnedToolKey))
  for (const [stepId, tool] of Object.entries(gate.unavailableByStep)) {
    if (blocking.has(pinnedToolKey(tool))) {
      marks[stepId] = CANNOT_RUN
    }
  }
  for (const [stepId, inputs] of Object.entries(gate.unconnectedInputsByStep)) {
    if (unconnectedInputsRefuseInvocation(inputs, gate.galaxyRelease)) {
      marks[stepId] = CANNOT_RUN
    }
  }
  // Refused by the form's own schema rather than by Galaxy, but refused all
  // the same: Run does nothing until every input has a dataset.
  for (const stepId of gate.inputs) {
    if (gate.chosenInputs[stepId] == null) {
      marks[stepId] = CANNOT_RUN
    }
  }
  return marks
}
