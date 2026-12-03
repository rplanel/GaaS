/**
 * The recorded Galaxy payloads the characterisation suite reads (#86).
 *
 * Each fixture directory is one revision of one real workflow, recorded by
 * `scripts/record-workflow-fixtures.mts` and committed. Nothing here talks to
 * Galaxy: the whole point of recording was that the suite runs without it.
 * See `../fixtures/galaxy-workflow/README.md` for how to record another.
 */

import type { GalaxyTool, GalaxyToolParameters, GalaxyWorkflow, WorkflowParameterValue } from 'blendtype'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/** The directory every recorded payload sits in, so a test can read what sits beside them. */
export const FIXTURE_ROOT = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  'fixtures',
  'galaxy-workflow',
)

/** What the recorder wrote beside the payloads, so the suite can read the recording itself. */
export interface Manifest {
  recordedAt: string
  instance: string
  galaxyVersion: string
  workflowId: string
  workflowName: string
  revision: number
  command: string
  datasetOptionsRedacted: boolean
  toolsRecorded: boolean
  missingShapes: string[]
  tools: Record<string, RecordedToolAnswer>
}

/**
 * What Galaxy answered for one tool the revision pins, keyed
 * `<toolId>@<version>` in the manifest: a definition (`file`), at the version
 * it says, or a 404 (#109). The recorder's own type, read back.
 */
export type RecordedToolAnswer
  = | { file: string, askedVersion: string, servedVersion: string }
    | { askedVersion: string, status: 404 }

export interface WorkflowFixture {
  /** The directory name, which is also how the suite names the case. */
  slug: string
  manifest: Manifest
  /**
   * `GET /api/workflows/{id}` — what the description endpoint read and
   * served verbatim until #88. Kept because it is the payload the stored
   * definition is measured against, not because anything serves it now.
   */
  live: GalaxyWorkflow
  /**
   * `GET /api/workflows/{id}/download?style=export` — what publishing
   * stores, and so what the description endpoint describes a revision from
   * since #88.
   */
  exported: Record<string, unknown>
  /**
   * `GET /api/tools/{id}?io_details=true&tool_version=…`, by `toolId@version`:
   * every definition Galaxy served **at the version asked for**. A tool it
   * served at another version, or refused, is not here; `answers` holds it.
   */
  tools: Record<string, GalaxyTool>
  /**
   * Every answer the recording holds, by `toolId@version`, whatever Galaxy
   * said: the definition it served — at whichever version — or the status it
   * refused with. What `describedAnswer` replays.
   */
  answers: Record<string, GalaxyTool | { status: 404 }>
}

function readJson<T>(...segments: string[]): T {
  return JSON.parse(readFileSync(path.join(FIXTURE_ROOT, ...segments), 'utf-8')) as T
}

export function loadFixture(slug: string): WorkflowFixture {
  const manifest = readJson<Manifest>(slug, 'manifest.json')
  const tools: Record<string, GalaxyTool> = {}
  const answers: WorkflowFixture['answers'] = {}
  for (const [key, answer] of Object.entries(manifest.tools)) {
    if ('status' in answer) {
      answers[key] = { status: answer.status }
      continue
    }
    const definition = readJson<GalaxyTool>(slug, ...answer.file.split('/'))
    answers[key] = definition
    if (answer.servedVersion === answer.askedVersion) {
      tools[key] = definition
    }
  }
  return {
    slug,
    manifest,
    live: readJson<GalaxyWorkflow>(slug, 'workflow.live.json'),
    exported: readJson<Record<string, unknown>>(slug, 'workflow.export.json'),
    tools,
    answers,
  }
}

/**
 * The recordings, and what each is here to pin.
 *
 * No single real workflow carries all five shapes #86 names at a size worth
 * committing: a survey of 160 published workflows on usegalaxy.eu found only
 * four that do, the smallest of them 57 steps. The ticket allows "one
 * workflow or a small set", so this is the set.
 */
