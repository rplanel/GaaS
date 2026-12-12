/**
 * That the declared types admit the values the recordings really carry (#102).
 *
 * The three types #102 names each said a value could not be a shape Galaxy
 * really sends, so code written against them was wrong and the compiler
 * agreed with it: #97's walker had to be written structurally over `unknown`
 * and its fixtures cast at `tool_inputs`, because the declared types could
 * not express the shapes the assertions were about. A cast in a test is a
 * checked thing turned off, and three of them in one file is the type system
 * being routed around.
 *
 * **How this file asserts.** Nothing here reads a payload through
 * `loadFixture`'s own annotation — that is a cast, and a cast asserts
 * nothing. Every payload is walked as `unknown` and handed to a function
 * whose *return type is the declared type*. That splits the claim in two, and
 * neither half can be satisfied by loosening the other:
 *
 * - a shape the declared union cannot express is a **compile** error here, on
 *   the `return` that tried to produce it;
 * - a shape the walk does not name at all is a **`TypeError`** at run time,
 *   carrying the path in the payload where it was found.
 *
 * Together they are what makes a green run mean "the declared type really
 * admits this recording". Widening `admit`'s return type would make the first
 * half vacuous, so it stays annotated.
 *
 * Measured against the three defects: put the old types back and every one of
 * them is a compile error in this file — one on each of `admit`'s marker
 * branch, `admitRepeatInstances`'s instance, and `admitDataParameterValue`'s
 * `null`, with `admit`'s scalar and `admitList`'s `number[]` alongside them.
 *
 * The marker is the one worth spelling out, because the ticket reads it
 * slightly wrong. A bare `{"__class__": "RuntimeValue"}` **object literal**
 * was always admitted: `WorkflowConditionalParametersValue` is an index
 * signature of the same union, `'RuntimeValue'` is a `string`, so it fitted.
 * A *value of type* `WorkflowRuntimeValue` did not, because an interface gets
 * no implicit index signature. So naming the concept is what makes the
 * compiler see it at all — which is the case for criterion 1 rather than an
 * aside on it, and why this walk returns the named type and not a literal.
 *
 * **What each ticket settled here.** #102 fixed the three saved-*state* types
 * and checked only `data` parameters on the tool side, leaving the other two
 * `value` types listed in this header as out of its scope. #110 then fixed
 * those — a boolean's `value` is a string at 22.05 and a real boolean at 26.1,
 * and no select's `value` could be the `null` `type_replicon` carries — and
 * widened the tool-side walk from `data` parameters to _every_ parameter,
 * which is what would have caught them and why #102's narrower walk did not.
 *
 * **Still out of scope.** Two parameter _kinds_ are walked past rather than
 * checked: `repeat` and `section`, which are groups, typed by #101 but
 * carrying no `value` of their own, which is why the walk below goes
 * through them, untyped, to reach what is nested inside. `data_collection`
 * joined the checked kinds with #114, which declared it; `UNCHECKED_KINDS`
 * is where the unchecked set is pinned, so a recording bringing a new kind
 * announces itself.
 */

import type {
  GalaxyBooleanToolParameter,
  GalaxyDataCollectionToolParameter,
  GalaxyDataToolParameter,
  GalaxyDataToolValue,
  GalaxyFloatToolParameter,
  GalaxyIntegerToolParameter,
  GalaxyMultipleSelectToolParameter,
  GalaxySingleSelectToolParameter,
  GalaxyTextToolParameter,
  WorkflowConditionalParametersValue,
  WorkflowParameterValue,
  WorkflowRepeatInstanceValue,
} from 'blendtype'
import type { WorkflowFixture } from './fixtures'
import { booleanToolParameterValue, isWorkflowRepeatInstanceValue, isWorkflowRuntimeValue } from 'blendtype'
import { describe, expect, it } from 'vitest'
import { FIXTURES, loadFixture } from './fixtures'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isStringArray(value: unknown[]): value is string[] {
  return value.every(entry => typeof entry === 'string')
}

