import { describe, expect, it } from 'vitest'
import { startAnalysisRefused, startAnalysisSchema, workflowParameterMissing } from '../../../src/runtime/app/utils/startAnalysis'

/**
 * #163. What a request to start an analysis may carry, and what refuses one
 * before it is sent, as any UI starting an analysis takes them from here.
 * `@gaas/ui`'s invoke form reads both; its own test pins what a reader sees.
 */

/** An input as the description declares it, required unless said otherwise. */
const required = { optional: false } as const
const optional = { optional: true } as const

/** Each issue a refused form carries, as the path a field is named by and its sentence. */
function issuesOf(form: unknown, inputs: Record<string, { optional: boolean }> = {}) {
  const parsed = startAnalysisSchema(inputs).safeParse(form)
  return parsed.success ? [] : parsed.error.issues.map(issue => ({ path: issue.path.join('.'), message: issue.message }))
}

describe('startAnalysisSchema', () => {
  it('sends the name trimmed', () => {
    const parsed = startAnalysisSchema({}).parse({ analysisName: '  Integrons of E. coli  ', inputs: {} })

    expect(parsed.analysisName).toBe('Integrons of E. coli')
  })

  // The three ways a reader arrives at no name: never typing one, typing one
  // and clearing it, and typing only spaces. The server refuses all three
  // (#47); here they are refused with the one word the field shows.
  it.each([
    ['never typed', undefined],
    ['cleared', ''],
    ['only spaces', '   '],
  ])('refuses a name %s as required', (_, analysisName) => {
    expect(issuesOf({ analysisName, inputs: {} })).toEqual([{ path: 'analysisName', message: 'Required' }])
  })

  // The column is `varchar(256)`, and the rule measures what will be stored:
  // the trimmed name, so spaces around a name of 256 do not count against it.
  it('accepts a name of 256 characters, spaces around it trimmed, and refuses one of 257', () => {
    expect(issuesOf({ analysisName: ` ${'a'.repeat(256)} `, inputs: {} })).toEqual([])
    expect(issuesOf({ analysisName: 'a'.repeat(257), inputs: {} })).toEqual([
      { path: 'analysisName', message: 'Must be at most 256 characters' },
    ])
  })

  // A copied analysis can carry a selection for a step its workflow has
  // since dropped. What the form showed is what it asks for, so that one is
  // not sent.
  it('sends a datamap holding only the inputs the workflow declares', () => {
    const reads = { storage_object_id: 'object-1', dataset_name: 'reads.fasta' }
    const dropped = { storage_object_id: 'object-2', dataset_name: 'old.fasta' }

    const parsed = startAnalysisSchema({ 0: required }).parse({ analysisName: 'Integrons', inputs: { 0: reads, 3: dropped } })

    expect(parsed.inputs).toEqual({ 0: reads })
  })

  // Named `inputs.<step>`, the path a field for that input is named by, so
  // the refusal renders beside the input it is about.
  it.each([
    ['never chosen', undefined],
    ['cleared', null],
  ])('refuses an input whose dataset was %s as required', (_, selection) => {
    expect(issuesOf({ analysisName: 'Integrons', inputs: { 2: selection } }, { 0: required, 2: required })).toEqual([
      { path: 'inputs.0', message: 'Required' },
      { path: 'inputs.2', message: 'Required' },
    ])
  })

  // #325. Galaxy runs the workflow without an optional input, and the server
  // accepts a datamap that leaves one out, so the form does too.
  it.each([
    ['never chosen', undefined],
    ['cleared', null],
  ])('accepts an optional input whose dataset was %s, and leaves it out of the datamap', (_, selection) => {
    const reads = { storage_object_id: 'object-1', dataset_name: 'reads.fasta' }

    const parsed = startAnalysisSchema({ 0: required, 1: optional }).parse({ analysisName: 'Integrons', inputs: { 0: reads, 1: selection } })

    expect(parsed.inputs).toEqual({ 0: reads })
  })

  it('sends a dataset chosen for an optional input', () => {
    const extra = { storage_object_id: 'object-2', dataset_name: 'extra.fasta' }

    const parsed = startAnalysisSchema({ 1: optional }).parse({ analysisName: 'Integrons', inputs: { 1: extra } })

    expect(parsed.inputs).toEqual({ 1: extra })
  })

  it('still refuses a required input left empty beside an optional one', () => {
    expect(issuesOf({ analysisName: 'Integrons', inputs: {} }, { 0: required, 1: optional })).toEqual([
      { path: 'inputs.0', message: 'Required' },
    ])
  })
})

