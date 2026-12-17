import type { GalaxyDataToolParameter, GalaxyIntegerToolParameter, GalaxyTool, GalaxyToolParameters } from 'blendtype'
import type { IncomingMessage } from 'node:http'
import type { DescribedStep, DescribedWorkflowInput, DescribedWorkflowParameter, UnavailableTool } from 'nuxt-galaxy'
import type { UploadedDatasetDb } from '../../app/components/galaxy/workflow/InvokeForm.vue'
import { UApp } from '#components'
import { analysesListQuery, analysesListWithWorkflowAndHistoryQuery, GALAXY_INSTANCE_QUERY_KEYS, SUPABASE_ANALYSES_OUTPUTS_VIEW_QUERY_KEYS, SUPABASE_ANALYSES_QUERY_KEYS, SUPABASE_WORKFLOWS_QUERY_KEYS, useSupabaseClient } from '#imports'
import { mockNuxtImport, mountSuspended, registerEndpoint } from '@nuxt/test-utils/runtime'

import { useQuery, useQueryCache } from '@pinia/colada'
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { defineComponent, h, nextTick } from 'vue'
import { aStep } from '../../../nuxt-galaxy/test/describedSteps'
import InvokeForm from '../../app/components/galaxy/workflow/InvokeForm.vue'

/**
 * What the form logged as a warning (#326, R5). The form imports `log` from
 * `evlog/client` by name, so the module is replaced, not the auto-import.
 */
const { loggedWarnings } = vi.hoisted(() => ({ loggedWarnings: [] as Record<string, unknown>[] }))
vi.mock('evlog/client', async original => ({
  ...await original<typeof import('evlog/client')>(),
  log: {
    warn: (event: Record<string, unknown>) => {
      loggedWarnings.push(event)
    },
    error: () => {},
    info: () => {},
    debug: () => {},
  },
}))

/** The status the analyses endpoint refuses the next submission with. */
let refuseWith: number | null = null
/**
 * The words it refuses with, in the JSON body's `statusMessage`, as a 400
 * naming a left-out input does (#43). `null` refuses with none, as
 * `toHttpError` does for the statuses that have no words of their own.
 */
let refuseMessage: string | null = null
/** Whether it answers 200 with nothing in the body, as it did before #25. */
let serveEmptyBody = false

/** How many times the form actually asked the server to start an analysis. */
let requestsMade = 0
/** The body of the last submission that reached the endpoint. */
let lastBody: Record<string, unknown> | null = null
/** The analyses the database holds, as the sidebar counts them; a start adds the one it created. */
let storedAnalyses: { id: number, name: string }[] = []

/** The Galaxy identifier the workflow row the form is started for carries. */
const GALAXY_WORKFLOW_ID = 'galaxy-wf-1'
/** The Galaxy revision that row is pinned to, its `revision` column. */
const WORKFLOW_REVISION = 3
/** The revision the form last asked for a description of, `null` when it asked for none. */
let describedRevision: number | null = null
/** How many times the form asked the server to describe the revision. */
let descriptionsServed = 0
/** The tools the description reports as unusable, and why. */
let unavailableTools: UnavailableTool[] = []
/** The status the description endpoint refuses with, or `null` to answer it. */
let describeWith: number | null = null
/**
 * The `version_major` the Galaxy instance answers with, or `null` for an
 * instance endpoint that refuses. Pasteur's release unless a test says
 * otherwise, so every test written before #105 reads the release it was
 * written against.
 */
let galaxyRelease: string | null = '22.05'

/** The inputs the workflow declares, as the description endpoint serves them. */
let workflowInputs: Record<string, DescribedWorkflowInput> = {}
/** The Workflow parameters it declares (#324), as the description endpoint serves them. */
let workflowParameters: Record<string, DescribedWorkflowParameter> = {}
/** The parameters of the analysis being copied, when the form is copying one. */
let storedParameters: Record<string, unknown> = {}
/** The steps it declares, keyed by step id, as the description endpoint serves them. */
let workflowSteps: Record<string, DescribedStep> = {}
/** Which tools the description carries definitions for; the two below unless a test says otherwise. */
let servedTools: AToolStep[] = []
/** The datamap of the analysis being copied, when the form is copying one. */
let storedDatamap: Record<string, UploadedDatasetDb> | null = null
/** Whether the query for the pickable datasets fails instead of answering. */
let datasetsUnavailable = false
/** Whether the read of the workflow's own row fails instead of answering (#326). */
let workflowRowUnavailable = false
/** Whether the read of the analysis being copied fails instead of answering (#326). */
let copiedAnalysisUnavailable = false
/** While set, the read of the analysis being copied waits for it to settle (#326). */
let copyHeld: Promise<void> | null = null

/** The rows the dataset picker offers, distinctive enough to trace. */
const DATASETS = [
  { id: 1, dataset_name: 'reads.fastq', metadata: null, owner_id: 'owner-1', storage_object_id: 'so-reads' },
  { id: 2, dataset_name: 'genome.fasta', metadata: null, owner_id: 'owner-1', storage_object_id: 'so-genome' },
] satisfies UploadedDatasetDb[]

function anInput(label: string, uuid: string): DescribedWorkflowInput {
  return { label, value: '', uuid, optional: false }
}

/**
 * A tool one step is pinned to. `id` is the toolshed guid Galaxy knows it by,
 * whose last two segments are the name and version the accordion header
 * reads off it; `parameter` is the single input that step offers, named
 * distinctly per tool so one panel can be told apart from its neighbour's by
 * what it renders.
 */
interface AToolStep {
  id: string
  version: string
  name: string
  description: string
  parameter: string
  parameterLabel: string
  /**
   * The help the tool declares for `parameter`, when a test traces it.
   * Distinct per tool in the test that pins #352: steps whose tools share a
   * parameter's name keep one widget between them — the details region keys
   * its rows by `input.name` — and that widget has to show the selected
   * step's help under the selected step's label, which is what #327 got wrong.
   */
  parameterHelp?: string
  /**
   * A parameter this tool shares with another version of itself, under one
   * name and a label of its own. Two versions of one tool usually differ by
   * what a shared parameter *is* rather than by which parameters exist, and
   * that difference is invisible unless the name is the same (#100).
   */
  sharedParameter?: { name: string, label: string }
  /**
   * A `data` parameter this tool declares, which is fed by an edge rather
   * than by a widget (#97).
   *
   * It never reaches `toolInputParameters` — the composable drops every
   * `data` parameter, and #97 confirmed that is right — so a tool carrying
   * one is how a test reaches the mark, not how it reaches a field.
   */
  dataParameter?: { name: string, label: string, optional?: boolean }
  /** A second one, for the mixed required/optional sentence. */
  secondDataParameter?: { name: string, label: string, optional?: boolean }
}

const TOOL_A: AToolStep = {
  id: 'toolshed.g2.bx.psu.edu/repos/iuc/seqtk/seqtk_seq/1.3',
  version: '1.3',
  name: 'seqtk_seq',
  description: 'Convert FASTQ to FASTA',
  parameter: 'quality_cutoff',
  parameterLabel: 'Quality cutoff',
}

const TOOL_B: AToolStep = {
  id: 'toolshed.g2.bx.psu.edu/repos/iuc/fasttree/fasttree/2.1.10',
  version: '2.1.10',
  name: 'fasttree',
  description: 'Build an approximately-maximum-likelihood tree',
  parameter: 'bootstrap_replicates',
  parameterLabel: 'Bootstrap replicates',
}

/**
 * The one parameter a tool offers. Deliberately not a `data` parameter:
 * the composable filters those out of `toolInputParameters`, so a panel
 * built from one would render nothing whether or not #83 is fixed.
 *
 * `help` is `''` unless the caller hands one: the test that traces the help
 * passes its own, and every fixture that names none keeps rendering what it
 * always has. The throwaway that verified #327 could not keep its edit
 * precisely because this builder is shared by every fixture.
 */
function anIntegerParameter(name: string, label: string, help = ''): GalaxyIntegerToolParameter {
  return {
    model_class: 'IntegerToolParameter',
    type: 'integer',
    name,
    label,
    argument: null,
    help,
    refresh_on_change: false,
    optional: false,
    hidden: false,
    is_dynamic: false,
    min: 1,
    max: 100,
    value: '10',
    area: false,
  }
}

/** A tool as the proxy describes it, under the id its step names it by. */
function aTool(tool: AToolStep): GalaxyTool {
  return {
    model_class: 'Tool',
    id: tool.id,
    name: tool.name,
    version: tool.version,
    description: tool.description,
    edam_operations: [],
    edam_topics: [],
    tool_shed_repository: {
      name: tool.name,
      owner: 'iuc',
      changeset_revision: 'abc123',
      tool_shed: 'toolshed.g2.bx.psu.edu',
    },
    inputs: parametersOf(tool),
    outputs: [],
  }
}

/**
 * A `data` parameter, as a tool declares one. Its `options` are the datasets
 * Galaxy fills from a history; the endpoint empties them, so they are empty
 * here too.
 */
function aDataParameter(name: string, label: string, optional: boolean): GalaxyDataToolParameter {
  return {
    model_class: 'DataToolParameter',
    type: 'data',
    name,
    label,
    argument: null,
    help: '',
    refresh_on_change: false,
    optional,
    hidden: false,
    is_dynamic: false,
    // `null`, as the real payload has it: `to_dict` fills this from
    // `get_initial_value`, which for a data parameter is a scan of the
    // requesting account's history rather than a declared default. Every
    // recorded data parameter carries `null` here, and since #102 the
    // declared type says so, so this no longer needs a cast.
    value: null,
    extensions: ['fasta'],
    edam: { edam_formats: [], edam_data: [] },
    multiple: false,
    options: { hda: [], hdca: [] },
  }
}

/** Every parameter a tool declares: its own, and any it shares with another version of itself. */
function parametersOf(tool: AToolStep): GalaxyToolParameters[] {
  const parameters: GalaxyToolParameters[] = [
    anIntegerParameter(tool.parameter, tool.parameterLabel, tool.parameterHelp),
  ]
  if (tool.sharedParameter) {
    parameters.push(anIntegerParameter(tool.sharedParameter.name, tool.sharedParameter.label))
  }
  for (const dataParameter of [tool.dataParameter, tool.secondDataParameter]) {
    if (dataParameter) {
      parameters.push(aDataParameter(
        dataParameter.name,
        dataParameter.label,
        dataParameter.optional ?? true,
      ))
    }
  }
  return parameters
}

/**
 * One tool step of the workflow. `tool_inputs` has to carry the parameter by
 * name as well as the tool definition declaring it: `Step.vue` renders a
 * parameter only where the step's own model holds a value under that name.
 */
function aToolStep(id: number, tool: AToolStep, options: { feedData?: boolean, defaultData?: boolean } = {}): DescribedStep {
  const dataParameter = tool.dataParameter
  return {
    id,
    type: 'tool',
    label: null,
    uuid: `step-uuid-${id}`,
    tool_id: tool.id,
    tool_version: tool.version,
    annotation: null,
    tool_inputs: {
      [tool.parameter]: '10',
      ...(tool.sharedParameter ? { [tool.sharedParameter.name]: '10' } : {}),
      // Galaxy writes every data parameter of a tool step as a runtime
      // value, whether or not an edge feeds it — that is the whole of what
      // #97 established — so the marker is here in both cases and only
      // `input_connections` differs.
      ...(dataParameter ? { [dataParameter.name]: { __class__: 'RuntimeValue' } } : {}),
      ...(tool.secondDataParameter ? { [tool.secondDataParameter.name]: { __class__: 'RuntimeValue' } } : {}),
    } as DescribedStep['tool_inputs'],
    input_connections: dataParameter && options.feedData
      ? { [dataParameter.name]: { id: id - 1, output_name: 'output' } }
      : {},
    // What an export's `in` writes for a step input given a default in the
    // workflow itself, which Galaxy fills an unconnected input from (#105).
    input_defaults: dataParameter && options.defaultData
      ? { [dataParameter.name]: { class: 'File', location: 'https://example.org/replicon.fasta' } }
      : {},
    outputs: [],
    // A tool step runs no workflow of its own; only a `subworkflow` step does
    // (#89), and this form offers parameters for neither.
    subworkflow: null,
  }
}

/**
 * What each of the three Supabase queries behind this form is answered with,
 * chosen by the relation it reads.
 */
function servedRows(relation: string) {
  switch (relation) {
    case 'workflows':
      if (workflowRowUnavailable) {
        throw new Error('the workflow row is unavailable')
      }
      return { id: 1, name: 'A workflow', galaxy_id: GALAXY_WORKFLOW_ID, revision: WORKFLOW_REVISION, definition: null }
    case 'uploaded_datasets_with_storage_path':
      if (datasetsUnavailable) {
        throw new Error('the dataset list is unavailable')
      }
      return DATASETS
    case 'analyses':
      if (copiedAnalysisUnavailable) {
        throw new Error('the analysis is unavailable')
      }
      return { name: 'First run', parameters: storedParameters, datamap: storedDatamap }
    default:
      throw new Error(`no rows are registered for "${relation}"`)
  }
}

/**
 * `useQuery` hands the client straight to the Supabase query builder, so only
 * the steps those three chains call have to exist. Each one returns the same
 * object and `.then` resolves with whatever the relation `.from()` named
 * holds — anything else is a `TypeError` rather than a silent empty result.
 */
function fakeSupabaseClient() {
  let relation = ''
  const chain = {
    schema: () => chain,
    from: (name: string) => {
      relation = name
      return chain
    },
    select: () => chain,
    eq: () => chain,
    limit: () => chain,
    single: () => chain,
    then: (resolve: (response: { data: unknown, error: null, count: null }) => unknown, reject: (reason: unknown) => unknown) => {
      const read = relation
      const answer = () => resolve({ data: servedRows(read), error: null, count: null })
      if (read === 'analyses' && copyHeld) {
        return copyHeld.then(answer).catch(reject)
      }
      return Promise.resolve(answer())
    },
  }
  return chain
}

const supabase = fakeSupabaseClient()
mockNuxtImport('useSupabaseClient', () => () => supabase)

/**
 * The one call the form makes for the revision and every tool it pins (#87).
 * `registerEndpoint` matches a path literally, so this registration is the
 * proof that the form asked for the revision the row is pinned to: any other
 * revision, or the unpinned read the form used to make, reaches nothing.
 *
 * Only the definitions of the tools the steps actually name are served, so a
 * test that marks one unavailable gets a description with a hole in it,
 * which is what the endpoint answers.
 */