function isNumberArray(value: unknown[]): value is number[] {
  return value.every(entry => typeof entry === 'number')
}

function isRecordArray(value: unknown[]): value is Record<string, unknown>[] {
  return value.every(entry => isRecord(entry))
}

/** A `{values: […]}` dataset literal, which is what a tool form's value looks like. */
function isDatasetValue(value: unknown): value is GalaxyDataToolValue {
  return isRecord(value)
    && Array.isArray(value.values)
    && value.values.every(entry => isRecord(entry) && typeof entry.id === 'string' && typeof entry.src === 'string')
}

/** One recorded value and where in the payload it was found, as `step 2 · datasets`. */
interface Found {
  where: string
  value: unknown
}

/** Enough of a value to name it in a failure, without pasting a whole repeat into the output. */
function preview(value: unknown): string {
  const json = JSON.stringify(value) ?? String(value)
  return json.length > 120 ? `${json.slice(0, 117)}…` : json
}

/**
 * How many values the walk placed, counted so a walk that quietly finds
 * nothing cannot pass. Threaded through the recursion rather than kept in a
 * module-level `let`: the counter is per-assertion, and shared mutable state
 * would be right only for as long as this file stays sequential.
 */
interface Tally {
  placed: number
  /**
   * How many text parameters the walk checked, counted inside the admit so
   * the suite can pin the seven recorded declarations: `placed` is one
   * number across every kind, and cannot tell that the text arm called its
   * admit at all (#129).
   */
  textPlaced: number
  /**
   * How many data collection parameters the walk checked, counted inside
   * the admit for the same reason: the recordings hold one declared
   * `data_collection` parameter between them, so the count says whether
   * the arm checked anything at all (#114).
   */
  dataCollectionPlaced: number
}

/**
 * One recorded value, retyped as `WorkflowParameterValue`.
 *
 * Every `return` is the assertion; the `throw` is the other half of it. The
 * order of the branches is the order the union declares its members, and the
 * plain-nesting branch is last because it is the widest.
 */
function admit(where: string, value: unknown, tally: Tally): WorkflowParameterValue {
  tally.placed += 1
  if (value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return value
  }
  if (isWorkflowRuntimeValue(value)) {
    return value
  }
  if (Array.isArray(value)) {
    return admitList(where, value, tally)
  }
  if (isRecord(value)) {
    return admitFields(where, value, tally)
  }
  throw new TypeError(`${where}: no member of WorkflowParameterValue admits ${preview(value)}`)
}

/**
 * Every field of one object, each retyped in turn.
 *
 * The one loop the plain-nesting branch, a repeat's instance and a tool's own
 * rule object all want; `skip` is the bookkeeping key the caller has already
 * placed itself, which only the repeat has.
 */
function admitFields(
  where: string,
  value: Record<string, unknown>,
  tally: Tally,
  skip?: string,
): WorkflowConditionalParametersValue {
  const nested: WorkflowConditionalParametersValue = {}
  for (const [name, inner] of Object.entries(value)) {
    if (name === skip) {
      continue
    }
    nested[name] = admit(`${where}.${name}`, inner, tally)
  }
  return nested
}

/**
 * A list, retyped as the narrowest of the measured list shapes that fits.
 *
 * `WorkflowParameterValue[]` would admit every one of these in one line, and
 * that is what the declared union says. This walk is narrower on purpose:
 * naming the four shapes the recordings hold is what lets a re-recording
 * carrying a fifth — a mixed list, a list of lists — fail a test instead of
 * passing silently.
 *
 * Empty first, because an empty list is every one of them at once and nothing
 * distinguishes it. `fan-in` step 21 has one.
 */
function admitList(where: string, values: unknown[], tally: Tally): WorkflowParameterValue[] {
  if (values.length === 0) {
    return []
  }
  if (isStringArray(values)) {
    return values
  }
  if (isNumberArray(values)) {
    return values
  }
  if (values.every(entry => isWorkflowRepeatInstanceValue(entry))) {
    return admitRepeatInstances(where, values, tally)
  }
  if (isRecordArray(values)) {
    return admitNestedList(where, values, tally)
  }
  throw new TypeError(`${where}: the recordings hold no list shaped like ${preview(values)}`)
}