export const FIXTURES = {
  /**
   * Pasteur's own instance, at the version production runs today. This is the
   * baseline the ticket literally asks for — what the invoke form reads *now*
   * — and the only one of the three recorded from a Galaxy this project
   * controls.
   */
  ccqtlToday: 'ccqtl-today',
  /**
   * A conditional, a repeat and a `RuntimeValue` in five steps, from
   * usegalaxy.eu at 26.1 — the version this refactor targets, and the only
   * place these shapes were available: no workflow in Pasteur's account has a
   * conditional or a repeat at all. The Galaxy workflow is "Integron finder
   * (MIT)" (`276b7b574733c79b`), rebuilt for GaaS under MIT (ADR 0007): the
   * recording this replaced was made from a workflow whose author set no
   * licence, so it was not GaaS's to redistribute.
   */
  conditionalRepeatRuntime: 'conditional-repeat-runtime',
  /**
   * An input fed by two upstream outputs, recorded without tool definitions
   * because a fan-in lives entirely in the connections. Its fan-in is keyed
   * `batchmode|input_fastas`, so it pins the `|`-nested input name as well as
   * the array-valued connection.
   */
  fanIn: 'fan-in',
  /**
   * A subworkflow step, and a subworkflow inside that subworkflow — the shape
   * the export schema refused outright until #89, which meant a workflow
   * holding one could not be published at all.
   *
   * Two levels deep on purpose: the graph draws a subworkflow as one node and
   * drills into its nested definition when the node is opened (Q19), and a
   * recording only one level deep would let a normaliser that fails to
   * recurse pass. Recorded without tool definitions, as `fan-in` is: what it
   * pins lives in the step shape and the connections, and never reaches a
   * tool.
   */
  subworkflowNested: 'subworkflow-nested',
  /**
   * Revision 0 of the same "Integron finder (MIT)" workflow
   * `conditionalRepeatRuntime` records at revision 1, its latest (#109).
   *
   * The only recording that is not of its workflow's latest revision, which
   * is the whole of why it is here: in every other one "the revision asked
   * for" and "the latest revision" are the same uuids, so nothing could tell
   * a step uuid copied from the right revision from one copied from the
   * newest. The two revisions differ in nothing but their uuids — the
   * workflow's and every step's — and the name, so that is all this pins.
   * Recorded `--no-tools`: the tools are the ones revision 1 already records.
   */
  olderRevision: 'older-revision',
  /**
   * Three tool steps pinning what usegalaxy.eu holds, an older version of
   * a tool it holds at another version, and a tool it does not hold at all,
   * so Galaxy answers 200, 200-at-another-version and 404 (#109). The only
   * recording with a tool the endpoint calls unavailable. The Galaxy
   * workflow is "Tool availability (MIT)" (`165dd4f08123907e`), written for
   * GaaS under MIT: no published workflow on usegalaxy.eu pins a tool it
   * answers 404 for, and the ones with a version Galaxy lacks set CC-BY-SA.
   */
  toolAvailability: 'tool-availability',
} as const

/**
 * The recorded definition of the tool one step runs.
 *
 * Keyed off the step rather than off a literal tool id: a re-recording that
 * moves to a new tool version leaves a literal resolving to `undefined`
 * behind a `!`, and this throws with the step's own id instead. By the pin
 * `<toolId>@<version>`, never the bare id, because one workflow may run the
 * same tool at two versions and by id alone one step reads the other's
 * definition (#100).
 */
export function toolOfStep(fixture: WorkflowFixture, step: string): GalaxyTool {
  const definition = fixture.live.steps[step]
  const tool = fixture.tools[`${definition?.tool_id}@${definition?.tool_version}`]
  if (!tool) {
    throw new Error(`step ${step} of ${fixture.slug} recorded no tool`)
  }
  return tool
}

/** The first declaration of that name: at this level, then inside each group in turn. */
function declaredIn(inputs: readonly GalaxyToolParameters[], name: string): GalaxyToolParameters | undefined {
  const here = inputs.find(input => input.name === name)
  if (here) {
    return here
  }
  for (const input of inputs) {
    const groups = input.type === 'section' || input.type === 'repeat'
      ? [input.inputs]
      : input.type === 'conditional' ? input.cases.map(one => one.inputs) : []
    for (const children of groups) {
      const found = declaredIn(children, name)
      if (found) {
        return found
      }
    }
  }
  return undefined
}

function isOfType<T extends GalaxyToolParameters['type']>(
  input: GalaxyToolParameters,
  type: T,
): input is Extract<GalaxyToolParameters, { type: T }> {
  return input.type === type
}

/**
 * The recorded declaration of one parameter of the tool one step runs, of the
 * kind the test expects.
 *
 * The top level first, so a top-level name is never answered by a namesake
 * nested earlier, and then inside sections, repeats and every case of a
 * conditional — which is where the recordings keep their 26.1 text
 * parameters. Throwing rather than answering `undefined` when the tool
 * declares no such parameter, or declares it as another kind, so a
 * re-recording that moves one fails here by name instead of behind a `!`.
 */
export function declaredParameter<T extends GalaxyToolParameters['type']>(
  fixture: WorkflowFixture,
  step: string,
  name: string,
  type: T,
): Extract<GalaxyToolParameters, { type: T }> {
  const tool = toolOfStep(fixture, step)
  const found = declaredIn(tool.inputs, name)
  if (!found) {
    throw new Error(`${tool.id} declares no ${name}`)
  }
  if (!isOfType(found, type)) {
    throw new TypeError(`${name} of ${tool.id} is a ${found.type}, not a ${type}`)
  }
  return found
}

/** What the revision saved for one top-level parameter of one step. */
export function savedValue(fixture: WorkflowFixture, step: string, name: string): WorkflowParameterValue {
  const inputs = fixture.live.steps[step]?.tool_inputs
  if (!inputs || !(name in inputs)) {
    throw new Error(`step ${step} of ${fixture.slug} saved no ${name}`)
  }
  return inputs[name]!
}