registerEndpoint(
  `/api/galaxy/workflows/${GALAXY_WORKFLOW_ID}/revisions/${WORKFLOW_REVISION}/description`,
  (event) => {
    describedRevision = WORKFLOW_REVISION
    descriptionsServed += 1
    if (describeWith !== null) {
      event.node.res.statusCode = describeWith
      return { statusCode: describeWith, statusMessage: 'Galaxy service is unavailable' }
    }
    const unusable = new Set(unavailableTools.map(tool => `${tool.toolId}@${tool.toolVersion}`))
    const tools: Record<string, GalaxyTool> = {}
    for (const tool of servedTools) {
      const key = `${tool.id}@${tool.version}`
      if (!unusable.has(key)) {
        tools[key] = aTool(tool)
      }
    }
    return { steps: workflowSteps, inputs: workflowInputs, workflowParameters, tools, unavailable: unavailableTools }
  },
)

/**
 * The Galaxy instance the form submits to, which says which release it runs
 * (#105). Refused the way the real endpoint refuses an unreachable Galaxy.
 */
registerEndpoint('/api/galaxy/instance', (event) => {
  if (galaxyRelease === null) {
    event.node.res.statusCode = 503
    return { statusCode: 503, statusMessage: 'Galaxy service is unavailable' }
  }
  return { url: 'https://galaxy.example.org', version_major: galaxyRelease, version_minor: '1' }
})

/**
 * The submitted JSON. `readBody` would mean importing `h3`, which is not a
 * declared dependency of this package — the same reason the refusals below
 * set the status on the response directly. The harness has already buffered
 * the body onto the request by the time the handler runs, which is the same
 * place `readBody` would reach for it last.
 */
function submittedBody(req: IncomingMessage): Record<string, unknown> {
  const { body } = req as IncomingMessage & { body?: string }
  if (body === undefined)
    throw new Error('the harness did not buffer the request body onto req.body')
  return JSON.parse(body)
}

/**
 * The real endpoint's refusals, as `toHttpError` sends them: a status, and
 * words in the body only when the server had some. The status is set on the
 * Node response rather than through `createError` so this test does not reach
 * for `h3`, which is not a declared dependency of this package. That also
 * leaves the reason phrase to the transport: empty in this harness, as it is
 * over HTTP/2, and Node's default for the status — "Bad Request" for a 400 —
 * over HTTP/1.1 when the server set none. Neither is the server's sentence,
 * which is why the form reads the body.
 */
registerEndpoint('/api/db/analyses', {
  method: 'POST',
  handler: (event) => {
    requestsMade += 1
    lastBody = submittedBody(event.node.req)
    if (refuseWith !== null) {
      event.node.res.statusCode = refuseWith
      return { statusCode: refuseWith, statusMessage: refuseMessage ?? 'Refused' }
    }
    if (serveEmptyBody) {
      return null
    }
    storedAnalyses.push({ id: 7, name: String(lastBody?.name) })
    return { id: 7 }
  },
})

/**
 * The two lists of analyses, under the keys their real factories give them,
 * answered from `storedAnalyses`: the `analyses` relation this file serves is
 * the one row an analysis is copied from.
 */
mockNuxtImport<typeof analysesListQuery>('analysesListQuery', original => options => ({
  ...original(options),
  query: async () => storedAnalyses.map(analysis => ({ ...analysis })),
}))
mockNuxtImport<typeof analysesListWithWorkflowAndHistoryQuery>('analysesListWithWorkflowAndHistoryQuery', original => options => ({
  ...original(options),
  query: async () => storedAnalyses.map(analysis => ({ ...analysis })) as never,
}))

/**
 * Stands where the other lists of analyses are read: the layout's sidebar
 * counts them, and the analyses page's list is on screen when "Run again"
 * starts an analysis from `/analyses/:id/rerun` (!211, R2).
 */
const OtherLists = defineComponent({
  setup() {
    const supabase = useSupabaseClient()
    const { data: sidebar } = useQuery(() => analysesListQuery({ supabase }))
    const { data: list } = useQuery(() => analysesListWithWorkflowAndHistoryQuery({ supabase }))
    return () => h('div', [
      h('p', { 'data-testid': 'sidebar-count' }, sidebar.value === undefined ? '' : String(sidebar.value.length)),
      h('p', { 'data-testid': 'list-count' }, list.value === undefined ? '' : String(list.value.length)),
    ])
  },
})

/**
 * `analysisId` copies an existing analysis, which is how a test gets a
 * selection into the form: the picker's own menu opens in a portal outside
 * the wrapper, while the stored datamap arrives through the same form state
 * a selection writes to.
 */
async function mountForm({ analysisId, view = 'list' }: { analysisId?: number, view?: 'graph' | 'list' } = {}) {
  const form = await mountSuspended({
    components: { UApp, InvokeForm },
    template: `<UApp><InvokeForm :workflow-id="1" ${analysisId === undefined ? '' : `:analysis-id="${analysisId}"`} /></UApp>`,
  })
  // The form opens on the graph (#91). Every suite written against the list
  // before it switches to the list first, as a reader does.
  if (view === 'list') {
    await showParametersAs(form, 'list')
  }
  return form
}

/** Switch the parameters between the graph and the list, by the switch a reader presses. */
async function showParametersAs(form: Awaited<ReturnType<typeof mountSuspended>>, view: 'graph' | 'list') {
  const button = form.find(`[data-testid="parameters-view-${view}"]`)
  if (!button.exists()) {
    throw new Error(`the form offers no ${view} view of its parameters`)
  }
  await button.trigger('click')
  await nextTick()
}

/** The field an input's selector and its error are rendered in. */
function inputField(form: Awaited<ReturnType<typeof mountForm>>, stepId: string) {
  return form.find(`[data-testid="workflow-input-${stepId}"]`)
}

/** Wait for the workflow to arrive and its inputs to be on the page. */
async function inputFieldOf(form: Awaited<ReturnType<typeof mountForm>>, stepId: string) {
  await vi.waitFor(() => {
    expect(inputField(form, stepId).exists()).toBe(true)
  })
  return inputField(form, stepId)
}

/**
 * Choose a dataset for an input the way the picker does. `USelectMenu` is a
 * `v-model` over Reka's `ComboboxRoot`, so setting that model is the write a
 * reader's click performs — and it travels the `v-model` binding on the
 * field, which is the half of #39 a stored datamap cannot reach: a binding
 * writing to the wrong key would leave every other test here passing.
 *
 * The picker is found by the same name its field carries, so a field and a
 * binding that disagree cannot both be satisfied.
 */
async function choose(
  form: Awaited<ReturnType<typeof mountForm>>,
  stepId: string,
  dataset: UploadedDatasetDb,
) {
  await pickerOf(form, stepId).findComponent({ name: 'ComboboxRoot' }).setValue(dataset)
}

/** The dataset picker rendered for `stepId`, found by the name its field carries. */
function pickerOf(form: Awaited<ReturnType<typeof mountForm>>, stepId: string) {
  const picker = form
    .findAllComponents({ name: 'USelectMenu' })
    .find(candidate => candidate.props('name') === `inputs.${stepId}`)
  if (!picker) {
    throw new Error(`no dataset picker is rendered for step ${stepId}`)
  }
  return picker
}

/**
 * What the picker for `stepId` offers once the reader has opened it and typed
 * `text` into its filter, as the labels of the options listed.
 *
 * The menu renders in a portal on `document.body`, outside the wrapper, so it
 * is reached through the trigger's `aria-controls`, which names the one menu
 * that belongs to this picker.
 */
async function offeredAfterTyping(
  form: Awaited<ReturnType<typeof mountForm>>,
  stepId: string,
  text: string,
): Promise<string[]> {
  const trigger = pickerOf(form, stepId).find('button[aria-haspopup="listbox"]')
  await trigger.trigger('click')

  const menu = await vi.waitFor(() => {
    const element = document.getElementById(trigger.attributes('aria-controls') ?? '')
    expect(element, 'the picker opened its menu').not.toBeNull()
    return element!
  })
  const filter = menu.querySelector<HTMLInputElement>('input[role="combobox"]')
  if (!filter) {
    throw new Error('the picker has no filter input')
  }
  filter.value = text
  filter.dispatchEvent(new Event('input', { bubbles: true }))

  return vi.waitFor(() => {
    const options = Array.from(menu.querySelectorAll('[role="option"]'))
      .map(option => option.textContent?.trim() ?? '')
    expect(options, 'the filter reached the list').not.toEqual(DATASETS.map(dataset => dataset.dataset_name))
    return options
  })
}

/** Name the analysis and ask for it, the way a reader does. */
async function submit(wrapper: Awaited<ReturnType<typeof mountForm>>) {
  await wrapper.find('input[name="name"]').setValue('My analysis')
  await wrapper.find('form').trigger('submit')
}

/**
 * Wait until every one of `tools` is listed as a step *and* its definition
 * has arrived. The description is the proof of the second: the header reads
 * it off the fetched tool, so it is empty until that fetch lands, and a panel
 * opened before then would be empty for a reason that has nothing to do
 * with #83.
 */
async function toolStepsReady(
  form: Awaited<ReturnType<typeof mountForm>>,
  tools: AToolStep[],
) {
  await vi.waitFor(() => {
    for (const tool of tools) {
      expect(form.text(), `the step running ${tool.name} is listed`).toContain(tool.description)
      expect(form.text(), `the step running ${tool.name} names its version`).toContain(`v${tool.version}`)
    }
  })
}

/**
 * Open the panel of the step running `tool` and answer with what it renders.
 *
 * Read through the trigger's `aria-controls` rather than off the whole form,
 * so an assertion names one step's panel and cannot be satisfied by its
 * neighbour's. Each panel is opened and read in turn because `UAccordion` is
 * single-open — showing the second collapses the first, and Reka unmounts a
 * collapsed panel rather than hiding it.
 *
 * Looked up inside the wrapper, not on `document`: a panel renders inline,
 * unlike the dataset picker's menu, and the mounted wrapper is not attached
 * to the document, so `getElementById` would answer `null` for every panel
 * whether or not it opened.
 */
async function parametersShownFor(
  form: Awaited<ReturnType<typeof mountForm>>,
  tool: AToolStep,
): Promise<string> {
  // Matched on the version as well as the name, because a workflow may run
  // the same tool at two versions and the name alone would then always
  // answer with the first step's panel (#100). The header renders both.
  const trigger = form
    .findAll('button')
    .find(candidate => candidate.text().includes(tool.name) && candidate.text().includes(`v${tool.version}`))
  if (!trigger) {
    throw new Error(`no accordion trigger is rendered for the step running ${tool.name} ${tool.version}`)
  }
  await trigger.trigger('click')

  const panelId = trigger.attributes('aria-controls')
  if (!panelId) {
    throw new Error(`the trigger for the step running ${tool.name} names no panel`)
  }
  const panel = await vi.waitFor(() => {
    const element = form.element.querySelector(`[id="${panelId}"]`)
    expect(element, `the step running ${tool.name} opened its panel`).not.toBeNull()
    return element!
  })
  await nextTick()
  return panel.textContent ?? ''
}

/**
 * The Colada cache the mounted app shares, reached from inside a component
 * because the store needs the app's pinia and a test body is outside it.
 */
let queryCache: ReturnType<typeof useQueryCache> | undefined

/**
 * Forget every answer between tests.
 *
 * The Colada cache outlives one mount, so the first test's workflow would
 * otherwise be served to every test after it. The entries are **removed**
 * rather than invalidated: the description is cached with no expiry on
 * purpose — a pinned revision is immutable — and invalidating only marks an
 * entry stale, which a `staleTime` of forever then reads as fresh anyway.
 */
async function forgetCachedAnswers() {
  if (!queryCache) {
    await mountSuspended(defineComponent({
      setup() {
        queryCache = useQueryCache()
        return () => h('div')
      },
    }))
  }
  for (const entry of queryCache!.getEntries()) {
    queryCache!.remove(entry)
  }
}

beforeEach(async () => {
  refuseWith = null
  refuseMessage = null
  describedRevision = null
  descriptionsServed = 0
  unavailableTools = []
  describeWith = null
  galaxyRelease = '22.05'
  serveEmptyBody = false
  requestsMade = 0
  lastBody = null
  workflowInputs = {}
  workflowParameters = {}
  storedParameters = {}
  workflowSteps = {}
  servedTools = [TOOL_A, TOOL_B]
  storedDatamap = null
  datasetsUnavailable = false
  workflowRowUnavailable = false
  copiedAnalysisUnavailable = false
  copyHeld = null
  loggedWarnings.length = 0
  storedAnalyses = []
  await forgetCachedAnswers()
})