/**
 * A repeat's instances, retyped as `WorkflowRepeatInstanceValue[]`.
 *
 * `__index__` is read off the instance and never taken from its position: a
 * repeat whose middle entry was deleted keeps the gap, and the connection is
 * keyed by the index that survived (#97). That it is a `number` and not a
 * string is the part the type states and this checks.
 */
function admitRepeatInstances(where: string, values: unknown[], tally: Tally): WorkflowRepeatInstanceValue[] {
  return values.map((entry, position) => {
    const at = `${where}[${position}]`
    if (!isWorkflowRepeatInstanceValue(entry)) {
      throw new TypeError(`${at}: no member of WorkflowParameterValue admits ${preview(entry)}`)
    }
    const instance: WorkflowRepeatInstanceValue = {
      ...admitFields(at, entry, tally, '__index__'),
      __index__: entry.__index__,
    }
    return instance
  })
}

/**
 * A list of plain objects that are not repeat instances.
 *
 * Galaxy has no such parameter kind: this is a tool's own form writing its
 * own JSON into `tool_state`. `__APPLY_RULES__` is the measured one — its
 * `rules` and `mapping` each hold a list of rule objects with no `__index__`,
 * carrying `number`s, `null`s and a `RuntimeValue` marker of their own — and
 * only the *export* shows it, because the two steps that run it are inside
 * `subworkflow-nested`'s subworkflows, where the live payload says
 * `tool_inputs: null`.
 */
function admitNestedList(
  where: string,
  values: Record<string, unknown>[],
  tally: Tally,
): WorkflowConditionalParametersValue[] {
  return values.map((entry, position) => admitFields(`${where}[${position}]`, entry, tally))
}

// ------------------------------------------- one admit per declared parameter

/** One recorded data parameter's `value`, retyped as the declared type. */
function admitDataParameterValue(where: string, value: unknown): GalaxyDataToolParameter['value'] {
  if (value === null) {
    return value
  }
  if (isDatasetValue(value)) {
    return value
  }
  throw new TypeError(`${where}: GalaxyDataToolParameter['value'] does not admit ${preview(value)}`)
}

/**
 * One recorded data collection parameter's `value`, retyped as the declared
 * type (#114), counted into the walk's tally so the suite can pin the one
 * recorded declaration. The same two shapes a data parameter's admits,
 * because the parameter inherits `BaseDataToolParameter.to_json` — it
 * defines no override of its own — which writes `{"values": […]}` or
 * `None`.
 */
function admitDataCollectionParameterValue(where: string, value: unknown, tally: Tally): GalaxyDataCollectionToolParameter['value'] {
  tally.dataCollectionPlaced += 1
  if (value === null) {
    return value
  }
  if (isDatasetValue(value)) {
    return value
  }
  throw new TypeError(`${where}: GalaxyDataCollectionToolParameter['value'] does not admit ${preview(value)}`)
}

/**
 * One recorded boolean parameter's `value`.
 *
 * Both spellings, because the wire type changed between the two releases and
 * the recordings straddle the change: `"false"` from `ccqtl_genome_scan` at
 * 22.05, nine real `false`s from `integron_finder` at 26.1 (#110).
 */
function admitBooleanParameterValue(where: string, value: unknown): GalaxyBooleanToolParameter['value'] {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') {
    return value
  }
  throw new TypeError(`${where}: GalaxyBooleanToolParameter['value'] does not admit ${preview(value)}`)
}

/**
 * One recorded select parameter's `value`, against the subtype it actually is.
 *
 * Dispatched on `multiple` rather than admitted against the base, because the
 * base is not what a reader gets: `GalaxySingleSelectToolParameter` narrows
 * `value` back to `string`, and widening only the base would have left the
 * recorded `type_replicon` refused by the very interface it belongs to (#110).
 */