// #324. A Workflow parameter is a value the reader types, kept in the form
// beside the datasets so its field can be refused as theirs are, and sent in
// the request's `parameters` as `{ "<step>": { "input": <value> } }`.
describe('startAnalysisSchema: workflow parameters', () => {
  const requiredParameter = { optional: false, default: null } as const
  const optionalParameter = { optional: true, default: null } as const
  const withDefault = { optional: false, default: 10 } as const

  function parse(workflowParameters: Record<string, unknown>, declared: Parameters<typeof startAnalysisSchema>[1]) {
    return startAnalysisSchema({}, declared).safeParse({ analysisName: 'x', inputs: {}, workflowParameters })
  }

  it('sends each value under its step as Galaxy\'s `{ input }`', () => {
    const parsed = parse({ 1: 5, 2: 'GRCh38', 3: false }, { 1: requiredParameter, 2: requiredParameter, 3: requiredParameter })

    expect(parsed.success && parsed.data.workflowParameters).toEqual({ 1: { input: 5 }, 2: { input: 'GRCh38' }, 3: { input: false } })
  })

  it.each([
    ['never typed', undefined],
    ['cleared', ''],
    ['emptied by a number box', null],
  ])('refuses a required one %s, on its own field', (_, value) => {
    const parsed = parse({ 1: value }, { 1: requiredParameter })

    expect(parsed.success).toBe(false)
    expect(parsed.error?.issues.map(issue => ({ path: issue.path.join('.'), message: issue.message })))
      .toEqual([{ path: 'workflowParameters.1', message: 'Required' }])
  })

  it('leaves out an optional one left empty, so Galaxy runs without it', () => {
    const parsed = parse({ 1: '', 2: undefined }, { 1: optionalParameter, 2: optionalParameter })

    expect(parsed.success && parsed.data.workflowParameters).toEqual({})
  })

  // The field opens on the default; emptied, it is refused rather than sent
  // as nothing for Galaxy to fill in behind the reader's back.
  it('refuses a required one with a default, once emptied', () => {
    expect(parse({ 1: '' }, { 1: withDefault }).success).toBe(false)
  })

  // R11 of !326: a copied analysis can hold any value, since the server
  // stores `parameters` unchecked; one Galaxy cannot take is refused on its
  // field, not sent for the server to drop as no value.
  it('refuses a value that is not a string, a number or a boolean, on its own field', () => {
    const parsed = parse({ 1: ['hg38'] }, { 1: requiredParameter })

    expect(parsed.success).toBe(false)
    expect(parsed.error?.issues.map(issue => issue.path.join('.'))).toEqual(['workflowParameters.1'])
  })

  it('sends nothing for a step the workflow does not declare as a workflow parameter', () => {
    const parsed = parse({ 1: 5, 9: 'stale' }, { 1: requiredParameter })

    expect(parsed.success && parsed.data.workflowParameters).toEqual({ 1: { input: 5 } })
  })

  it('refuses a form that holds no workflow parameters for a workflow that requires one', () => {
    const parsed = startAnalysisSchema({}, { 1: requiredParameter }).safeParse({ analysisName: 'x', inputs: {} })

    expect(parsed.success).toBe(false)
  })

  it('accepts a form with no workflow parameters for a workflow that declares none', () => {
    const parsed = startAnalysisSchema({}).safeParse({ analysisName: 'x', inputs: {} })

    expect(parsed.success && parsed.data.workflowParameters).toEqual({})
  })
})

describe('workflowParameterMissing', () => {
  it.each([
    ['a required one with no value', { optional: false, default: null }, undefined, true],
    ['a required one cleared', { optional: false, default: null }, '', true],
    ['a required one given 0', { optional: false, default: null }, 0, false],
    ['a required one given false', { optional: false, default: null }, false, false],
    ['an optional one with no value', { optional: true, default: null }, undefined, false],
    ['a required one with a default, cleared', { optional: false, default: 'a' }, '', true],
    ['an optional one with a default and no value', { optional: true, default: 'a' }, null, false],
  ] as const)('%s: %s', (_, parameter, value, missing) => {
    expect(workflowParameterMissing(parameter, value)).toBe(missing)
  })
})

describe('startAnalysisRefused', () => {
  /** A workflow nothing stops: every tool installed, every input fed, its description read. */
  const runnable = {
    blockingTools: [],
    unconnectedInputsByStep: {},
    galaxyRelease: '26.1',
    descriptionFailed: false,
  }

  it('refuses nothing when nothing stops the workflow', () => {
    expect(startAnalysisRefused(runnable)).toBe(false)
  })

  // Galaxy will not run a revision whose tools it does not hold at the
  // versions the revision pins, so the start is refused before the datasets
  // are uploaded rather than by Galaxy after.
  it('refuses a workflow whose tool is not installed at the version it pins', () => {
    expect(startAnalysisRefused({
      ...runnable,
      blockingTools: [{ toolId: 'toolshed.g2.bx.psu.edu/repos/iuc/integron_finder/integron_finder', toolVersion: '2.0.5+galaxy0', reason: 'not_installed' }],
    })).toBe(true)
  })

  const required = { name: 'reference', label: 'Reference genome', optional: false }
  const optional = { name: 'covar_matrix', label: 'Covariance matrix', optional: true }

  // From 24.2 Galaxy refuses an invocation in which a step leaves a required
  // dataset input with nothing to supply it (#105).
  it('refuses a required dataset input nothing feeds on Galaxy 24.2', () => {
    expect(startAnalysisRefused({ ...runnable, unconnectedInputsByStep: { 3: [optional, required] }, galaxyRelease: '24.2' })).toBe(true)
  })

  // Galaxy runs these with the input empty, and a release that is not known
  // yet, or never will be, refuses nothing on its account.
  it.each([
    ['a required input on 24.1', [required], '24.1'],
    ['an optional input on 24.2', [optional], '24.2'],
    ['a required input while the release is unknown', [required], undefined],
  ])('lets %s through', (_, inputs, galaxyRelease) => {
    expect(startAnalysisRefused({ ...runnable, unconnectedInputsByStep: { 3: inputs }, galaxyRelease })).toBe(false)
  })

  // A UI that could not read the workflow knows neither its inputs nor its
  // tools, so what it would send is whatever the reader could see: nothing.
  it('refuses a workflow whose description could not be read', () => {
    expect(startAnalysisRefused({ ...runnable, descriptionFailed: true })).toBe(true)
  })
})