// This used to have to be first in the file: every mount shares one Colada
// cache, so only the first met a cold one and could observe the dataset
// query failing rather than being served an earlier test's answer. #87's
// description query is cached with no expiry at all, which made that
// ordering rule insufficient rather than merely fragile, so `beforeEach`
// now empties the cache outright — and every test, this one included, meets
// a cold cache wherever it sits.
describe('an input whose pickable datasets never arrived', () => {
  // The fields are where the errors for those inputs render. Gating them on
  // the list having arrived would hide both, and Run would go back to doing
  // nothing the reader can see — the shape #36 and #39 are both about.
  it('is still refused, against the input, with a visible error', async () => {
    datasetsUnavailable = true
    workflowInputs = { 0: anInput('Sequence data', 'input-uuid-0') }
    const form = await mountForm()
    await inputFieldOf(form, '0')

    await submit(form)

    await vi.waitFor(() => {
      expect(inputField(form, '0').text()).toContain('Required')
    })
    expect(requestsMade).toBe(0)
  })

  // #326. An empty picker with no word of why reads as "you have no
  // datasets". Run stays as it was: the schema already refuses an empty
  // required input, and a workflow with no dataset inputs never needs the list.
  it('says the datasets could not be read, beside the pickers, without refusing Run, and recovers on retry', async () => {
    datasetsUnavailable = true
    workflowInputs = { 0: anInput('Sequence data', 'input-uuid-0') }
    const form = await mountForm()
    await inputFieldOf(form, '0')

    const message = await vi.waitFor(() => {
      const found = form.find('[data-testid="workflow-inputs"] [data-testid="datasets-error"]')
      expect(found.exists(), 'the failure is said where the pickers are').toBe(true)
      return found
    })
    expect(message.text()).toContain('could not be read')
    expect(form.find('button[type="submit"]').attributes('disabled')).toBeUndefined()
    expect(loggedWarnings).toContainEqual(expect.objectContaining({ action: 'datasets:list_failed' }))

    datasetsUnavailable = false
    await form.find('[data-testid="retry-datasets"]').trigger('click')
    await vi.waitFor(() => {
      expect(form.find('[data-testid="datasets-error"]').exists()).toBe(false)
      expect(pickerOf(form, '0').props('items')).toHaveLength(DATASETS.length)
    })
  })

  // The list is the datasets page's too, so other writes refetch it. A
  // refetch that fails keeps the list already read beside its error: the
  // pickers still offer it, and nothing is said (#326, R3).
  it('says nothing when a later refetch of a list already read fails', async () => {
    workflowInputs = { 0: anInput('Sequence data', 'input-uuid-0') }
    const form = await mountForm()
    await inputFieldOf(form, '0')
    await vi.waitFor(() => expect(pickerOf(form, '0').props('items')).toHaveLength(DATASETS.length))

    datasetsUnavailable = true
    await queryCache!.invalidateQueries({ key: SUPABASE_ANALYSES_OUTPUTS_VIEW_QUERY_KEYS.list() }).catch(() => {})
    await vi.waitFor(() => {
      expect(queryCache!.getEntries({ key: SUPABASE_ANALYSES_OUTPUTS_VIEW_QUERY_KEYS.list() })[0]?.state.value.error, 'the refetch failed').toBeTruthy()
    })
    await nextTick()

    expect(form.find('[data-testid="datasets-error"]').exists()).toBe(false)
    expect(pickerOf(form, '0').props('items')).toHaveLength(DATASETS.length)
  })
})

describe('invokeForm component', () => {
  // #48. The proxy answered with Galaxy's latest revision while the server
  // compares the datamap against, and now invokes, the one the row is pinned
  // to; a save in Galaxy's editor that added an input would have shown a
  // field the server then refused. The form asks for the revision the row is
  // pinned to, which is the one that will run.
  it('asks Galaxy for the revision the row is pinned to, not the latest', async () => {
    await mountForm()

    await vi.waitFor(() => {
      expect(describedRevision).toBe(WORKFLOW_REVISION)
    })
  })

  it('can mount component', async () => {
    const component = await mountForm()
    expect(component.text()).toContain('Step parameters')
  })

  // #36: `z.string().max(256)` accepts `''`, so a name that was typed and then
  // cleared validated, `UForm` emitted submit, and `runAnalysis`' own falsy
  // guard dropped it without a word. Nothing reached the server and nothing
  // reached the reader.
  it('refuses a name the reader typed and then cleared', async () => {
    const form = await mountForm()

    await form.find('input[name="name"]').setValue('My analysis')
    await form.find('input[name="name"]').setValue('')
    await form.find('form').trigger('submit')

    await vi.waitFor(() => {
      expect(form.text()).toContain('Required')
    })
    expect(requestsMade).toBe(0)
  })

  // An untouched name is `undefined`, which plain `z.string()` already
  // rejected. Pinned so the `min(1)` above cannot be traded for it.
  it('refuses a name the reader never entered', async () => {
    const form = await mountForm()

    await form.find('form').trigger('submit')

    await vi.waitFor(() => {
      expect(form.text()).toContain('Required')
    })
    expect(requestsMade).toBe(0)
  })

  it('sends the name the reader entered', async () => {
    const form = await mountForm()

    await submit(form)

    await vi.waitFor(() => {
      expect(requestsMade).toBe(1)
    })
    expect(lastBody).toMatchObject({ name: 'My analysis', workflowId: 1 })
  })

  // #80. A start used to `refresh` the sidebar's list, which reads nothing
  // while that list is inside its stale time (5 s), so the count missed the
  // new analysis. Colada reads the age off `Date.now()`, so with the clock
  // stood still the list stays inside it, however slow the run.
  it('lists the started analysis, and counts it in the sidebar', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    onTestFinished(() => {
      vi.useRealTimers()
    })
    storedAnalyses = [{ id: 3, name: 'Integrons of E. coli' }]
    const form = await mountSuspended({
      components: { UApp, InvokeForm, OtherLists },
      template: '<UApp><InvokeForm :workflow-id="1" /><OtherLists /></UApp>',
    })
    const countIn = (list: 'sidebar-count' | 'list-count') => form.find(`[data-testid="${list}"]`).text()
    await vi.waitFor(() => {
      expect(countIn('sidebar-count')).toBe('1')
      expect(countIn('list-count')).toBe('1')
    })

    await submit(form)

    await vi.waitFor(() => expect(requestsMade).toBe(1))
    await vi.waitFor(() => {
      expect(countIn('sidebar-count')).toBe('2')
      expect(countIn('list-count')).toBe('2')
    })
  })

  // #61. `min(1)` measured the name as typed, so a name of only spaces had a
  // length and was sent; the server then refused it (#47) and the reader was
  // told after a round trip, in the server's words, what the `Required`
  // marker says one keystroke earlier for an empty name.
  it('refuses a name of only spaces as it refuses an empty one', async () => {
    const form = await mountForm()

    await form.find('input[name="name"]').setValue('   ')
    await form.find('form').trigger('submit')

    await vi.waitFor(() => {
      expect(form.text()).toContain('Required')
    })
    expect(requestsMade).toBe(0)
  })

  it('sends the name without the spaces around it', async () => {
    const form = await mountForm()

    await form.find('input[name="name"]').setValue('  My analysis  ')
    await form.find('form').trigger('submit')

    await vi.waitFor(() => {
      expect(requestsMade).toBe(1)
    })
    expect(lastBody).toMatchObject({ name: 'My analysis' })
  })

  // The rule is the column's width, `varchar(256)`, and the server accepts
  // exactly 256 (#47); the message used to say "less than 256", which the
  // rule never enforced.
  it('accepts a name of exactly 256 characters', async () => {
    const form = await mountForm()

    await form.find('input[name="name"]').setValue('a'.repeat(256))
    await form.find('form').trigger('submit')

    await vi.waitFor(() => {
      expect(requestsMade).toBe(1)
    })
    expect(lastBody).toMatchObject({ name: 'a'.repeat(256) })
  })

  it('refuses a name of 257 characters, saying how many are allowed', async () => {
    const form = await mountForm()

    await form.find('input[name="name"]').setValue('a'.repeat(257))
    await form.find('form').trigger('submit')

    await vi.waitFor(() => {
      expect(form.text()).toContain('Must be at most 256 characters')
    })
    expect(requestsMade).toBe(0)
  })

  it('tells the reader when Galaxy refuses the submission', async () => {
    refuseWith = 503
    const form = await mountForm()

    await submit(form)

    await vi.waitFor(() => {
      expect(form.text()).toContain('Galaxy is unavailable right now')
    })
    // `UAlert` carries no role of its own, so without this the refusal is
    // silent to a reader using a screen reader
    expect(form.find('[role="alert"]').text()).toContain('Galaxy is unavailable right now')
  })

  it('offers a way back to the login page when the session has gone', async () => {
    refuseWith = 401
    const form = await mountForm()

    await submit(form)

    await vi.waitFor(() => {
      expect(form.text()).toContain('Your session expired')
    })
    // the action has to go somewhere, or the 401 still silently does nothing
    const signIn = form.find('[data-testid="start-analysis-failure-sign-in"]')
    expect(signIn.exists()).toBe(true)
    expect(signIn.attributes('href')).toBe('/login')
  })

  it('does not offer the login page for a refusal the session cannot fix', async () => {
    refuseWith = 404
    const form = await mountForm()

    await submit(form)

    await vi.waitFor(() => {
      expect(form.text()).toContain('That workflow is no longer available')
    })
    expect(form.find('[data-testid="start-analysis-failure-sign-in"]').exists()).toBe(false)
  })

  // #46. #43 made the server name the input a datamap left out, and the form
  // showed the "our side" copy over it. The name arrives before the workflow
  // does, so a reader who submits during that window is the common path here.
  it('shows the reader the input the server said was left out', async () => {
    refuseWith = 400
    refuseMessage = 'No dataset was provided for the input "Input FASTQ"'
    const form = await mountForm()

    await submit(form)

    await vi.waitFor(() => {
      expect(form.find('[role="alert"]').text()).toContain('No dataset was provided for the input "Input FASTQ"')
    })
    // nothing went wrong on our side, and the same submission would be
    // refused the same way, so neither line of the generic copy fits
    expect(form.text()).not.toContain('Something went wrong on our side')
    // the session is fine; offering the login page would send them in a circle
    expect(form.find('[data-testid="start-analysis-failure-sign-in"]').exists()).toBe(false)
  })

  // #25 stopped the server answering 200 with an empty body. The reader is
  // told if it ever does again, rather than meeting the bare `TypeError` the
  // destructure used to throw into a catch that discarded it.
  it('tells the reader when the server answers with no analysis', async () => {
    serveEmptyBody = true
    const form = await mountForm()

    await submit(form)

    await vi.waitFor(() => {
      expect(form.text()).toContain('Could not start the analysis')
    })
  })

  // `login.vue` navigates to whatever this cookie holds and falls back to the
  // default page, so an unset cookie would strand the reader away from the
  // workflow they were starting.
  it('records where to return before sending the reader to sign in', async () => {
    refuseWith = 401
    const form = await mountForm()

    await submit(form)
    await vi.waitFor(() => {
      expect(form.text()).toContain('Your session expired')
    })
    await form.find('[data-testid="start-analysis-failure-sign-in"]').trigger('click')

    expect(document.cookie).toContain('redirect-path')
  })
})

// #39: the selections lived in a ref of their own, so `:state` never carried
// them, `UForm` had nothing to validate, and `required` on those fields was
// decorative. A submission with an unselected input went through, and the
// server prepared a history for a run it could not start.
describe('workflow inputs the reader has to choose', () => {
  it('refuses an input the reader never selected, and sends nothing', async () => {
    workflowInputs = { 0: anInput('Sequence data', 'input-uuid-0') }
    const form = await mountForm()
    await inputFieldOf(form, '0')

    await submit(form)

    await vi.waitFor(() => {
      expect(inputField(form, '0').text()).toContain('Required')
    })
    expect(requestsMade).toBe(0)
  })

  // The field's `name` and the path zod reports its issue at have to be the
  // same string. Asserting only that *some* error appears would pass with the
  // two disagreeing, which is the state #39 found them in: the error would be
  // matched by no field and rendered nowhere.
  it('renders the error against the input it belongs to, not the one the reader chose', async () => {
    workflowInputs = {
      0: anInput('Sequence data', 'input-uuid-0'),
      1: anInput('Reference genome', 'input-uuid-1'),
    }
    const form = await mountForm()
    await inputFieldOf(form, '1')

    await choose(form, '0', DATASETS[0]!)
    await submit(form)

    await vi.waitFor(() => {
      expect(inputField(form, '1').text()).toContain('Required')
    })
    expect(inputField(form, '0').text()).not.toContain('Required')
    expect(requestsMade).toBe(0)
  })

  it('sends each chosen dataset under the step it was chosen for', async () => {
    workflowInputs = {
      0: anInput('Sequence data', 'input-uuid-0'),
      1: anInput('Reference genome', 'input-uuid-1'),
    }
    const form = await mountForm()
    await inputFieldOf(form, '1')

    await choose(form, '0', DATASETS[0]!)
    await choose(form, '1', DATASETS[1]!)
    await submit(form)

    await vi.waitFor(() => {
      expect(requestsMade).toBe(1)
    })
    expect(lastBody).toMatchObject({
      datamap: {
        0: { storage_object_id: 'so-reads' },
        1: { storage_object_id: 'so-genome' },
      },
    })
  })
})

/**
 * #325. A workflow may declare a dataset input optional: Galaxy runs it
 * without one, and the server accepts a datamap that leaves it out.
 */
describe('an optional input', () => {
  function anOptionalInput(label: string, uuid: string): DescribedWorkflowInput {
    return { ...anInput(label, uuid), optional: true }
  }

  /** The `UFormField` an input's picker sits in, found by the name it carries. */
  function formFieldOf(form: Awaited<ReturnType<typeof mountForm>>, stepId: string) {
    const field = form
      .findAllComponents({ name: 'UFormField' })
      .find(candidate => candidate.props('name') === `inputs.${stepId}`)
    if (!field) {
      throw new Error(`no field is rendered for step ${stepId}`)
    }
    return field
  }

  it('says so beside its label, and is not marked required', async () => {
    workflowInputs = {
      0: anInput('Sequence data', 'input-uuid-0'),
      1: anOptionalInput('Extra reads', 'input-uuid-1'),
    }
    const form = await mountForm()
    await inputFieldOf(form, '1')

    expect(formFieldOf(form, '1').props('required')).toBe(false)
    expect(inputField(form, '1').text()).toContain('Optional')
    // the control: a required input is still marked so, and not called optional
    expect(formFieldOf(form, '0').props('required')).toBe(true)
    expect(inputField(form, '0').text()).not.toContain('Optional')
  })

  it('starts the analysis with only the required inputs chosen, leaving it out of the datamap', async () => {
    workflowInputs = {
      0: anInput('Sequence data', 'input-uuid-0'),
      1: anOptionalInput('Extra reads', 'input-uuid-1'),
    }
    const form = await mountForm()
    await inputFieldOf(form, '1')

    await choose(form, '0', DATASETS[0]!)
    await submit(form)

    await vi.waitFor(() => {
      expect(requestsMade).toBe(1)
    })
    expect(lastBody?.datamap).toEqual({ 0: expect.objectContaining({ storage_object_id: 'so-reads' }) })
    expect(inputField(form, '1').text()).not.toContain('Required')
  })

  it('offers to clear its choice, and leaves it out of the datamap once cleared', async () => {
    workflowInputs = {
      0: anInput('Sequence data', 'input-uuid-0'),
      1: anOptionalInput('Extra reads', 'input-uuid-1'),
    }
    const form = await mountForm()
    await inputFieldOf(form, '1')

    expect(pickerOf(form, '1').props('clear')).toBeTruthy()
    expect(pickerOf(form, '0').props('clear')).toBeFalsy()

    await choose(form, '0', DATASETS[0]!)
    await choose(form, '1', DATASETS[1]!)
    await pickerOf(form, '1').findComponent({ name: 'ComboboxRoot' }).setValue(undefined)
    await submit(form)

    await vi.waitFor(() => {
      expect(requestsMade).toBe(1)
    })
    expect(Object.keys(lastBody?.datamap as object)).toEqual(['0'])
  })

  it('sends a dataset the reader chose for it', async () => {
    workflowInputs = {
      0: anInput('Sequence data', 'input-uuid-0'),
      1: anOptionalInput('Extra reads', 'input-uuid-1'),
    }
    const form = await mountForm()
    await inputFieldOf(form, '1')

    await choose(form, '0', DATASETS[0]!)
    await choose(form, '1', DATASETS[1]!)
    await submit(form)

    await vi.waitFor(() => {
      expect(requestsMade).toBe(1)
    })
    expect(lastBody).toMatchObject({
      datamap: {
        0: { storage_object_id: 'so-reads' },
        1: { storage_object_id: 'so-genome' },
      },
    })
  })

  it('offers again, on a copy, the dataset the earlier analysis chose for it', async () => {
    workflowInputs = {
      0: anInput('Sequence data', 'input-uuid-0'),
      1: anOptionalInput('Extra reads', 'input-uuid-1'),
    }
    storedDatamap = { 0: DATASETS[0]!, 1: DATASETS[1]! }
    const form = await mountForm({ analysisId: 13 })
    await inputFieldOf(form, '1')

    await form.find('form').trigger('submit')

    await vi.waitFor(() => {
      expect(requestsMade).toBe(1)
    })
    expect(lastBody).toMatchObject({
      datamap: {
        0: { storage_object_id: 'so-reads' },
        1: { storage_object_id: 'so-genome' },
      },
    })
  })
})