function admitSelectParameterValue(
  where: string,
  value: unknown,
  multiple: unknown,
): GalaxySingleSelectToolParameter['value'] | GalaxyMultipleSelectToolParameter['value'] {
  if (multiple === true) {
    if (value === null) {
      return value
    }
    if (Array.isArray(value) && isStringArray(value)) {
      return value
    }
    throw new TypeError(`${where}: GalaxyMultipleSelectToolParameter['value'] does not admit ${preview(value)}`)
  }
  if (value === null || typeof value === 'string') {
    return value
  }
  throw new TypeError(`${where}: GalaxySingleSelectToolParameter['value'] does not admit ${preview(value)}`)
}

/**
 * One recorded integer or float parameter's `value`: a string, or `null`
 * for a parameter with no value to send.
 *
 * Here to keep a declared value a **string**, never a number, on every
 * release: `IntegerToolParameter`'s doctest asserts `('value', u'10')` and
 * `FloatToolParameter`'s `('value', u'3.141592')`, byte-identical at 22.05 and
 * 26.1, and the 26.1 recording carries `dist_thresh: "4000"`. They inherit
 * `TextToolParameter`, which 26.1 did not change the way it changed
 * `BooleanToolParameter` — so this is the assertion that would notice if a
 * later release changed them too, rather than a reader finding out (#110).
 * The `null` is ClipKIT's optional float `gaps`, which declares no value and
 * is recorded so at 26.1 (#273).
 */
function admitNumericParameterValue(
  where: string,
  value: unknown,
): GalaxyIntegerToolParameter['value'] | GalaxyFloatToolParameter['value'] {
  if (value === null || typeof value === 'string') {
    return value
  }
  throw new TypeError(`${where}: an integer or float parameter's declared value is a string or null, not ${preview(value)}`)
}

/**
 * One recorded text parameter's `value`, counted into the walk's tally so
 * the suite can pin the seven recorded declarations — `placed` is one
 * number across every kind and cannot tell this admit was called at all.
 *
 * A string or `null`, which is what the serializer writes on both releases:
 * `SimpleTextToolParameter.to_json` at 22.05 (`basic.py:335-341`) writes a
 * `null` default as `""` unless the parameter is `optional`, and 26.1's bare
 * `unicodify(value)` (`:279-281`) writes it as `null` — the recordings carry
 * `""` from `ccqtl-today` and both `null` and `"_#"` from
 * `conditional-repeat-runtime` (#129).
 */
function admitTextParameterValue(where: string, value: unknown, tally: Tally): GalaxyTextToolParameter['value'] {
  tally.textPlaced += 1
  if (value === null || typeof value === 'string') {
    return value
  }
  throw new TypeError(`${where}: GalaxyTextToolParameter['value'] does not admit ${preview(value)}`)
}

// -------------------------------------------------------------- the payloads

/**
 * Every saved state walked, with the message of each value the walk could not
 * place. One `try` per state, so a failure names the step it is in and the
 * other states are still walked.
 */
function walkStates(states: Found[]): { refused: string[], placed: number } {
  const refused: string[] = []
  const tally: Tally = { placed: 0, textPlaced: 0, dataCollectionPlaced: 0 }
  for (const { where, value: state } of states) {
    if (state === null || state === undefined) {
      // `null` on a subworkflow step, which ran no tool and saved no state.
      continue
    }
    try {
      if (!isRecord(state)) {
        throw new TypeError(`${where}: a saved tool state is not an object: ${preview(state)}`)
      }
      admitFields(where, state, tally)
    }
    catch (error) {
      refused.push(error instanceof Error ? error.message : String(error))
    }
  }
  return { refused, placed: tally.placed }
}

/** Every step's saved state as the live payload carries it: the decoded column, per step. */
function liveStates(live: unknown): Found[] {
  const steps = isRecord(live) && isRecord(live.steps) ? live.steps : {}
  return Object.entries(steps).map(([stepId, step]) => ({
    where: `step ${stepId}`,
    value: isRecord(step) ? step.tool_inputs : undefined,
  }))
}