/**
 * #324. A Workflow parameter is a value the workflow asks for at start: the
 * form gives it a field beside the inputs, refuses a required one left empty
 * on that field, and sends its value in `parameters` as `{ input: <value> }`,
 * never in the datamap.
 */
describe('a workflow parameter', () => {
  function aWorkflowParameter(over: Partial<DescribedWorkflowParameter> = {}): DescribedWorkflowParameter {
    return { label: 'Minimum length', uuid: 'parameter-uuid-1', type: 'integer', optional: false, default: null, restrictions: null, ...over }
  }

  /** The field a Workflow parameter's widget and its error are rendered in. */
  function parameterField(form: Awaited<ReturnType<typeof mountForm>>, stepId: string) {
    return form.find(`[data-testid="workflow-parameter-${stepId}"]`)
  }

  /** The widget a Workflow parameter is edited with, once it is on the page. */
  async function parameterWidget(form: Awaited<ReturnType<typeof mountForm>>, stepId: string, widget: string) {
    return vi.waitFor(() => {
      const found = form
        .findAllComponents({ name: widget })
        .find(candidate => candidate.props('name') === `workflow-parameter-${stepId}`)
      expect(found, `a ${widget} is rendered for step ${stepId}`).toBeDefined()
      return found!
    })
  }

  it('starts a workflow with one input and one workflow parameter, sending the value as a parameter', async () => {
    workflowInputs = { 0: anInput('Sequence data', 'input-uuid-0') }
    workflowParameters = { 1: aWorkflowParameter() }
    const form = await mountForm()
    await inputFieldOf(form, '0')

    await choose(form, '0', DATASETS[0]!)
    const widget = await parameterWidget(form, '1', 'GalaxyIntegerToolParameter')
    widget.vm.$emit('update:modelValue', 5)
    await nextTick()
    await submit(form)

    await vi.waitFor(() => {
      expect(requestsMade).toBe(1)
    })
    expect(Object.keys(lastBody?.datamap as object)).toEqual(['0'])
    expect(lastBody?.parameters).toMatchObject({ 1: { input: 5 } })
  })

  it('refuses a required one left empty, on its own field, and sends nothing', async () => {
    workflowParameters = { 1: aWorkflowParameter() }
    const form = await mountForm()
    await parameterWidget(form, '1', 'GalaxyIntegerToolParameter')

    await submit(form)

    await vi.waitFor(() => {
      expect(parameterField(form, '1').text()).toContain('Required')
    })
    expect(requestsMade).toBe(0)
  })

  it('fills in the default the workflow saved, and sends it', async () => {
    workflowParameters = { 1: aWorkflowParameter({ type: 'text', default: 'GRCh38', label: 'Genome' }) }
    const form = await mountForm()
    const widget = await parameterWidget(form, '1', 'GalaxyTextToolParameter')

    expect(widget.props('modelValue')).toBe('GRCh38')
    await submit(form)

    await vi.waitFor(() => {
      expect(requestsMade).toBe(1)
    })
    expect(lastBody?.parameters).toMatchObject({ 1: { input: 'GRCh38' } })
  })

  it('leaves an optional one left empty out of the parameters, and says it is optional', async () => {
    workflowParameters = { 1: aWorkflowParameter({ type: 'text', optional: true, label: 'Comment' }) }
    const form = await mountForm()
    await parameterWidget(form, '1', 'GalaxyTextToolParameter')

    expect(parameterField(form, '1').text()).toContain('Optional')
    await submit(form)

    await vi.waitFor(() => {
      expect(requestsMade).toBe(1)
    })
    expect(lastBody?.parameters).not.toHaveProperty('1')
  })

  it('sends a boolean and a float as the values they are, not their spellings', async () => {
    workflowParameters = {
      1: aWorkflowParameter({ type: 'boolean', label: 'Strict' }),
      2: aWorkflowParameter({ type: 'float', label: 'Threshold', uuid: 'parameter-uuid-2' }),
    }
    const form = await mountForm()
    ;(await parameterWidget(form, '1', 'GalaxyBooleanToolParameter')).vm.$emit('update:modelValue', 'false')
    ;(await parameterWidget(form, '2', 'GalaxyFloatToolParameter')).vm.$emit('update:modelValue', '0.25')
    await nextTick()
    await submit(form)

    await vi.waitFor(() => {
      expect(requestsMade).toBe(1)
    })
    expect(lastBody?.parameters).toMatchObject({ 1: { input: false }, 2: { input: 0.25 } })
  })

  it('offers the values a text one is restricted to, as a select', async () => {
    workflowParameters = {
      1: aWorkflowParameter({
        type: 'text',
        label: 'Genome',
        restrictions: [{ value: 'hg38', label: 'Human (hg38)' }, { value: 'mm10', label: 'Mouse (mm10)' }],
      }),
    }
    const form = await mountForm()
    const widget = await parameterWidget(form, '1', 'GalaxySelectToolParameter')

    expect(widget.props('options')).toEqual([['Human (hg38)', 'hg38', false], ['Mouse (mm10)', 'mm10', false]])
    widget.vm.$emit('update:modelValue', 'mm10')
    await nextTick()
    await submit(form)

    await vi.waitFor(() => {
      expect(requestsMade).toBe(1)
    })
    expect(lastBody?.parameters).toMatchObject({ 1: { input: 'mm10' } })
  })

  // Q8: a required one is refused empty, a default only fills it in first.
  it('refuses a required one with a default once the reader empties it', async () => {
    workflowParameters = { 1: aWorkflowParameter({ type: 'text', default: 'GRCh38', label: 'Genome' }) }
    const form = await mountForm()
    const widget = await parameterWidget(form, '1', 'GalaxyTextToolParameter')

    widget.vm.$emit('update:modelValue', '')
    await nextTick()
    await submit(form)

    await vi.waitFor(() => {
      expect(parameterField(form, '1').text()).toContain('Required')
    })
    expect(requestsMade).toBe(0)
  })

  it('leaves an optional boolean out until the reader sets it, and opens a required one off', async () => {
    workflowParameters = {
      1: aWorkflowParameter({ type: 'boolean', optional: true, label: 'Verbose' }),
      2: aWorkflowParameter({ type: 'boolean', label: 'Strict', uuid: 'parameter-uuid-2' }),
    }
    const form = await mountForm()
    await parameterWidget(form, '1', 'GalaxyBooleanToolParameter')
    await submit(form)

    await vi.waitFor(() => {
      expect(requestsMade).toBe(1)
    })
    expect(lastBody?.parameters).not.toHaveProperty('1')
    expect(lastBody?.parameters).toMatchObject({ 2: { input: false } })
  })

  // R10 of !326: a rerun keeps the value the earlier analysis ran with.
  it('opens a copy on the value its analysis was given, over the default, and sends it', async () => {
    workflowParameters = { 1: aWorkflowParameter({ type: 'text', default: 'hg38', label: 'Genome' }) }
    storedParameters = { 1: { input: 'mm10' } }
    const form = await mountForm({ analysisId: 13 })
    const widget = await parameterWidget(form, '1', 'GalaxyTextToolParameter')

    await vi.waitFor(() => {
      expect(widget.props('modelValue')).toBe('mm10')
    })
    await form.find('form').trigger('submit')

    await vi.waitFor(() => {
      expect(requestsMade).toBe(1)
    })
    expect(lastBody?.parameters).toMatchObject({ 1: { input: 'mm10' } })
  })

  it('opens on the default, on a copy whose analysis was given no value for it', async () => {
    workflowParameters = { 1: aWorkflowParameter({ type: 'text', default: 'GRCh38', label: 'Genome' }) }
    storedParameters = {}
    const form = await mountForm({ analysisId: 13 })
    const widget = await parameterWidget(form, '1', 'GalaxyTextToolParameter')

    await vi.waitFor(() => {
      expect(widget.props('modelValue')).toBe('GRCh38')
    })
  })

  // R5 of !326: every type says it, not only the text widget, which says it once.
  it('says "Optional" beside an optional one of every type, and marks a required one', async () => {
    workflowParameters = {
      1: aWorkflowParameter({ type: 'integer', optional: true, label: 'Minimum length' }),
      2: aWorkflowParameter({ type: 'float', optional: true, label: 'Threshold', uuid: 'parameter-uuid-2' }),
      3: aWorkflowParameter({ type: 'boolean', optional: true, label: 'Verbose', uuid: 'parameter-uuid-3' }),
      4: aWorkflowParameter({ type: 'text', optional: true, label: 'Comment', uuid: 'parameter-uuid-4' }),
      5: aWorkflowParameter({ type: 'integer', label: 'Seed', uuid: 'parameter-uuid-5' }),
      // R12: a restricted one is a select, which says it on its own field
      6: aWorkflowParameter({
        type: 'text',
        optional: true,
        label: 'Genome',
        uuid: 'parameter-uuid-6',
        restrictions: [{ value: 'hg38', label: 'Human' }],
      }),
    }
    const form = await mountForm()
    await parameterWidget(form, '5', 'GalaxyIntegerToolParameter')

    for (const stepId of ['1', '2', '3', '4', '6']) {
      expect(parameterField(form, stepId).text(), `step ${stepId}`).toContain('Optional')
    }
    // said once, though the text widget could say it too
    expect(parameterField(form, '4').text().match(/Optional/g)).toHaveLength(1)
    const required = form
      .findAllComponents({ name: 'UFormField' })
      .find(candidate => candidate.props('name') === 'workflowParameters.5')
    expect(required?.props('required')).toBe(true)
    expect(parameterField(form, '5').text()).not.toContain('Optional')
    expect(parameterField(form, '5').text()).toContain('Seed')
  })

  /** One of each kind of field, and what the control in it is. */
  const RESTRICTIONS = [{ value: 'hg38', label: 'Human (hg38)' }, { value: 'mm10', label: 'Mouse (mm10)' }]
  const EVERY_KIND = [
    { stepId: '1', parameter: aWorkflowParameter({ type: 'integer', label: 'Minimum length' }), control: 'input[role="spinbutton"]' },
    { stepId: '2', parameter: aWorkflowParameter({ type: 'float', label: 'Threshold', uuid: 'parameter-uuid-2' }), control: 'input[type="number"]' },
    { stepId: '3', parameter: aWorkflowParameter({ type: 'boolean', label: 'Strict', uuid: 'parameter-uuid-3' }), control: 'button[role="switch"]' },
    { stepId: '4', parameter: aWorkflowParameter({ type: 'text', label: 'Comment', uuid: 'parameter-uuid-4' }), control: 'input[type="text"]' },
    { stepId: '5', parameter: aWorkflowParameter({ type: 'text', label: 'Genome', uuid: 'parameter-uuid-5', restrictions: RESTRICTIONS }), control: 'button[aria-haspopup="listbox"]' },
  ]

  // R9 of !326: a label on a field around the widget's own field named an id
  // no element had, so the control had no accessible name.
  it('ties the label of every type to its control', async () => {
    workflowParameters = Object.fromEntries(EVERY_KIND.map(({ stepId, parameter }) => [stepId, parameter]))
    const form = await mountForm()
    await parameterWidget(form, '5', 'GalaxySelectToolParameter')

    for (const { stepId, parameter, control } of EVERY_KIND) {
      const field = parameterField(form, stepId)
      const labels = field.findAll('label')
      expect(labels, `step ${stepId}`).toHaveLength(1)
      expect(labels[0]!.text(), `step ${stepId}`).toContain(parameter.label)
      const named = field.element.querySelector(`[id="${labels[0]!.attributes('for')}"]`)
      expect(named, `step ${stepId}: the element the label names`).not.toBeNull()
      expect(named!.matches(control), `step ${stepId}: ${named!.outerHTML}`).toBe(true)
    }
  })

  // R9 of !326: the error rendered under the field, but the control inside
  // the widget's own field was not marked invalid, as a dataset picker is.
  it('marks the control of a required one left empty invalid, described by its error', async () => {
    // A required boolean opens off, so it is never empty.
    const empty = EVERY_KIND.filter(({ parameter }) => parameter.type !== 'boolean')
    workflowParameters = Object.fromEntries(empty.map(({ stepId, parameter }) => [stepId, parameter]))
    const form = await mountForm()
    await parameterWidget(form, '5', 'GalaxySelectToolParameter')

    await submit(form)

    for (const { stepId, control } of empty) {
      await vi.waitFor(() => {
        expect(parameterField(form, stepId).text(), `step ${stepId}`).toContain('Required')
      })
      const box = parameterField(form, stepId).get(control)
      expect(box.attributes('aria-invalid'), `step ${stepId}`).toBe('true')
      const described = (box.attributes('aria-describedby') ?? '')
        .split(' ')
        .map(id => parameterField(form, stepId).element.querySelector(`[id="${id}"]`)?.textContent?.trim())
      expect(described, `step ${stepId}`).toContain('Required')
    }
    expect(requestsMade).toBe(0)
  })

  // R4 of !326: text the float box hands back that is not a number is sent
  // as typed, for Galaxy to refuse, not as a `NaN` JSON turns into `null`.
  it('sends text a float box hands back that is not a number as typed', async () => {
    workflowParameters = { 1: aWorkflowParameter({ type: 'float', label: 'Threshold' }) }
    const form = await mountForm()
    ;(await parameterWidget(form, '1', 'GalaxyFloatToolParameter')).vm.$emit('update:modelValue', '1e')
    await nextTick()
    await submit(form)

    await vi.waitFor(() => {
      expect(requestsMade).toBe(1)
    })
    expect(lastBody?.parameters).toMatchObject({ 1: { input: '1e' } })
  })

  it('offers again, on a copy, the value the earlier analysis was given, and sends it once', async () => {
    workflowParameters = { 1: aWorkflowParameter() }
    storedParameters = { 1: { input: 7 } }
    const form = await mountForm({ analysisId: 13 })
    const widget = await parameterWidget(form, '1', 'GalaxyIntegerToolParameter')

    expect(widget.props('modelValue')).toBe(7)
    await form.find('form').trigger('submit')

    await vi.waitFor(() => {
      expect(requestsMade).toBe(1)
    })
    expect(lastBody?.parameters).toMatchObject({ 1: { input: 7 } })
  })

  it('sends nothing for an optional one a copy had a value for, once it is cleared', async () => {
    workflowParameters = { 1: aWorkflowParameter({ type: 'text', optional: true, label: 'Comment' }) }
    storedParameters = { 1: { input: 'first run' } }
    const form = await mountForm({ analysisId: 13 })
    const widget = await parameterWidget(form, '1', 'GalaxyTextToolParameter')

    widget.vm.$emit('update:modelValue', '')
    await nextTick()
    await form.find('form').trigger('submit')

    await vi.waitFor(() => {
      expect(requestsMade).toBe(1)
    })
    expect(lastBody?.parameters).not.toHaveProperty('1')
  })

  // R6 on !326: the select offers only the restrictions, so without a clear a
  // value, once there, could never be taken back to none (Q8).
  it('offers to clear a restricted optional one, and sends nothing for it once cleared', async () => {
    workflowParameters = {
      1: aWorkflowParameter({
        type: 'text',
        optional: true,
        label: 'Genome',
        restrictions: [{ value: 'hg38', label: 'Human (hg38)' }, { value: 'mm10', label: 'Mouse (mm10)' }],
      }),
    }
    storedParameters = { 1: { input: 'mm10' } }
    const form = await mountForm({ analysisId: 13 })
    const widget = await parameterWidget(form, '1', 'GalaxySelectToolParameter')
    await vi.waitFor(() => {
      expect(widget.props('modelValue')).toBe('mm10')
    })

    await parameterField(form, '1').get('[data-slot="trailingClear"]').trigger('click')
    await nextTick()
    await form.find('form').trigger('submit')

    await vi.waitFor(() => {
      expect(requestsMade).toBe(1)
    })
    expect(lastBody?.parameters).not.toHaveProperty('1')
  })

  it('offers no clear for a restricted required one', async () => {
    const restrictions = [{ value: 'hg38', label: 'Human (hg38)' }, { value: 'mm10', label: 'Mouse (mm10)' }]
    workflowParameters = {
      1: aWorkflowParameter({ type: 'text', label: 'Genome', default: 'hg38', restrictions }),
      2: aWorkflowParameter({ type: 'text', optional: true, label: 'Other genome', default: 'hg38', restrictions, uuid: 'parameter-uuid-2' }),
    }
    const form = await mountForm()
    await parameterWidget(form, '1', 'GalaxySelectToolParameter')
    await parameterWidget(form, '2', 'GalaxySelectToolParameter')

    // the control: the optional one, holding a value as well, offers it
    expect(parameterField(form, '2').find('[data-slot="trailingClear"]').exists()).toBe(true)
    expect(parameterField(form, '1').find('[data-slot="trailingClear"]').exists()).toBe(false)
  })
})

// #44: the picker offered **Create "…"** for any text typed, and clicking it
// did nothing: `USelectMenu` only emits `create`, and nothing here listened.
// The picker chooses among datasets already uploaded, so it offers nothing
// but those. Asserted on the options a reader is shown, not on the prop that
// used to produce the dead one.
describe('the dataset picker', () => {
  it('offers the datasets that match what the reader typed, and no action', async () => {
    workflowInputs = { 0: anInput('Sequence data', 'input-uuid-0') }
    const form = await mountForm()
    await inputFieldOf(form, '0')

    const offered = await offeredAfterTyping(form, '0', 'reads')

    // the typed text reached the list: without this, an empty menu would pass
    expect(offered).toContain('reads.fastq')
    expect(offered.filter(option => option.startsWith('Create'))).toEqual([])
  })
})

// Copying an analysis seeds the same form state a selection writes to, so a
// stored datamap that no longer covers the workflow's inputs is refused the
// same way an untouched picker is, rather than re-running with a gap in it.
describe('an analysis copied from an earlier one', () => {
  it('sends the selections it was stored with', async () => {
    workflowInputs = {
      0: anInput('Sequence data', 'input-uuid-0'),
      1: anInput('Reference genome', 'input-uuid-1'),
    }
    storedDatamap = { 0: DATASETS[0]!, 1: DATASETS[1]! }
    const form = await mountForm({ analysisId: 11 })
    await inputFieldOf(form, '1')

    await form.find('form').trigger('submit')

    await vi.waitFor(() => {
      expect(requestsMade).toBe(1)
    })
    expect(lastBody).toMatchObject({
      name: 'Copy of First run',
      datamap: {
        0: { storage_object_id: 'so-reads' },
        1: { storage_object_id: 'so-genome' },
      },
    })
  })

  it('is refused on the input its stored datamap does not cover', async () => {
    workflowInputs = {
      0: anInput('Sequence data', 'input-uuid-0'),
      1: anInput('Reference genome', 'input-uuid-1'),
    }
    storedDatamap = { 0: DATASETS[0]! }
    const form = await mountForm({ analysisId: 12 })
    await inputFieldOf(form, '1')

    await form.find('form').trigger('submit')

    await vi.waitFor(() => {
      expect(inputField(form, '1').text()).toContain('Required')
    })
    expect(requestsMade).toBe(0)
  })
})

describe('the parameters a workflow\'s tool steps offer', () => {
  // #83. `galaxyWorkflowStepProps` reset its map to empty inside the loop it
  // filled, so each pass discarded the one before and only the last tool step
  // kept an entry. Every earlier step's panel then rendered nothing, with no
  // error and nothing on screen to say a parameter had gone missing — which
  // is why this asserts on the first step's panel, not on a count.
  it('are offered for every tool step, not only the last', async () => {
    workflowSteps = { 0: aToolStep(0, TOOL_A), 1: aToolStep(1, TOOL_B) }
    const form = await mountForm()
    await toolStepsReady(form, [TOOL_A, TOOL_B])

    expect(await parametersShownFor(form, TOOL_A)).toContain(TOOL_A.parameterLabel)
    expect(await parametersShownFor(form, TOOL_B)).toContain(TOOL_B.parameterLabel)
  })

  // The case that passed throughout, kept so the fix cannot be traded for one
  // that keeps only the first entry instead of only the last.
  it('are offered for the only tool step of a one-step workflow', async () => {
    workflowSteps = { 0: aToolStep(0, TOOL_A) }
    const form = await mountForm()
    await toolStepsReady(form, [TOOL_A])

    expect(await parametersShownFor(form, TOOL_A)).toContain(TOOL_A.parameterLabel)
  })
})

/**
 * #100. A workflow may pin the **same tool at two versions**, and each step
 * must be offered the parameters of the version *that step* pins.
 *
 * The two tools below share one `tool_id` on purpose. A toolshed guid
 * carries its version inside the id — `…/seqtk_seq/1.3` and `…/seqtk_seq/1.4`
 * are two different strings — so the one kind of tool whose id really is the
 * same at two versions is a **built-in**: `Cut1`, `__BUILD_LIST__`,
 * `Grep1`. That is what this pins.
 *
 * Before the fix the composable dropped the version from the endpoint's own
 * key on the way past, so both definitions landed under `Cut1` and the last
 * one read won. The step on 1.0.2 was then offered 1.1.0's parameter list
 * bound to 1.0.2's saved values: a parameter 1.0.2 does not have rendered
 * and submitted, and one it does have dropped.
 */
describe('a workflow pinning one tool at two versions', () => {
  const CUT_OLD: AToolStep = {
    id: 'Cut1',
    version: '1.0.2',
    name: 'Cut1',
    description: 'Cut columns from a table',
    parameter: 'columnList',
    parameterLabel: 'Cut columns',
    sharedParameter: { name: 'delimiter', label: 'Delimited by a tab' },
  }

  const CUT_NEW: AToolStep = {
    ...CUT_OLD,
    version: '1.1.0',
    // A parameter 1.0.2 does not have, and a different reading of the one
    // both versions do have: the two ways a step can be handed the wrong
    // version's form.
    parameter: 'header_lines',
    parameterLabel: 'Header lines to keep',
    sharedParameter: { name: 'delimiter', label: 'Delimited by anything' },
  }

  beforeEach(() => {
    servedTools = [CUT_OLD, CUT_NEW]
    workflowSteps = { 1: aToolStep(1, CUT_OLD), 2: aToolStep(2, CUT_NEW) }
  })

  it('offers each step the parameters of the version that step pins', async () => {
    const form = await mountForm()
    await toolStepsReady(form, [CUT_OLD, CUT_NEW])

    // Asserted separately, panel by panel: the failure this replaces was one
    // step being handed its neighbour's parameter list, which only shows up
    // when each panel is read on its own.
    const older = await parametersShownFor(form, CUT_OLD)
    expect(older, 'the step pinned to 1.0.2 offers 1.0.2\'s parameter').toContain(CUT_OLD.parameterLabel)
    expect(older, 'and not 1.1.0\'s').not.toContain(CUT_NEW.parameterLabel)

    const newer = await parametersShownFor(form, CUT_NEW)
    expect(newer, 'the step pinned to 1.1.0 offers 1.1.0\'s parameter').toContain(CUT_NEW.parameterLabel)
    expect(newer, 'and not 1.0.2\'s').not.toContain(CUT_OLD.parameterLabel)
  })

  it('reads a parameter both versions declare as its own version declares it', async () => {
    // The commoner shape, and the one a disjoint parameter set cannot show:
    // two versions usually differ in what a shared parameter *is* — its
    // label, its bounds, which widget renders it — rather than in which
    // parameters exist. Keyed by bare id both steps were handed the last
    // definition read, so both rendered the same version's reading of it.
    const form = await mountForm()
    await toolStepsReady(form, [CUT_OLD, CUT_NEW])

    expect(await parametersShownFor(form, CUT_OLD)).toContain(CUT_OLD.sharedParameter!.label)
    expect(await parametersShownFor(form, CUT_NEW)).toContain(CUT_NEW.sharedParameter!.label)
  })
})

/**
 * #87. Galaxy refuses to run a revision whose tools are not installed at the
 * versions it pins, so the form says so before the reader fills anything in.
 * Q10 applied honestly splits the verdicts: only what would refuse the
 * submission refuses it here.
 */
describe('a revision whose tools Galaxy cannot serve', () => {
  /** Open the accordion panel of the step running `tool` and answer with its root element. */
  async function panelOf(form: Awaited<ReturnType<typeof mountForm>>, tool: AToolStep) {
    const trigger = await vi.waitFor(() => {
      const found = form.findAll('button').find(candidate => candidate.text().includes(tool.name))
      expect(found, `the step running ${tool.name} is listed`).toBeDefined()
      return found!
    })
    await trigger.trigger('click')
    const panelId = trigger.attributes('aria-controls')
    return vi.waitFor(() => {
      const element = form.element.querySelector(`[id="${panelId}"]`)
      expect(element, `the step running ${tool.name} opened its panel`).not.toBeNull()
      return element!
    })
  }

  it('names the tools that would refuse the submission, and refuses it', async () => {
    workflowSteps = { 2: aToolStep(2, TOOL_A), 3: aToolStep(3, TOOL_B) }
    unavailableTools = [
      { toolId: TOOL_A.id, toolVersion: TOOL_A.version, reason: 'not_installed' },
      { toolId: TOOL_B.id, toolVersion: TOOL_B.version, reason: 'version_mismatch', servedVersion: '3.0' },
    ]
    const form = await mountForm()

    const alert = await vi.waitFor(() => {
      const found = form.find('[data-testid="blocking-tools"]')
      expect(found.exists(), 'the form marked the revision as unrunnable').toBe(true)
      return found
    })
    expect(alert.text()).toContain(TOOL_A.id)
    expect(alert.text()).toContain('is not installed')
    expect(alert.text()).toContain('is installed only at 3.0')
    expect(form.find('button[type="submit"]').attributes('disabled')).toBeDefined()

    // Submitted through the form rather than the button, so the refusal
    // being real is what this reads, not the button being disabled.
    await submit(form)
    await nextTick()

    expect(requestsMade).toBe(0)
  })

  it('does not refuse the submission for a tool that is merely unreachable', async () => {
    // Galaxy may be well again by the time the reader submits, and the
    // values that go up come from the workflow's saved parameters rather
    // than from the tool definition, so nothing here would submit wrong.
    workflowSteps = { 2: aToolStep(2, TOOL_A) }
    unavailableTools = [{ toolId: TOOL_A.id, toolVersion: TOOL_A.version, reason: 'unreachable' }]
    const form = await mountForm()
    await vi.waitFor(() => {
      expect(form.text()).toContain(TOOL_A.name)
    })

    expect(form.find('[data-testid="blocking-tools"]').exists()).toBe(false)
    await submit(form)

    await vi.waitFor(() => {
      expect(requestsMade).toBe(1)
    })
  })

  it('renders an unreachable tool\'s step un-editable, with the reason and a retry that picks it up', async () => {
    workflowSteps = { 2: aToolStep(2, TOOL_A) }
    unavailableTools = [{ toolId: TOOL_A.id, toolVersion: TOOL_A.version, reason: 'unreachable' }]
    const form = await mountForm()

    const panel = await panelOf(form, TOOL_A)
    await vi.waitFor(() => {
      expect(panel.textContent, 'the step says why it cannot be edited').toContain('could not be read from Galaxy')
    })
    // An empty panel is what #96 is about: a tool that failed must never
    // look like a tool that loaded with no parameters.
    expect(panel.textContent).not.toContain(TOOL_A.parameterLabel)

    unavailableTools = []
    await form.find('[data-testid="retry-workflow-description"]').trigger('click')

    await vi.waitFor(() => {
      expect(descriptionsServed, 'the retry asked Galaxy again').toBe(2)
      expect(panel.textContent, 'the step is editable again').toContain(TOOL_A.parameterLabel)
    })
  })
})