/**
 * The same, as the stored definition carries it: `tool_state`, a JSON
 * **string** of `state.encode(nested=True)`, which is what the description
 * endpoint decodes and hands on as `DescribedStep.tool_inputs` since #88 —
 * so this is the reading production actually depends on.
 *
 * Recursive, because a subworkflow step embeds a whole export and its steps
 * carry their own states. `subworkflow-nested` is the recording that has
 * them, and it is the one whose live payload says `tool_inputs: null`.
 */
function exportStates(exported: unknown, prefix = 'step'): Found[] {
  const steps = isRecord(exported) && isRecord(exported.steps) ? exported.steps : {}
  const states: Found[] = []
  for (const [stepId, step] of Object.entries(steps)) {
    if (!isRecord(step)) {
      continue
    }
    const where = `${prefix} ${stepId}`
    if (typeof step.tool_state === 'string') {
      // Galaxy dumps "the last known state without modifications" for a tool
      // it no longer holds, so an unparseable string is a recording of that
      // rather than a shape to refuse.
      try {
        states.push({ where, value: JSON.parse(step.tool_state) })
      }
      catch {
        states.push({ where, value: undefined })
      }
    }
    if (step.subworkflow !== null && step.subworkflow !== undefined) {
      states.push(...exportStates(step.subworkflow, `${where} ›`))
    }
  }
  return states
}

/** One declared parameter of a recorded tool, by Galaxy's own prefixed name. */
interface DeclaredParameter {
  where: string
  node: Record<string, unknown>
}

/**
 * Every parameter a recorded tool declares, nesting included.
 *
 * The walk is structural and over `unknown` for the reason
 * `unconnectedDatasetInputs` is: a parameter sits inside a conditional's
 * case, a repeat block or a section, and reaching through
 * `GalaxyToolParameters` would mean narrowing to each member's own
 * spelling of "children". The union has carried all three since #101
 * and `data_collection` since #114; it is the traversal's shape, not the
 * union's coverage, that keeps the walk structural. Walking *through*
 * the groups without typing them is what lets this reach the nine
 * parameters under `integron_finder`'s `settings` section, which is
 * where half the recorded booleans and every recorded integer live.
 *
 * A conditional's `test_param` is visited too, and it is not an afterthought:
 * Galaxy requires it to be a `select` or a `boolean`, so it is exactly one of
 * the two kinds #110 is about.
 */
function declaredParameters(tool: unknown, prefix = ''): DeclaredParameter[] {
  const nodes = isRecord(tool) && Array.isArray(tool.inputs) ? tool.inputs : []
  const found: DeclaredParameter[] = []
  for (const node of nodes) {
    if (!isRecord(node) || typeof node.name !== 'string') {
      continue
    }
    const name = `${prefix}${node.name}`
    found.push({ where: name, node })
    // Read from `model_class` and not from `type`, so this and
    // `admitDeclaredValue` below name the taxonomy once between them rather
    // than in Galaxy's two spellings of it.
    if (node.model_class === 'Section' || node.model_class === 'Repeat') {
      found.push(...declaredParameters(node, `${name}|`))
      continue
    }
    if (node.model_class === 'Conditional') {
      if (isRecord(node.test_param)) {
        found.push({ where: `${name}|${String(node.test_param.name)}`, node: node.test_param })
      }
      // Every case, not the one a revision happens to be on: this is about
      // what the tool declares, and each case declares its own parameters.
      for (const one of Array.isArray(node.cases) ? node.cases : []) {
        found.push(...declaredParameters(one, `${name}|`))
      }
    }
  }
  return found
}

/**
 * The `model_class`es whose `value` this walk does not check.
 *
 * Named rather than skipped: asserted as an exact set below, so a recording
 * that brings a *new* unchecked kind fails a test instead of being walked
 * past in silence. `Repeat` and `Section` are groups with no `value` to
 * check. `DataCollectionToolParameter` is checked since #114 declared it.
 */