/**
 * #87. One request per revision, shared through Pinia Colada. The old pair
 * of composables used raw `$fetch`, so every mount refetched the workflow
 * and every one of its tools.
 */
describe('a revision described a second time', () => {
  it('is served from the cache rather than fetched again', async () => {
    workflowSteps = { 2: aToolStep(2, TOOL_A) }
    const first = await mountForm()
    await toolStepsReady(first, [TOOL_A])
    expect(descriptionsServed).toBe(1)

    const second = await mountForm()
    await toolStepsReady(second, [TOOL_A])

    expect(descriptionsServed).toBe(1)
  })
})

/**
 * #87. One shared, never-expiring Colada entry is the point of the
 * refactor, and it is also the new hazard: whatever the form hands a widget
 * to write into must not be the cached description itself. The pair of
 * composables this replaced re-fetched per mount, so nothing they leaked
 * outlived one screen.
 */
describe('the cached description and what the reader edits', () => {
  /**
   * The widget rendered for `tool`'s one parameter, found inside the step's
   * own panel. `UUInputNumber` carries no `name`, so the widget is reached
   * through the component `Step.vue` binds its `v-model` to — which is the
   * binding under test.
   */
  /**
   * Open the panel of the step running `tool`. `UAccordion` is single-open
   * and Reka unmounts a collapsed panel, so only one step's contents exist
   * at a time.
   */
  async function openStep(form: Awaited<ReturnType<typeof mountForm>>, tool: AToolStep) {
    const trigger = await vi.waitFor(() => {
      const found = form.findAll('button').find(candidate => candidate.text().includes(tool.name))
      expect(found, `the step running ${tool.name} is listed`).toBeDefined()
      return found!
    })
    if (trigger.attributes('aria-expanded') !== 'true') {
      await trigger.trigger('click')
    }
  }

  async function widgetFor(form: Awaited<ReturnType<typeof mountForm>>, tool: AToolStep) {
    await openStep(form, tool)
    return vi.waitFor(() => {
      const found = form
        .findAllComponents({ name: 'GalaxyIntegerToolParameter' })
        .find(widget => widget.props('name') === tool.parameter)
      expect(found, `the widget for ${tool.parameter} is rendered`).toBeDefined()
      return found!
    })
  }

  /** Type a value into it, the way the widget's own `v-model` writes back. */
  async function edit(widget: Awaited<ReturnType<typeof widgetFor>>, value: number) {
    // A number: reka-ui's `NumberField` parses the box into one, and the
    // widget's emit carries it on (#112).
    widget.vm.$emit('update:modelValue', value)
    await nextTick()
  }

  it('does not write the reader\'s edit back into the cache', async () => {
    workflowSteps = { 2: aToolStep(2, TOOL_A) }
    const first = await mountForm()
    await edit(await widgetFor(first, TOOL_A), 30)

    // Mounted again, as navigating away and back does. The cached answer is
    // served — no second request — so if the edit reached it, it is now the
    // revision's "saved" value for every reader of this revision.
    const second = await mountForm()
    const widget = await widgetFor(second, TOOL_A)

    expect(descriptionsServed, 'the second mount was served from the cache').toBe(1)
    expect(widget.props('modelValue')).toBe('10')
  })

  it('keeps the reader\'s edits when the description is refetched', async () => {
    // The retry beside an unavailable step refetches, which rebuilds the
    // parameter model. Re-seeding from it would silently discard everything
    // typed so far — and a pinned revision is immutable, so there is nothing
    // new to seed from anyway.
    workflowSteps = { 2: aToolStep(2, TOOL_A), 3: aToolStep(3, TOOL_B) }
    unavailableTools = [{ toolId: TOOL_B.id, toolVersion: TOOL_B.version, reason: 'unreachable' }]
    const form = await mountForm()
    await edit(await widgetFor(form, TOOL_A), 30)

    unavailableTools = []
    // The retry lives in the unavailable step's own panel, and opening that
    // collapses the one just edited — which is the shape of the loss: the
    // edit is no longer on screen when the refetch lands.
    await openStep(form, TOOL_B)
    await form.find('[data-testid="retry-workflow-description"]').trigger('click')

    // Waited for through the *rendered* consequence of the new description
    // rather than through the request count: the reseed this guards against
    // happens after the response lands, so asserting any earlier passes
    // whether or not the seeding was fixed.
    await vi.waitFor(() => {
      expect(descriptionsServed).toBe(2)
      expect(form.find('[data-testid="step-unavailable-3"]').exists(), 'step 3 became editable').toBe(false)
    })
    await nextTick()

    // The edit as the widget wrote it — a number, reka-ui's parse of the
    // box (#112).
    expect((await widgetFor(form, TOOL_A)).props('modelValue')).toBe(30)
  })
})

/**
 * #87. A description that never arrived leaves the form with no inputs and
 * no steps — the same shape as a workflow that declares none. The pair of
 * composables this replaced threw, which at least reached the error
 * boundary; a Colada query reports the failure instead, and something has
 * to read it.
 */
describe('a workflow the server could not describe', () => {
  it('says so, refuses to submit, and offers the only retry there is', async () => {
    describeWith = 503
    const form = await mountForm()

    const alert = await vi.waitFor(() => {
      const found = form.find('[data-testid="workflow-description-error"]')
      expect(found.exists(), 'the failure is on screen').toBe(true)
      return found
    })
    expect(alert.text()).toContain('could not be read')
    expect(form.find('button[type="submit"]').attributes('disabled')).toBeDefined()

    // Through the form, so what is read is the refusal and not the button.
    await submit(form)
    await nextTick()
    expect(requestsMade).toBe(0)

    // The per-step retry cannot serve here: there are no steps to render it in.
    describeWith = null
    await form.find('[data-testid="retry-workflow-description"]').trigger('click')
    await vi.waitFor(() => {
      expect(form.find('[data-testid="workflow-description-error"]').exists()).toBe(false)
    })
    expect(form.find('button[type="submit"]').attributes('disabled')).toBeUndefined()
  })
})

/**
 * #326. Without its row the form knows neither the workflow's Galaxy id nor
 * the revision, so the description is never asked for and the form looked
 * like a workflow with no inputs and no steps, with Run enabled: a start
 * with an empty datamap then met Galaxy's refusal.
 */
describe('a workflow whose row could not be read', () => {
  it('says the workflow could not be read, refuses to submit, and recovers on retry', async () => {
    workflowRowUnavailable = true
    workflowInputs = { 0: anInput('Sequence data', 'input-uuid-0') }
    const form = await mountForm({ view: 'graph' })

    const alert = await vi.waitFor(() => {
      const found = form.find('[data-testid="workflow-description-error"]')
      expect(found.exists(), 'the failure is on screen').toBe(true)
      return found
    })
    expect(alert.attributes('role')).toBe('alert')
    expect(alert.text()).toContain('could not be read')
    expect(form.find('button[type="submit"]').attributes('disabled')).toBeDefined()

    // Through the form, so what is read is the refusal and not the button.
    await submit(form)
    await nextTick()
    expect(requestsMade).toBe(0)
    expect(descriptionsServed, 'nothing to describe without the row').toBe(0)
    expect(loggedWarnings).toContainEqual(expect.objectContaining({ action: 'workflow:row_failed', workflowId: 1 }))

    workflowRowUnavailable = false
    await form.find('[data-testid="retry-workflow-description"]').trigger('click')
    await vi.waitFor(() => {
      expect(form.find('[data-testid="workflow-description-error"]').exists()).toBe(false)
    })
    await showParametersAs(form, 'list')
    await inputFieldOf(form, '0')
    expect(form.find('button[type="submit"]').attributes('disabled')).toBeUndefined()
  })
})

/**
 * #326. A copy whose analysis could not be read was a fresh start in
 * disguise: an empty name and the workflow's saved parameters rather than
 * the ones the analysis ran with.
 */
describe('an analysis to copy that could not be read', () => {
  it('says so, refuses to submit the half-seeded form, and seeds the copy on retry', async () => {
    copiedAnalysisUnavailable = true
    const form = await mountForm({ analysisId: 7 })

    const alert = await vi.waitFor(() => {
      const found = form.find('[data-testid="copied-analysis-error"]')
      expect(found.exists(), 'the failure is on screen').toBe(true)
      return found
    })
    expect(alert.attributes('role')).toBe('alert')
    expect(alert.text()).toContain('could not be read')
    // The positive control: the workflow itself was read, so this is the copy's refusal alone.
    await vi.waitFor(() => expect(descriptionsServed).toBe(1))
    expect(form.find('[data-testid="workflow-description-error"]').exists()).toBe(false)
    expect(form.find('button[type="submit"]').attributes('disabled')).toBeDefined()
    expect(loggedWarnings).toContainEqual(expect.objectContaining({ action: 'analysis:copy_failed', analysisId: 7 }))

    await submit(form)
    await nextTick()
    expect(requestsMade).toBe(0)

    copiedAnalysisUnavailable = false
    await form.find('[data-testid="retry-copied-analysis"]').trigger('click')
    await vi.waitFor(() => {
      expect(form.find('[data-testid="copied-analysis-error"]').exists()).toBe(false)
      expect((form.find('input[name="name"]').element as HTMLInputElement).value).toBe('Copy of First run')
    })
    expect(form.find('button[type="submit"]').attributes('disabled')).toBeUndefined()
  })

  // Until the copy arrives, the form holds no name and the workflow's saved
  // values: a start sent then would be a fresh one, not the copy the reader
  // asked for. Run waits for it, busy, and Enter is refused.
  it('refuses to submit while the analysis to copy is still on its way', async () => {
    let release!: () => void
    copyHeld = new Promise((resolve) => {
      release = resolve
    })
    const form = await mountForm({ analysisId: 7 })
    // The positive control: the workflow itself was read, so the copy alone holds Run.
    await vi.waitFor(() => expect(descriptionsServed).toBe(1))
    const run = () => form.findAllComponents({ name: 'UButton' }).find(button => button.props('type') === 'submit')!
    expect(form.find('button[type="submit"]').attributes('disabled')).toBeDefined()
    // Busy, not just greyed: the spinner is the only reason on screen (R4).
    // `UButton` disables itself while loading, so `disabled` alone cannot
    // tell the two apart.
    expect(run().props('loading'), 'Run says it is waiting').toBe(true)

    await submit(form)
    await nextTick()
    expect(requestsMade).toBe(0)

    release()
    await vi.waitFor(() => {
      expect((form.find('input[name="name"]').element as HTMLInputElement).value).toBe('Copy of First run')
    })
    expect(form.find('button[type="submit"]').attributes('disabled')).toBeUndefined()
    expect(run().props('loading'), 'and no longer waits').toBe(false)
  })

  // The analysis page invalidates every entry under the analysis's id on
  // each realtime change while it runs, the copy's included. A refetch that
  // fails then keeps the answer already read beside the error: the copy was
  // read, and nothing is said or refused (!review of #326).
  it('neither says nor refuses anything when a later refetch of a copy already read fails', async () => {
    const form = await mountForm({ analysisId: 7 })
    await vi.waitFor(() => {
      expect((form.find('input[name="name"]').element as HTMLInputElement).value).toBe('Copy of First run')
    })

    copiedAnalysisUnavailable = true
    await queryCache!.invalidateQueries({ key: SUPABASE_ANALYSES_QUERY_KEYS.byIdWithJobs(7, true) }).catch(() => {})
    await vi.waitFor(() => {
      expect(queryCache!.getEntries({ key: SUPABASE_ANALYSES_QUERY_KEYS.byIdWithJobs(7, true) })[0]?.state.value.error, 'the refetch failed').toBeTruthy()
    })
    await nextTick()

    expect(form.find('[data-testid="copied-analysis-error"]').exists()).toBe(false)
    expect(form.find('button[type="submit"]').attributes('disabled')).toBeUndefined()
  })

  it('neither says nor refuses anything when a later refetch of a workflow row already read fails', async () => {
    const form = await mountForm()
    await vi.waitFor(() => expect(descriptionsServed).toBe(1))

    workflowRowUnavailable = true
    await queryCache!.invalidateQueries({ key: SUPABASE_WORKFLOWS_QUERY_KEYS.byId(1) }).catch(() => {})
    await vi.waitFor(() => {
      expect(queryCache!.getEntries({ key: SUPABASE_WORKFLOWS_QUERY_KEYS.byId(1) })[0]?.state.value.error, 'the refetch failed').toBeTruthy()
    })
    await nextTick()

    expect(form.find('[data-testid="workflow-description-error"]').exists()).toBe(false)
    expect(form.find('button[type="submit"]').attributes('disabled')).toBeUndefined()
  })
})

/**
 * #97. A `data` parameter of a tool step that no edge feeds.
 *
 * The ticket was filed as "the form never offers a data-typed
 * `RuntimeValue`", and the filter it blamed turned out to be right: a data
 * parameter is fed by a connection — from an upstream tool, or from one of
 * the workflow's own input steps — and there is nothing a widget on the step
 * panel could do about it. `replacement_for_input` (`workflow/run.py:290` at
 * 22.05, `:460` at 26.1) reads `step.input_connections_by_name` and never
 * looks at the marker.
 *
 * What is left is the case with no connection at all. Galaxy accepts that
 * invocation and runs the step with the input empty —
 * `DataToolParameter.from_json` returns `None` for a runtime value
 * (`tools/parameters/basic.py:2039` at 22.05, `:2359` at 26.1) before it
 * checks whether the parameter is required — so the reader is never told and never asked. These pin that
 * they are told. That is 22.05, the release this harness's Galaxy answers
 * with; the block after this one covers the others (#105).
 */
describe('a data parameter nothing feeds', () => {
  const NEEDS_DATA: AToolStep = {
    ...TOOL_A,
    dataParameter: { name: 'topology_file', label: 'Topology file', optional: true },
  }

  it('marks the step before submit, without refusing it', async () => {
    workflowSteps = { 2: aToolStep(2, NEEDS_DATA) }
    servedTools = [NEEDS_DATA, TOOL_B]
    const form = await mountForm()

    const alert = await vi.waitFor(() => {
      const found = form.find('[data-testid="unconnected-inputs"]')
      expect(found.exists(), 'the form marked the step before submit').toBe(true)
      return found
    })
    // The summary names the step and says what will happen, which is the
    // whole point: "will run without it" is a different sentence from the
    // refusal `blocking-tools` renders.
    expect(alert.text()).toContain('Topology file')
    expect(alert.text()).toContain('nothing is connected to it')
    expect(alert.text()).toContain('will run without it')
    expect(alert.text()).toContain(NEEDS_DATA.name)

    // Galaxy is willing to run this, so the form must be too. Both halves
    // matter: an enabled button that a guard refuses anyway would look
    // identical on screen and send nothing.
    expect(form.find('button[type="submit"]').attributes('disabled')).toBeUndefined()
    expect(form.find('[data-testid="blocking-tools"]').exists()).toBe(false)
  })

  it('says the step will fail when the parameter is required', async () => {
    const REQUIRES_DATA: AToolStep = {
      ...TOOL_A,
      dataParameter: { name: 'sequence', label: 'Replicon file', optional: false },
    }
    workflowSteps = { 2: aToolStep(2, REQUIRES_DATA) }
    servedTools = [REQUIRES_DATA, TOOL_B]
    const form = await mountForm()

    const alert = await vi.waitFor(() => {
      const found = form.find('[data-testid="unconnected-inputs"]')
      expect(found.exists()).toBe(true)
      return found
    })
    // A reader told "will run without it" about an input the tool cannot run
    // without has been told the wrong thing. The required input is named
    // rather than called "it", so the sentence keeps its shape when a mixed
    // list names some of its entries and not others.
    //
    // And it says "cannot run", not "will fail", because the two releases
    // this project meets disagree about what happens: 22.05 accepts the
    // invocation and the step fails, 26.1 refuses the invocation outright
    // (`ParameterValueError` from `from_json`, once
    // `replace_optional_connections` has turned the marker into `None`). A
    // sentence promising that the analysis starts would be false on 26.1.
    expect(alert.text()).toContain('This step cannot run without Replicon file')
    expect(alert.text()).not.toContain('will run without')
    expect(alert.text(), 'no release-dependent promise about starting').not.toContain('The analysis will start')
  })

  it('names only the required ones in a mixed list', async () => {
    // "this step will fail without them" over a list whose other entries are
    // optional is wrong about those entries, and a tool with several dataset
    // inputs rarely has them all optional — so the mixed list is the case
    // that arises, not the edge case.
    const MIXED: AToolStep = {
      ...TOOL_A,
      dataParameter: { name: 'sequence', label: 'Replicon file', optional: false },
      secondDataParameter: { name: 'topology_file', label: 'Topology file', optional: true },
    }
    workflowSteps = { 2: aToolStep(2, MIXED) }
    servedTools = [MIXED, TOOL_B]
    const form = await mountForm()

    const alert = await vi.waitFor(() => {
      const found = form.find('[data-testid="unconnected-inputs"]')
      expect(found.exists()).toBe(true)
      return found
    })
    // Both are named as unconnected; only the required one is named as fatal.
    expect(alert.text()).toContain('Replicon file, Topology file are set to be supplied')
    expect(alert.text()).toContain('cannot run without Replicon file')
    expect(alert.text()).not.toContain('cannot run without Replicon file, Topology file')
  })

  it('marks nothing when an edge feeds it', async () => {
    // The `ccqtl-wf` case the ticket was filed on: the marker still says
    // `RuntimeValue`, and the connection is what decides.
    workflowSteps = { 2: aToolStep(2, NEEDS_DATA, { feedData: true }) }
    servedTools = [NEEDS_DATA, TOOL_B]
    const form = await mountForm()
    await toolStepsReady(form, [NEEDS_DATA])

    expect(form.find('[data-testid="unconnected-inputs"]').exists()).toBe(false)
    expect(form.find('[data-testid="step-unconnected-2"]').exists()).toBe(false)
  })

  it('marks nothing for a workflow whose tools declare no data parameter', async () => {
    // Acceptance criterion 4, at the level of the form: a workflow this
    // ticket has no business touching renders exactly as it did.
    workflowSteps = { 2: aToolStep(2, TOOL_A), 3: aToolStep(3, TOOL_B) }
    const form = await mountForm()
    await toolStepsReady(form, [TOOL_A, TOOL_B])

    expect(form.find('[data-testid="unconnected-inputs"]').exists()).toBe(false)
  })

  it('marks the step in its own panel too, beside the parameters it does offer', async () => {
    workflowSteps = { 2: aToolStep(2, NEEDS_DATA) }
    servedTools = [NEEDS_DATA, TOOL_B]
    const form = await mountForm()
    await toolStepsReady(form, [NEEDS_DATA])
    const shown = await parametersShownFor(form, NEEDS_DATA)

    // Both in one panel. The step is editable — the mark is a warning, not
    // the `#96` "cannot be edited" state — so the parameters it does offer
    // have to still be there.
    expect(shown, 'the panel says an input is unconnected').toContain('Topology file')
    expect(shown, 'the panel still offers the parameters it has').toContain(NEEDS_DATA.parameterLabel)
  })

  it('leaves an unavailable tool\'s step marked as unavailable, not as unconnected', async () => {
    // A step with no definition cannot be judged: deciding that a parameter
    // is data-typed needs the tool. It is already marked, with the reason it
    // cannot be edited, and marking it twice for two different reasons —
    // neither of which the reader can act on differently — would be worse
    // than saying the one thing that is true.
    workflowSteps = { 2: aToolStep(2, NEEDS_DATA) }
    servedTools = [NEEDS_DATA, TOOL_B]
    unavailableTools = [{ toolId: NEEDS_DATA.id, toolVersion: NEEDS_DATA.version, reason: 'not_installed' }]
    const form = await mountForm()

    await vi.waitFor(() => {
      expect(form.find('[data-testid="blocking-tools"]').exists()).toBe(true)
    })
    expect(form.find('[data-testid="unconnected-inputs"]').exists()).toBe(false)
  })
})

/**
 * #105. A **required** dataset input nothing feeds is something Galaxy itself
 * refuses from 24.2 on, so from there the form refuses it too, before the
 * datasets are uploaded — the argument `blockingTools` makes. Before 24.2,
 * for an optional input, and on a release the form cannot learn, it is only
 * marked. `unconnectedInputsRefuseInvocation` cites the Galaxy source.
 */
describe('a dataset input nothing feeds, by Galaxy release', () => {
  const REQUIRES_DATA: AToolStep = {
    ...TOOL_A,
    dataParameter: { name: 'sequence', label: 'Replicon file', optional: false },
  }
  const MAY_TAKE_DATA: AToolStep = {
    ...TOOL_B,
    dataParameter: { name: 'topology_file', label: 'Topology file', optional: true },
  }

  /**
   * Wait until the form has heard which release Galaxy runs, or that it
   * cannot. A test asserting that nothing was refused has to: before then the
   * form refuses nothing whatever its rule says, so it would pass on a rule
   * that refuses everything. The entry has to exist, too — a key this does
   * not match would otherwise read as settled at once.
   */
  async function releaseSettled() {
    await vi.waitFor(() => {
      const [entry] = queryCache!.getEntries({ key: [...GALAXY_INSTANCE_QUERY_KEYS.root] })
      expect(entry, 'the form asked for the release').toBeDefined()
      expect(entry!.state.value.status, 'the release query has settled').not.toBe('pending')
    })
    await nextTick()
  }

  it.each(['24.2', '26.1'])('is refused on %s, and named as the reason', async (release) => {
    galaxyRelease = release
    workflowSteps = { 2: aToolStep(2, REQUIRES_DATA) }
    servedTools = [REQUIRES_DATA, TOOL_B]
    const form = await mountForm()

    const alert = await vi.waitFor(() => {
      const found = form.find('[data-testid="blocking-unconnected-inputs"]')
      expect(found.exists(), 'the form marked the step as refusing the submission').toBe(true)
      return found
    })
    expect(alert.text()).toContain(REQUIRES_DATA.name)
    expect(alert.text()).toContain('This step cannot run without Replicon file')
    // Named once, as the refusal it is, not also as a warning beside it.
    expect(form.find('[data-testid="unconnected-inputs"]').exists()).toBe(false)
    expect(form.find('button[type="submit"]').attributes('disabled')).toBeDefined()

    // Through the form, so what is read is the refusal and not the button.
    await submit(form)
    await nextTick()
    expect(requestsMade).toBe(0)
  })

  it.each(['22.05', '24.1'])('is marked but not refused on %s, which runs it', async (release) => {
    galaxyRelease = release
    workflowSteps = { 2: aToolStep(2, REQUIRES_DATA) }
    servedTools = [REQUIRES_DATA, TOOL_B]
    const form = await mountForm()
    await releaseSettled()

    await vi.waitFor(() => {
      expect(form.find('[data-testid="unconnected-inputs"]').exists(), 'the step is still marked').toBe(true)
    })
    expect(form.find('[data-testid="blocking-unconnected-inputs"]').exists()).toBe(false)
    expect(form.find('button[type="submit"]').attributes('disabled')).toBeUndefined()

    await submit(form)
    await vi.waitFor(() => {
      expect(requestsMade).toBe(1)
    })
  })

  it.each([
    ['refuses to say', null],
    ['names a release it cannot read', 'dev'],
  ])('is not refused when the instance %s', async (_, release) => {
    galaxyRelease = release
    workflowSteps = { 2: aToolStep(2, REQUIRES_DATA) }
    servedTools = [REQUIRES_DATA, TOOL_B]
    const form = await mountForm()
    await releaseSettled()

    await vi.waitFor(() => {
      expect(form.find('[data-testid="unconnected-inputs"]').exists()).toBe(true)
    })
    expect(form.find('[data-testid="blocking-unconnected-inputs"]').exists()).toBe(false)

    await submit(form)
    await vi.waitFor(() => {
      expect(requestsMade).toBe(1)
    })
  })

  it('is never refused when it is optional, whatever the release', async () => {
    galaxyRelease = '26.1'
    workflowSteps = { 3: aToolStep(3, MAY_TAKE_DATA) }
    servedTools = [TOOL_A, MAY_TAKE_DATA]
    const form = await mountForm()
    await releaseSettled()

    const alert = await vi.waitFor(() => {
      const found = form.find('[data-testid="unconnected-inputs"]')
      expect(found.exists()).toBe(true)
      return found
    })
    expect(alert.text()).toContain('will run without it')
    expect(form.find('[data-testid="blocking-unconnected-inputs"]').exists()).toBe(false)

    await submit(form)
    await vi.waitFor(() => {
      expect(requestsMade).toBe(1)
    })
  })

  it('is refused for a step whose optional input sits beside a required one', async () => {
    // One required input is enough for Galaxy to refuse, whatever else the
    // step leaves unconnected.
    const MIXED: AToolStep = {
      ...REQUIRES_DATA,
      secondDataParameter: { name: 'topology_file', label: 'Topology file', optional: true },
    }
    galaxyRelease = '26.1'
    workflowSteps = { 2: aToolStep(2, MIXED) }
    servedTools = [MIXED, TOOL_B]
    const form = await mountForm()

    const refusal = await vi.waitFor(() => {
      const found = form.find('[data-testid="blocking-unconnected-inputs"]')
      expect(found.exists()).toBe(true)
      return found
    })
    expect(refusal.text()).toContain('cannot run without Replicon file')
    expect(form.find('[data-testid="unconnected-inputs"]').exists()).toBe(false)
    expect(form.find('button[type="submit"]').attributes('disabled')).toBeDefined()
  })

  it('names each step once, in the alert that matches what Galaxy will do with it', async () => {
    galaxyRelease = '26.1'
    workflowSteps = { 2: aToolStep(2, REQUIRES_DATA), 3: aToolStep(3, MAY_TAKE_DATA) }
    servedTools = [REQUIRES_DATA, MAY_TAKE_DATA]
    const form = await mountForm()

    const refusal = await vi.waitFor(() => {
      const found = form.find('[data-testid="blocking-unconnected-inputs"]')
      expect(found.exists()).toBe(true)
      return found
    })
    const warning = form.find('[data-testid="unconnected-inputs"]')
    expect(refusal.text()).toContain('Replicon file')
    expect(refusal.text()).not.toContain('Topology file')
    expect(warning.text()).toContain('Topology file')
    expect(warning.text()).not.toContain('Replicon file')
  })

  it('neither marks nor refuses an input the workflow gives a default of its own', async () => {
    // From 23.2 `replacement_for_input` fills an unconnected input from the
    // step input's default (`workflow/run.py:491` at 26.1), so nothing is
    // missing.
    galaxyRelease = '26.1'
    workflowSteps = { 2: aToolStep(2, REQUIRES_DATA, { defaultData: true }) }
    servedTools = [REQUIRES_DATA, TOOL_B]
    const form = await mountForm()
    await releaseSettled()
    await toolStepsReady(form, [REQUIRES_DATA])

    expect(form.find('[data-testid="blocking-unconnected-inputs"]').exists()).toBe(false)
    expect(form.find('[data-testid="unconnected-inputs"]').exists()).toBe(false)

    await submit(form)
    await vi.waitFor(() => {
      expect(requestsMade).toBe(1)
    })
  })
})

/**
 * #91. The form opens on the graph: the canvas that follows an analysis,
 * handed the Start form's marks (Q2'), with each step's parameters in the
 * panel beside it. What is sent does not change, only how it is gathered.
 */