const UNCHECKED_KINDS = ['Repeat', 'Section']

/** A `model_class` whose `value` this walk did not check, or `undefined` when it was checked. */
type UncheckedKind = string | undefined

/**
 * One declared parameter's `value`, admitted against the type its
 * `model_class` names.
 *
 * Answers the `model_class` of a kind in `UNCHECKED_KINDS`, or of one nobody
 * has decided about, so the caller can pin that set rather than lose it. A
 * kind this walk checks answers `undefined`, and so does a conditional, which
 * carries no `value` of its own.
 */
function admitDeclaredValue(where: string, node: Record<string, unknown>, tally: Tally): UncheckedKind {
  const kind = String(node.model_class)
  const value = node.value
  if (kind === 'Conditional' || UNCHECKED_KINDS.includes(kind)) {
    // A conditional carries no `value` of its own — `test_param` does, and the
    // walk hands that over separately — so it is checked, not unchecked.
    return kind === 'Conditional' ? undefined : kind
  }
  tally.placed += 1
  switch (kind) {
    case 'DataToolParameter':
      admitDataParameterValue(where, value)
      return undefined
    case 'DataCollectionToolParameter':
      // The `input` child of `__MERGE_COLLECTION__` 1.0.0's `inputs` repeat,
      // `conditional-repeat-runtime`'s recording, whose `value` is `null`.
      admitDataCollectionParameterValue(where, value, tally)
      return undefined
    case 'BooleanToolParameter': {
      const admitted = admitBooleanParameterValue(where, value)
      // And through the published reader, against every recorded boolean:
      // whichever release wrote it, a caller must end up with a boolean or
      // `null` and never the string a 22.05 payload carries — which is the
      // whole of what #110 is for. Asserted here rather than only in
      // `blendtype`'s own unit tests because this is where the values are
      // real: `"false"` from Pasteur, `false` from usegalaxy.eu.
      const read = booleanToolParameterValue({ value: admitted, optional: Boolean(node.optional) })
      if (read !== null && typeof read !== 'boolean') {
        throw new TypeError(`${where}: booleanToolParameterValue answered ${preview(read)}`)
      }
      return undefined
    }
    case 'SelectToolParameter':
      admitSelectParameterValue(where, value, node.multiple)
      return undefined
    case 'IntegerToolParameter':
    case 'FloatToolParameter':
      admitNumericParameterValue(where, value)
      return undefined
    case 'TextToolParameter':
      admitTextParameterValue(where, value, tally)
      return undefined
    default:
      // A kind absent from `UNCHECKED_KINDS` and from the arms above is one
      // nobody has decided about. Counted a moment ago, so undo that: it was
      // not checked against anything.
      tally.placed -= 1
      return kind
  }
}

/** Every parameter of every tool a set of recordings pins, walked once. */
function walkDeclaredValues(fixtures: WorkflowFixture[]): {
  refused: string[]
  placed: number
  textPlaced: number
  dataCollectionPlaced: number
  unchecked: string[]
} {
  const tally: Tally = { placed: 0, textPlaced: 0, dataCollectionPlaced: 0 }
  const refused: string[] = []
  const unchecked = new Set<string>()
  for (const fixture of fixtures) {
    for (const [toolKey, tool] of Object.entries(fixture.tools)) {
      for (const { where, node } of declaredParameters(tool)) {
        try {
          const kind = admitDeclaredValue(`${toolKey} · ${where}`, node, tally)
          if (kind !== undefined) {
            unchecked.add(kind)
          }
        }
        catch (error) {
          refused.push(error instanceof Error ? error.message : String(error))
        }
      }
    }
  }
  return { refused, placed: tally.placed, textPlaced: tally.textPlaced, dataCollectionPlaced: tally.dataCollectionPlaced, unchecked: [...unchecked].sort() }
}

// ----------------------------------------------------------------- the suite