describe('starting an analysis from the graph', () => {
  /** An input step of the workflow, as the description serves one. */
  function anInputStep(id: number): DescribedStep {
    return aStep(id, { type: 'data_input', label: `Input ${id}`, tool_id: null, tool_version: null, tool_inputs: {} })
  }

  function node(form: Awaited<ReturnType<typeof mountForm>>, stepId: string) {
    return form.find(`[data-testid="workflow-node-${stepId}"]`)
  }

  async function selectNode(form: Awaited<ReturnType<typeof mountForm>>, stepId: string) {
    const found = await vi.waitFor(() => {
      const candidate = form.find(`.vue-flow__node[data-id="${stepId}"]`)
      expect(candidate.exists(), `step ${stepId} is on the canvas`).toBe(true)
      return candidate
    })
    await found.trigger('click')
    await nextTick()
  }

  function detail(form: Awaited<ReturnType<typeof mountForm>>) {
    return form.find('[data-testid="graph-detail-panel"]')
  }

  /**
   * The form on the graph, unmounted when the test ends. Left mounted, a
   * later test would find two graphs on the page and click the wrong one's
   * nodes.
   */
  async function mountGraph() {
    const form = await mountForm({ view: 'graph' })
    onTestFinished(() => form.unmount())
    return form
  }

  /** Choose the dataset, set TOOL_B's one parameter to 42, and press Run, in `view`. */
  async function startIn(view: 'graph' | 'list') {
    const form = await mountForm({ view })
    await inputFieldOf(form, '0')
    await choose(form, '0', DATASETS[0]!)
    if (view === 'graph') {
      await selectNode(form, '2')
    }
    else {
      await parametersShownFor(form, TOOL_B)
    }
    const widget = await vi.waitFor(() => {
      const found = form
        .findAllComponents({ name: 'GalaxyIntegerToolParameter' })
        .find(candidate => candidate.props('name') === TOOL_B.parameter)
      expect(found, `the widget for ${TOOL_B.parameter} is rendered`).toBeDefined()
      return found!
    })
    widget.vm.$emit('update:modelValue', 42)
    await nextTick()
    const before = requestsMade
    await submit(form)
    await vi.waitFor(() => {
      expect(requestsMade).toBe(before + 1)
    })
    form.unmount()
    return lastBody
  }

  it('opens on the graph, with a node for every step', async () => {
    workflowInputs = { 0: anInput('Sequence data', 'input-uuid-0') }
    workflowSteps = { 0: anInputStep(0), 1: aToolStep(1, TOOL_A) }
    const form = await mountGraph()

    await vi.waitFor(() => {
      expect(node(form, '0').exists()).toBe(true)
      expect(node(form, '1').exists()).toBe(true)
    })
    // The list is not rendered beside it: one view at a time.
    expect(form.findAllComponents({ name: 'UAccordion' })).toHaveLength(0)
  })

  it('leaves an optional input unmarked while it has no dataset (#325)', async () => {
    workflowInputs = {
      0: anInput('Sequence data', 'input-uuid-0'),
      1: { ...anInput('Extra reads', 'input-uuid-1'), optional: true },
    }
    workflowSteps = { 0: anInputStep(0), 1: anInputStep(1), 2: aToolStep(2, TOOL_A) }
    const form = await mountGraph()

    await vi.waitFor(() => {
      expect(node(form, '0').attributes('data-state')).toBe('cannotRun')
    })
    expect(node(form, '1').attributes('data-state')).toBe('unmarked')
  })

  // #324: a Workflow parameter is a step of its own on the graph, marked
  // Cannot run while a required one has no value, and edited in the panel.
  it('marks a required workflow parameter until it has a value, which the panel edits', async () => {
    workflowInputs = { 0: anInput('Sequence data', 'input-uuid-0') }
    workflowParameters = {
      1: { label: 'Minimum length', uuid: 'parameter-uuid-1', type: 'integer', optional: false, default: null, restrictions: null },
    }
    workflowSteps = {
      0: anInputStep(0),
      1: aStep(1, { type: 'parameter_input', label: 'Minimum length', tool_id: null, tool_version: null, tool_inputs: { parameter_type: 'integer', optional: false } }),
      2: aToolStep(2, TOOL_A),
    }
    const form = await mountGraph()

    await vi.waitFor(() => {
      expect(node(form, '1').attributes('data-state')).toBe('cannotRun')
    })
    await selectNode(form, '1')
    const widget = await vi.waitFor(() => {
      const found = form
        .findAllComponents({ name: 'GalaxyIntegerToolParameter' })
        .find(candidate => candidate.props('name') === 'workflow-parameter-1' && detail(form).element.contains(candidate.element))
      expect(found, 'the panel offers the workflow parameter\'s field').toBeDefined()
      return found!
    })
    widget.vm.$emit('update:modelValue', 5)

    await vi.waitFor(() => {
      expect(node(form, '1').attributes('data-state')).toBe('unmarked')
    })
  })

  // R3 of !326: the panel does not tell the reader to choose a dataset the
  // workflow runs without.
  it('says in the panel that an optional input with no dataset runs without one', async () => {
    workflowInputs = {
      0: anInput('Sequence data', 'input-uuid-0'),
      1: { ...anInput('Extra reads', 'input-uuid-1'), optional: true },
    }
    workflowSteps = { 0: anInputStep(0), 1: anInputStep(1), 2: aToolStep(2, TOOL_A) }
    const form = await mountGraph()

    await selectNode(form, '1')
    await vi.waitFor(() => {
      expect(detail(form).find('[data-testid="graph-input-dataset"]').text()).toContain('The workflow runs without one')
    })
    await selectNode(form, '0')
    await vi.waitFor(() => {
      expect(detail(form).find('[data-testid="graph-input-dataset"]').text()).toContain('No dataset chosen yet')
    })
  })

  it('marks only the steps that would refuse the submission', async () => {
    workflowInputs = { 0: anInput('Sequence data', 'input-uuid-0') }
    workflowSteps = { 0: anInputStep(0), 1: aToolStep(1, TOOL_A), 2: aToolStep(2, TOOL_B) }
    unavailableTools = [
      { toolId: TOOL_A.id, toolVersion: TOOL_A.version, reason: 'not_installed' },
      { toolId: TOOL_B.id, toolVersion: TOOL_B.version, reason: 'unreachable' },
    ]
    const form = await mountGraph()

    await vi.waitFor(() => {
      expect(node(form, '1').attributes('data-state')).toBe('cannotRun')
    })
    // The input has no dataset yet, which refuses as surely as a missing tool.
    expect(node(form, '0').attributes('data-state')).toBe('cannotRun')
    // Merely unreachable: Galaxy may be back by the time the reader submits.
    expect(node(form, '2').attributes('data-state')).toBe('unmarked')
    expect(form.find('[data-testid="node-mark-1"]').attributes('aria-label')).toBe('Cannot run')
    // And named before submit, beside Run, whichever view is shown.
    expect(form.find('[data-testid="blocking-tools"]').text()).toContain(TOOL_A.id)

    await choose(form, '0', DATASETS[0]!)
    await vi.waitFor(() => {
      expect(node(form, '0').attributes('data-state')).toBe('unmarked')
    })
  })

  // !275 R2: the release reaches the marks, so the node and the disabled Run
  // agree about a required dataset parameter nothing feeds.
  it.each([
    ['24.2', 'cannotRun'],
    ['22.05', 'unmarked'],
  ])('on Galaxy %s draws a required dataset parameter nothing feeds as %s', async (release, state) => {
    const requiresData: AToolStep = {
      ...TOOL_A,
      dataParameter: { name: 'sequence', label: 'Replicon file', optional: false },
    }
    galaxyRelease = release
    workflowSteps = { 2: aToolStep(2, requiresData) }
    servedTools = [requiresData]
    const form = await mountGraph()

    await vi.waitFor(() => {
      const [entry] = queryCache!.getEntries({ key: [...GALAXY_INSTANCE_QUERY_KEYS.root] })
      expect(entry?.state.value.status, 'the release query has settled').toBe('success')
      expect(node(form, '2').exists()).toBe(true)
    })
    await nextTick()

    expect(node(form, '2').attributes('data-state')).toBe(state)
  })

  // !275 R1: a nested step's index collides with a root step's, and the form
  // gives a step inside a subworkflow nothing to fill — so drilling in must
  // not offer the root step of the same index's parameters under its name.
  it('offers no parameters for a step inside a subworkflow', async () => {
    workflowSteps = {
      1: aToolStep(1, TOOL_A),
      2: aStep(2, {
        type: 'subworkflow',
        label: 'Inner',
        tool_id: null,
        tool_version: null,
        tool_inputs: {},
        subworkflow: { name: 'Inner', steps: { 1: aToolStep(1, TOOL_B) } },
      }),
    }
    const form = await mountGraph()

    // The control: at the root, step 1 is TOOL_A's and offers its parameter.
    await selectNode(form, '1')
    await vi.waitFor(() => {
      expect(detail(form).text()).toContain(TOOL_A.parameterLabel)
    })

    await form.find('[data-testid="open-subworkflow-2"]').trigger('click')
    await nextTick()
    await selectNode(form, '1')
    await vi.waitFor(() => {
      expect(form.find('[data-testid="graph-step-nested"]').exists(), 'the nested step is selected').toBe(true)
    })

    expect(detail(form).text()).not.toContain(TOOL_A.parameterLabel)
  })

  it('opens the selected step\'s parameters in the panel, and only that step\'s', async () => {
    workflowSteps = { 0: aToolStep(0, TOOL_A), 1: aToolStep(1, TOOL_B) }
    const form = await mountGraph()

    await selectNode(form, '1')

    await vi.waitFor(() => {
      expect(detail(form).text()).toContain(TOOL_B.parameterLabel)
    })
    expect(detail(form).text()).not.toContain(TOOL_A.parameterLabel)
  })

  it('says an input step\'s dataset is chosen above, and which one once it is', async () => {
    workflowInputs = { 0: anInput('Sequence data', 'input-uuid-0') }
    workflowSteps = { 0: anInputStep(0), 1: aToolStep(1, TOOL_A) }
    const form = await mountGraph()

    await selectNode(form, '0')
    await vi.waitFor(() => {
      expect(form.find('[data-testid="graph-input-dataset"]').text()).toContain('No dataset chosen')
    })

    await choose(form, '0', DATASETS[1]!)
    await vi.waitFor(() => {
      expect(form.find('[data-testid="graph-input-dataset"]').text()).toContain(DATASETS[1]!.dataset_name)
    })
  })

  it('submits what the list submits for the same choices and the same edit', async () => {
    workflowInputs = { 0: anInput('Sequence data', 'input-uuid-0') }
    workflowSteps = { 0: anInputStep(0), 1: aToolStep(1, TOOL_A), 2: aToolStep(2, TOOL_B) }

    const fromList = await startIn('list')
    await forgetCachedAnswers()
    const fromGraph = await startIn('graph')

    expect(fromGraph).toEqual(fromList)
    expect(JSON.stringify(fromGraph)).toContain('42')
  })

  it('keeps an edit made on the graph when the reader switches to the list, and sends it', async () => {
    workflowSteps = { 0: aToolStep(0, TOOL_A), 1: aToolStep(1, TOOL_B) }
    const form = await mountGraph()
    await selectNode(form, '1')
    const onGraph = await vi.waitFor(() => {
      const found = form
        .findAllComponents({ name: 'GalaxyIntegerToolParameter' })
        .find(candidate => candidate.props('name') === TOOL_B.parameter)
      expect(found, 'the widget is in the panel').toBeDefined()
      return found!
    })
    onGraph.vm.$emit('update:modelValue', 42)
    await nextTick()

    await showParametersAs(form, 'list')
    await parametersShownFor(form, TOOL_B)
    const inList = await vi.waitFor(() => {
      const found = form
        .findAllComponents({ name: 'GalaxyIntegerToolParameter' })
        .find(candidate => candidate.props('name') === TOOL_B.parameter)
      expect(found, 'the widget is in the list').toBeDefined()
      return found!
    })
    expect(inList.props('modelValue')).toBe(42)

    await submit(form)
    await vi.waitFor(() => {
      expect(requestsMade).toBe(1)
    })
    expect(JSON.stringify(lastBody?.parameters)).toContain('42')
  })

  it('shows the selected step\'s parameters in the details, in the page itself', async () => {
    // #333: the details are a labelled region of the page at every width —
    // no slideover, and the slot that renders the parameters is mounted
    // once, whatever the width — so the Start form's parameters sit where
    // the graph's own details sit, and get there at all.
    workflowSteps = { 0: aToolStep(0, TOOL_A), 1: aToolStep(1, TOOL_B) }
    const form = await mountGraph()

    await selectNode(form, '1')

    await vi.waitFor(() => {
      expect(detail(form).text(), 'the parameters are in the details region').toContain(TOOL_B.parameterLabel)
    })
  })

  it('does not submit when the canvas\'s own controls are pressed', async () => {
    workflowSteps = { 0: aToolStep(0, TOOL_A) }
    const form = await mountGraph()
    await vi.waitFor(() => {
      expect(form.find('[data-testid="graph-fit"]').exists()).toBe(true)
    })
    await form.find('input[name="name"]').setValue('My analysis')

    await form.find('[data-testid="graph-fit"]').trigger('click')
    await form.find('[data-testid="graph-direction"]').trigger('click')
    await nextTick()

    expect(requestsMade).toBe(0)
  })

  // #352: the details region keys its rows by `input.name`, so two steps
  // whose tools share a parameter's name keep one widget between them. What
  // the selected step's tool declares — label and help — has to follow the
  // selection: #327's bug was the previous step's help left under the new
  // step's label.
  it('shows the selected step\'s label and help on a parameter both steps share (#327)', async () => {
    const toolSharedA: AToolStep = {
      id: 'toolshed.g2.bx.psu.edu/repos/iuc/shareda/shareda/1.0',
      version: '1.0',
      name: 'shareda',
      description: 'Tool A shares',
      parameter: 'shared',
      parameterLabel: 'Shared of A',
      parameterHelp: 'HELP Shared of A',
    }
    const toolSharedB: AToolStep = {
      id: 'toolshed.g2.bx.psu.edu/repos/iuc/sharedb/sharedb/2.0',
      version: '2.0',
      name: 'sharedb',
      description: 'Tool B shares',
      parameter: 'shared',
      parameterLabel: 'Shared of B',
      parameterHelp: 'HELP Shared of B',
    }
    servedTools = [toolSharedA, toolSharedB]
    workflowSteps = { 0: aToolStep(0, toolSharedA), 1: aToolStep(1, toolSharedB) }
    const form = await mountGraph()

    await selectNode(form, '0')
    await vi.waitFor(() => {
      expect(detail(form).text()).toContain('HELP Shared of A')
    })

    await selectNode(form, '1')
    await vi.waitFor(() => {
      expect(detail(form).text()).toContain('HELP Shared of B')
    })
    expect(detail(form).text()).not.toContain('Shared of A')
  })
})