describe('the saved tool state of every recorded step is a WorkflowToolParameters', () => {
  for (const slug of Object.values(FIXTURES)) {
    const fixture = loadFixture(slug)

    it(`${slug} — the live payload`, () => {
      const { refused, placed } = walkStates(liveStates(fixture.live))
      expect(refused).toEqual([])
      expect(placed).toBeGreaterThan(0)
    })

    it(`${slug} — the stored definition`, () => {
      const { refused, placed } = walkStates(exportStates(fixture.exported))
      expect(refused).toEqual([])
      expect(placed).toBeGreaterThan(0)
    })
  }
})

/**
 * Refusals measured and owed a fix elsewhere, per recording, word for word.
 *
 * Compared whole rather than filtered out, so a refusal that changes wording
 * or stops happening fails here too: the fix for one removes its entry.
 * Empty since #273 removed the last; a new recording that brings a refusal
 * owed elsewhere adds it here, naming its issue.
 */
const KNOWN_REFUSALS: Partial<Record<string, string[]>> = {}

describe('the value of every recorded parameter is one its declared type admits', () => {
  for (const slug of Object.values(FIXTURES)) {
    const fixture = loadFixture(slug)
    // `fan-in` and `subworkflow-nested` were recorded `--no-tools`: what they
    // pin lives in the step shape and the connections and never reaches a
    // tool definition. Asserting on them here would pass on an empty set.
    if (!fixture.manifest.toolsRecorded) {
      continue
    }

    it(`${slug} — every parameter of every tool it pins`, () => {
      const { refused, placed, unchecked } = walkDeclaredValues([fixture])
      expect(refused).toEqual(KNOWN_REFUSALS[slug] ?? [])
      expect(placed).toBeGreaterThan(0)
      // Every kind walked past is one this project declares no type for.
      expect(unchecked.filter(kind => !UNCHECKED_KINDS.includes(kind))).toEqual([])
    })
  }
})

describe('a text parameter recorded as `text`', () => {
  it('is a string or null on both releases, and anything else is refused', () => {
    // The three shapes the recordings carry, admitted straight from the
    // admit because no fixture carries a shape to refuse: a number, a list,
    // an object, a boolean and `undefined` are shapes no release's
    // serializer writes, so they must throw rather than pass in silence.
    const fresh = (): Tally => ({ placed: 0, textPlaced: 0, dataCollectionPlaced: 0 })
    expect(admitTextParameterValue('one text parameter', '', fresh())).toBe('')
    expect(admitTextParameterValue('one text parameter', null, fresh())).toBeNull()
    expect(admitTextParameterValue('one text parameter', '_#', fresh())).toBe('_#')
    for (const bad of [42, ['a'], {}, true, undefined]) {
      expect(() => admitTextParameterValue('one text parameter', bad, fresh())).toThrow(TypeError)
    }
  })

  it('is checked for all eight recorded declarations, and not fewer', () => {
    // add_covar, strat_covar and xp_desc in `ccqtl-today`, `identifier` and
    // three `suffix_pattern` in `conditional-repeat-runtime` (#129), and
    // ClipKIT's `gap_characters` in `tool-availability` (#109). Counted
    // inside the admit, so an arm that stops calling it answers zero here
    // and an admit nobody wired into the walk answers seven times too many.
    const { textPlaced } = walkDeclaredValues(Object.values(FIXTURES).map(loadFixture))

    expect(textPlaced).toBe(8)
  })
})

describe('an integer or float parameter', () => {
  it('declares a string or null, and anything else is refused', () => {
    // `'10'` is the doctests' declared value; `null` is ClipKIT's `gaps`,
    // which declares none (#273); `''` is what 22.05 to 24.1 write for a
    // required one with nothing to send. A number, a list, an object,
    // `undefined` and a boolean are shapes no release's serializer writes
    // for a number parameter, so they must throw rather than pass in silence.
    expect(admitNumericParameterValue('one number parameter', '10')).toBe('10')
    expect(admitNumericParameterValue('one number parameter', null)).toBeNull()
    expect(admitNumericParameterValue('one number parameter', '')).toBe('')
    for (const bad of [10, ['10'], {}, undefined, true]) {
      expect(() => admitNumericParameterValue('one number parameter', bad)).toThrow(TypeError)
    }
  })

  it.each(['IntegerToolParameter', 'FloatToolParameter'])('checks the value a %s declaration carries, and not a constant', (kind) => {
    // Every recorded value is one the admit takes, a string or `null`, so on
    // the recordings alone an arm handing its admit a constant is
    // indistinguishable from one handing over the value. A hand-built
    // declaration carrying a number, the shape the admit is there to catch,
    // is the input that tells them apart (!310 R3).
    expect(() => admitDeclaredValue('a hand-built declaration', {
      model_class: kind,
      value: 10,
    }, { placed: 0, textPlaced: 0, dataCollectionPlaced: 0 })).toThrow(TypeError)
  })
})

describe('a data collection parameter recorded as `data_collection`', () => {
  const fresh = (): Tally => ({ placed: 0, textPlaced: 0, dataCollectionPlaced: 0 })

  it('is a {values: […]} dataset literal or null, and anything else is refused', () => {
    // No recording carries a shape to refuse — the one recorded declaration
    // holds `null` — so the refusal is exercised straight from the admit,
    // as the text admit's test does: the two shapes
    // `BaseDataToolParameter.to_json` writes, and the shapes no release's
    // serializer writes, which must throw rather than pass in silence.
    expect(admitDataCollectionParameterValue('one data collection parameter', null, fresh())).toBeNull()
    const hdca = { values: [{ id: '1', src: 'hdca' }] }
    expect(admitDataCollectionParameterValue('one data collection parameter', hdca, fresh())).toBe(hdca)
    for (const bad of ['x', [], {}, true, undefined]) {
      expect(() => admitDataCollectionParameterValue('one data collection parameter', bad, fresh())).toThrow(TypeError)
    }
  })

  it('checks the value its declaration carries, and not a constant', () => {
    // The arm could hand its admit anything: the one recorded value is
    // `null`, so on the recordings alone a constant is indistinguishable
    // from the value. A hand-built declaration whose value the declared
    // type refuses is the one input that tells them apart — the arm must
    // pass the recorded value over, and the admit must refuse it. That
    // the admit ran is the count it leaves behind.
    const tally = fresh()
    expect(() => admitDeclaredValue('a hand-built declaration', {
      model_class: 'DataCollectionToolParameter',
      value: 'x',
    }, tally)).toThrow(TypeError)
    expect(tally.dataCollectionPlaced).toBe(1)
  })

  it('is checked for the one recorded declaration, and not fewer', () => {
    // The `input` child of `__MERGE_COLLECTION__` 1.0.0's `inputs` repeat
    // in `conditional-repeat-runtime` — the only `data_collection`
    // parameter any recording declares. Counted inside the admit, so an
    // arm that stops calling it answers zero here (#114).
    const { dataCollectionPlaced } = walkDeclaredValues(Object.values(FIXTURES).map(loadFixture))

    expect(dataCollectionPlaced).toBe(1)
  })
})

describe('the kinds the recordings carry that this walk does not check', () => {
  it('are the two groups, and no others', () => {
    // The constant is pinned to the two names it may hold, and the walk's
    // answer to the constant, so neither can drift past the other: adding a
    // kind to the constant alone used to pass, because the assertion read
    // the constant it was meant to police. The walk runs across every
    // recording at once, where the suite above asks per fixture, because
    // the union is the whole set: which recording carries what is not
    // something to rely on, and a kind only one recording brings must still
    // be pinned. Read off the recordings rather than listed by hand, so a
    // re-recording bringing a third kind fails here rather than being
    // walked past. `Section` and `Repeat` carry no `value`, and
    // `DataCollectionToolParameter` is checked since #114 declared it.
    expect(UNCHECKED_KINDS).toEqual(['Repeat', 'Section'])

    const { unchecked } = walkDeclaredValues(Object.values(FIXTURES).map(loadFixture))

    expect(unchecked).toEqual(UNCHECKED_KINDS)
  })
})
