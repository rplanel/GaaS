import type { GalaxyTool } from 'blendtype'
import type { UnavailableTool } from 'nuxt-galaxy'
import { UApp } from '#components'
import { SUPABASE_ANALYSES_QUERY_KEYS } from '#imports'
import { mockNuxtImport, mountSuspended, registerEndpoint } from '@nuxt/test-utils/runtime'
import { useQueryCache } from '@pinia/colada'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { defineComponent, h, nextTick } from 'vue'
import AnalysisHistoryPanel from '../../app/components/analysis/AnalysisHistoryPanel.vue'

/** The Galaxy identifier of the stored workflow every analysis here ran. */
const GALAXY_WORKFLOW_ID = 'galaxy-wf-1'
/** The Galaxy revision the workflow row is pinned to, its `revision` column. */
const PINNED_REVISION = 5
/** The revision analysis 7 was started against and recorded (#48), a later save having moved the row on since. */
const RAN_REVISION = 3

/** The revisions the panel asked Galaxy to describe, in the order it asked. */
let describedRevisions: number[] = []
/** The tool the one step of the described revision runs. */
const TOOL = { id: 'toolshed.g2.bx.psu.edu/repos/iuc/seqtk/seqtk_seq/1.3', version: '1.3' }

/**
 * One step, three jobs — what a step mapping over a collection records since
 * #84, and what the jobs accordion could not show: every row carries the
 * step's `order_index`, so keying the list by `step_id` collapsed the three
 * into one.
 *
 * Deliberately out of `id` order, and with three different states, so both
 * the ordering and the per-job state have something to be wrong about. The
 * middle one's stdout is what tells the panels apart.
 */
const MAPPED_JOBS = [
  { id: 33, step_id: 2, tool_id: TOOL.id, state: 'running', stdout: 'third element', stderr: '', analysis_id: 10 },
  { id: 11, step_id: 2, tool_id: TOOL.id, state: 'ok', stdout: 'first element', stderr: '', analysis_id: 10 },
  { id: 22, step_id: 2, tool_id: TOOL.id, state: 'error', stdout: 'second element', stderr: '', analysis_id: 10 },
  // The step downstream of it, which ran once — the row that must *not*
  // appear when the mapped step is the one selected.
  { id: 44, step_id: 3, tool_id: TOOL.id, state: 'paused', stdout: 'downstream', stderr: '', analysis_id: 10 },
]

/** The tools the description reports as unusable, and why. */
let unavailableTools: UnavailableTool[] = []

/**
 * Jobs naming steps the described revision does not declare: what an
 * analysis records whose rows came from another revision than the one being
 * described — the shape #120 exists for. Steps 7 and 9 name nothing in the
 * description `registerDescription` answers with (steps 1, 2 and 3), and
 * step 7 carries two rows so the report has a count to be wrong about.
 */
const UNDECLARED_JOBS = [
  { id: 55, step_id: 7, tool_id: TOOL.id, state: 'ok', stdout: '', stderr: '', analysis_id: 11 },
  { id: 66, step_id: 7, tool_id: TOOL.id, state: 'running', stdout: '', stderr: '', analysis_id: 11 },
  { id: 77, step_id: 9, tool_id: TOOL.id, state: 'error', stdout: '', stderr: '', analysis_id: 11 },
]

/**
 * A job naming the described revision's input step, beside one naming its
 * tool step: what an analysis records when the revision that ran had a tool
 * at the index the revision shown declares as an input. Step 1 is declared,
 * so a count of undeclared steps misses it — but an input step never gets a
 * job of its own, so the row is the same evidence of a revision disagreement
 * as one naming no step at all (#120, R1).
 */
const INPUT_STEP_JOBS = [
  { id: 88, step_id: 1, tool_id: TOOL.id, state: 'ok', stdout: '', stderr: '', analysis_id: 12 },
  { id: 99, step_id: 2, tool_id: TOOL.id, state: 'ok', stdout: '', stderr: '', analysis_id: 12 },
]

/**
 * One unplaced row beside a placed one, so the report has a singular to say
 * — and a count that is not merely every row the analysis holds.
 */
const ONE_UNPLACED_JOB = [
  { id: 111, step_id: 2, tool_id: TOOL.id, state: 'ok', stdout: '', stderr: '', analysis_id: 13 },
  { id: 122, step_id: 7, tool_id: TOOL.id, state: 'ok', stdout: '', stderr: '', analysis_id: 13 },
]

/**
 * Two unplaced rows naming one step: a plural count of rows over a single
 * step id, which is what tells a report counting step ids from one counting
 * rows.
 */
const TWO_ROWS_OF_ONE_UNDECLARED_STEP = [
  { id: 133, step_id: 7, tool_id: TOOL.id, state: 'ok', stdout: '', stderr: '', analysis_id: 14 },
  { id: 144, step_id: 7, tool_id: TOOL.id, state: 'running', stdout: '', stderr: '', analysis_id: 14 },
]

/**
 * One row naming the described revision's subworkflow step: what #119
 * records for the jobs of the steps inside it, at the subworkflow step's
 * own index. The step is declared and runs no job of its own, exactly like
 * an input step, but unlike an input step these rows are legitimate — the
 * revision that ran really did run them there — so they must stay placed
 * and named, not reported as unplaced (R9 of !231's review).
 */
const SUBWORKFLOW_STEP_JOBS = [
  { id: 155, step_id: 4, tool_id: TOOL.id, state: 'ok', stdout: '', stderr: '', analysis_id: 15 },
]

/** The analyses recording other rows than the one job of step 2 every other analysis has. */
const JOBS_OF_ANALYSIS: Record<number, typeof MAPPED_JOBS> = {
  10: MAPPED_JOBS,
  11: UNDECLARED_JOBS,
  12: INPUT_STEP_JOBS,
  13: ONE_UNPLACED_JOB,
  14: TWO_ROWS_OF_ONE_UNDECLARED_STEP,
  15: SUBWORKFLOW_STEP_JOBS,
  // One job each, with its own id, so the jobs list tells the two analyses
  // a panel switches between apart (#343).
  20: [{ id: 201, step_id: 2, tool_id: TOOL.id, state: 'ok', stdout: '', stderr: '', analysis_id: 20 }],
  21: [{ id: 211, step_id: 2, tool_id: TOOL.id, state: 'ok', stdout: '', stderr: '', analysis_id: 21 }],
}

mockNuxtImport('useSupabaseClient', () => () => ({} as never))
/** The panel's realtime subscriptions play no part here; none reaches Supabase. */
mockNuxtImport('useSupabaseRealtime', () => () => {})

/**
 * The analysis as `analysisByIdWithDetailsQuery` serves it, reduced to what
 * the panel reads. Analysis 7 recorded the revision it ran; analysis 8 was
 * started before #48 and recorded nothing, which is the one case where the
 * row's pinned revision has to stand in.
 */
function analysisRow(id: number) {
  return {
    id,
    name: `analysis ${id}`,
    state: 'ok',
    // What the analysis was started with, as `useGalaxyDecodeParameters`
    // reads it: keyed by step id, then by parameter name. This is where the
    // panel's parameter *values* come from — the tool definition supplies
    // only their labels and widgets, which is why a tool it cannot read
    // costs the labels and not the values.
    parameters: { 2: { 'quality_cutoff': '10', 'advanced|mode': 'fast' } },
    datamap: {},
    invocation: {},
    workflow_id: 1,
    // Analysis 9 names a revision nothing is registered for, so its
    // description 404s — the only way to drive the failure path here.
    workflow_revision: id === 7 ? RAN_REVISION : (id === 9 ? 404 : null),
    workflows: { id: 1, name: 'A workflow', galaxy_id: GALAXY_WORKFLOW_ID, revision: PINNED_REVISION, name_key: 'aWorkflow', version_key: '1.0' },
    histories: { id: 1, state: 'ok', galaxy_id: 'galaxy-history-1' },
    jobs: JOBS_OF_ANALYSIS[id] ?? [{ id: 1, step_id: 2, tool_id: TOOL.id, state: 'ok', stdout: '', stderr: '', analysis_id: id }],
    analysis_outputs: [],
  }
}

/** The analyses whose read fails, until a test lets it through (#343). */
const failingAnalyses = new Set<number>()
/**
 * The analyses whose read rejects with a bare string rather than an `Error`,
 * which `useErrorMessage` must still turn into a message (#343, R3).
 */
const stringRejectingAnalyses = new Set<number>()
/**
 * Set by a test to hold the next read in flight until it calls the release
 * function the read hands back, so a pending Retry can be seen (#343, R2).
 */
let holdNextRead: ((release: () => void) => void) | undefined

mockNuxtImport('analysisByIdWithDetailsQuery', () => ({ id }: { id: number }) => ({
  key: SUPABASE_ANALYSES_QUERY_KEYS.byIdWithDetails(id),
  query: async () => {
    if (holdNextRead) {
      const hold = holdNextRead
      holdNextRead = undefined
      await new Promise<void>(resolve => hold(resolve))
    }
    if (stringRejectingAnalyses.has(id))
      // eslint-disable-next-line no-throw-literal -- the case under test
      throw `analysis ${id} answered with a bare string`
    if (failingAnalyses.has(id))
      throw new Error(`analysis ${id} could not be read`)
    return analysisRow(id)
  },
}))

/**
 * The analyses whose inputs and outputs lists hold a dataset named after
 * them, so a test can tell which analysis each list was read for (#343).
 * Every other analysis has none, as before.
 */
const ANALYSES_WITH_DATASETS = new Set([20, 21, 30])

function datasetsOf(analysisId: number, kind: 'input' | 'output') {
  return ANALYSES_WITH_DATASETS.has(analysisId)
    ? [{ id: analysisId * 10 + (kind === 'input' ? 1 : 2), dataset_name: `${kind} of analysis ${analysisId}`, metadata: { size: 10 } }]
    : []
}

mockNuxtImport('analysisInputsViewByIdQuery', () => ({ analysisId }: { analysisId: number }) => ({
  key: ['test', 'analysis-inputs', analysisId],
  query: async () => datasetsOf(analysisId, 'input'),
}))
mockNuxtImport('analysisOutputsViewByIdQuery', () => ({ analysisId }: { analysisId: number }) => ({
  key: ['test', 'analysis-outputs', analysisId],
  query: async () => datasetsOf(analysisId, 'output'),
}))

/**
 * The one call the panel makes for the revision and the tools it pins (#87).
 * `registerEndpoint` matches a path literally, so there is one registration
 * per revision this suite expects to be asked for, and asking for any other
 * — or for the unpinned read the panel used to make — reaches nothing.
 */
function registerDescription(revision: number) {
  registerEndpoint(
    `/api/galaxy/workflows/${GALAXY_WORKFLOW_ID}/revisions/${revision}/description`,
    () => {
      describedRevisions.push(revision)
      const unusable = new Set(unavailableTools.map(tool => `${tool.toolId}@${tool.toolVersion}`))
      const key = `${TOOL.id}@${TOOL.version}`
      return {
        steps: {
          // An input step, which runs no job of its own — so the graph has a
          // node that must never be marked with a run state (#90).
          1: {
            id: 1,
            type: 'data_input',
            label: 'Reads',
            uuid: 'step-uuid-1',
            annotation: null,
            tool_id: null,
            tool_version: null,
            tool_inputs: {},
            input_connections: {},
            outputs: [{ name: 'output', type: 'input' }],
          },
          2: {
            id: 2,
            type: 'tool',
            label: null,
            uuid: 'step-uuid-2',
            annotation: null,
            tool_id: TOOL.id,
            tool_version: TOOL.version,
            tool_inputs: { quality_cutoff: '10' },
            input_connections: { input: { id: 1, output_name: 'output' } },
            outputs: [{ name: 'out_file1', type: 'fasta' }],
          },
          // A second tool step, which ran once. Without it every job row in
          // the fixture would belong to one step, and handing the detail
          // panel *all* of them would look the same as handing it the
          // selected step's.
          3: {
            id: 3,
            type: 'tool',
            label: 'Count them',
            uuid: 'step-uuid-3',
            annotation: null,
            tool_id: TOOL.id,
            tool_version: TOOL.version,
            tool_inputs: {},
            input_connections: { input: { id: 2, output_name: 'out_file1' } },
            outputs: [],
          },
          // A subworkflow step, which runs no job of its own. #119 records
          // the jobs of the steps inside it against this step's index, so a
          // row here is legitimate and must stay placed (R9 of !231's
          // review).
          4: {
            id: 4,
            type: 'subworkflow',
            label: 'Inner',
            uuid: 'step-uuid-4',
            annotation: null,
            tool_id: null,
            tool_version: null,
            tool_inputs: {},
            input_connections: {},
            outputs: [],
            subworkflow: { name: 'Inner', steps: {} },
          },
        },
        inputs: {},
        tools: unusable.has(key)
          ? {}
          : {
              [key]: {
                model_class: 'Tool',
                id: TOOL.id,
                name: 'seqtk_seq',
                version: TOOL.version,
                description: 'Convert FASTQ to FASTA',
                inputs: [{
                  model_class: 'IntegerToolParameter',
                  type: 'integer',
                  name: 'quality_cutoff',
                  label: 'Quality cutoff',
                  argument: null,
                  help: '',
                  refresh_on_change: false,
                  optional: false,
                  hidden: false,
                  is_dynamic: false,
                  min: 1,
                  max: 100,
                  value: '10',
                  area: false,
                }],
                outputs: [],
              } as unknown as GalaxyTool,
            },
        unavailable: unavailableTools,
      }
    },
  )
}

registerDescription(RAN_REVISION)
registerDescription(PINNED_REVISION)

/** Each case opens its own analysis so none meets another's cache entry. */
async function mountPanel(analysisId: number) {
  return mountSuspended({
    components: { UApp, AnalysisHistoryPanel },
    template: `<UApp><AnalysisHistoryPanel :analysis-id="${analysisId}" /></UApp>`,
  })
}

/**
 * The Colada cache the mounted app shares, reached from inside a component
 * because the store needs the app's pinia and a test body is outside it.
 * The description is cached with no expiry on purpose, so one test's answer
 * would otherwise be served to every test after it; the entries are removed
 * rather than invalidated, which a `staleTime` of forever would ignore.
 */
let queryCache: ReturnType<typeof useQueryCache> | undefined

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
  describedRevisions = []
  unavailableTools = []
  failingAnalyses.clear()
  stringRejectingAnalyses.clear()
  holdNextRead = undefined
  await forgetCachedAnswers()
})

// #48 pinned what an analysis runs to the workflow row's `revision` and
// recorded the revision on the analysis; the panel went on describing the
// analysis with whatever revision Galaxy had latest, so a save in Galaxy's
// editor could relabel a job's tool or its step under an analysis that never
// ran it (#68).
describe('the workflow the analysis history panel describes', () => {
  it('is the revision the analysis ran, not the latest one Galaxy holds', async () => {
    await mountPanel(7)

    await vi.waitFor(() => {
      expect(describedRevisions).toEqual([RAN_REVISION])
    })
  })

  // An analysis started before #48 recorded no revision: it ran whatever was
  // latest at the time, which nothing here can recover, and the revision its
  // workflow row is pinned to is the closest description this server holds.
  it('falls back to the revision the workflow row is pinned to when the analysis recorded none', async () => {
    await mountPanel(8)

    await vi.waitFor(() => {
      expect(describedRevisions).toEqual([PINNED_REVISION])
    })
  })
})

/**
 * #89. The graph is drawn from the revision the analysis ran, beside the jobs
 * rather than instead of them. Asserted here because a component nothing
 * mounts is a component nobody sees, and the graph's own suite proves only
 * that it draws when it is handed steps.
 */
describe('the graph beside the jobs', () => {
  it('draws the revision the analysis ran', async () => {
    const panel = await mountPanel(7)

    await vi.waitFor(() => {
      expect(panel.find('[data-testid="workflow-graph-view"]').exists()).toBe(true)
      // The one step the described revision declares, as a node.
      expect(panel.find('[data-testid="workflow-node-2"]').exists()).toBe(true)
    })
  })

  it('is left out when the revision could not be described, rather than drawn empty', async () => {
    // A failed description leaves `steps` empty, and an empty canvas reads as
    // a workflow of no steps. The alert beside it is what says otherwise.
    const panel = await mountPanel(9)

    await vi.waitFor(() => {
      expect(panel.find('[data-testid="workflow-description-error"]').exists()).toBe(true)
    })
    expect(panel.find('[data-testid="workflow-graph-view"]').exists()).toBe(false)
  })
})

/**
 * #87. Only the tool names and parameter labels on this page come from
 * Galaxy. The inputs, the jobs and their states, stdout, stderr and the
 * outputs all come from this server's own database, and a reader who opened
 * an analysis should not lose them because a proxy was briefly unwell.
 */
describe('the panel when Galaxy could not describe the workflow at all', () => {
  it('still shows the analysis, with the failure beside it rather than instead of it', async () => {
    // The revision nothing is registered for, so the description 404s.
    const panel = await mountPanel(9)

    await vi.waitFor(() => {
      expect(panel.find('[data-testid="workflow-description-error"]').exists(), 'the failure is reported').toBe(true)
    })
    expect(panel.text(), 'the inputs section survives').toContain('Inputs')
    expect(panel.text(), 'the jobs section survives').toContain('Jobs')
    expect(panel.text(), 'the outputs section survives').toContain('Outputs')
  })

  it('keeps the long-standing label for the jobs, which no revision has been described to place', async () => {
    // R7 of !231's review. With the description failed, the steps read `{}`
    // and every step would read "not of the revision shown" — a claim no
    // revision has been asked to back, and the failure alert above already
    // says tool names are unavailable.
    const panel = await mountPanel(9)

    await vi.waitFor(() => {
      expect(panel.find('[data-testid="workflow-description-error"]').exists()).toBe(true)
    })
    expect(panel.find('[data-testid^="job-trigger-"]').text()).toBe('no tool name - no tool version')
    expect(panel.find('[data-testid^="job-trigger-"]').text()).not.toContain('not of the revision shown')
  })
})

/**
 * #87, #96. This panel has no submit and the jobs it describes have already
 * run, so nothing here is ever blocked. What it owes the reader is that a
 * tool it could not read is visibly that, rather than a step that renders
 * nothing and looks like a tool with no parameters.
 */
describe('a step whose tool the panel could not read', () => {
  /**
   * Open an accordion trigger whose label contains `label`, and answer with
   * the panel it controls. Reka unmounts a collapsed panel rather than
   * hiding it, so the job has to be opened before its Parameters trigger
   * exists at all.
   */
  async function open(panel: Awaited<ReturnType<typeof mountPanel>>, label: string) {
    const trigger = await vi.waitFor(() => {
      const found = panel.findAll('button').find(candidate => candidate.text().includes(label))
      expect(found, `"${label}" is on the page`).toBeDefined()
      return found!
    })
    await trigger.trigger('click')
    const panelId = trigger.attributes('aria-controls')
    return vi.waitFor(() => {
      const element = panel.element.querySelector(`[id="${panelId}"]`)
      expect(element, `"${label}" opened its panel`).not.toBeNull()
      return element!
    })
  }

  /**
   * Open the job, then its Parameters section, and answer with what that
   * renders.
   *
   * `jobLabel` is what the job's own header reads: the tool's name and
   * version when the definition arrived, and the panel's long-standing
   * "no tool name - no tool version" when it did not. That fallback is not
   * this ticket's to change — it predates the one composable and is what
   * a failed tool fetch produced before it too — but it is why the header
   * cannot be looked up by the tool's name in both cases.
   */
  async function parametersPanel(panel: Awaited<ReturnType<typeof mountPanel>>, jobLabel: string) {
    await open(panel, jobLabel)
    return open(panel, 'Parameters')
  }

  it('shows what was sent by its raw parameter names, saying why there are no labels', async () => {
    unavailableTools = [{ toolId: TOOL.id, toolVersion: TOOL.version, reason: 'unreachable' }]
    const panel = await mountPanel(7)

    const body = await parametersPanel(panel, 'no tool name')

    await vi.waitFor(() => {
      expect(body.textContent).toContain('could not be read from Galaxy')
      expect(body.textContent, 'the raw parameter name stands in for the label').toContain('quality_cutoff')
      // A conditional decodes to a nested object, which Vue interpolates as
      // `[object Object]` unless it is stringified.
      expect(body.textContent, 'a nested value is readable').toContain('{"mode":"fast"}')
    })
  })

  it('shows the label when the tool did arrive', async () => {
    const panel = await mountPanel(7)

    const body = await parametersPanel(panel, 'seqtk_seq')

    await vi.waitFor(() => {
      expect(body.textContent).toContain('Quality cutoff')
    })
    expect(body.textContent).not.toContain('could not be read from Galaxy')
  })

  it('keeps the long-standing label for such a job, which is of the revision shown', async () => {
    // R6 of !231's review. The honest "step N - not of the revision shown"
    // label is for rows the revision cannot place; a step it declares whose
    // tool could not be read is of the revision, and relabelling it would
    // blame a revision for a tool fetch that failed. Pinned once the
    // description has arrived, which is when the relabelling could happen.
    unavailableTools = [{ toolId: TOOL.id, toolVersion: TOOL.version, reason: 'unreachable' }]
    const panel = await mountPanel(7)

    await vi.waitFor(() => {
      // The graph only draws once the description has arrived, so this
      // waits for the very thing the label depends on.
      expect(panel.find('[data-testid="workflow-node-2"]').exists()).toBe(true)
    })
    expect(panel.find('[data-testid^="job-trigger-"]').text()).toBe('no tool name - no tool version')
    expect(panel.find('[data-testid^="job-trigger-"]').text()).not.toContain('not of the revision shown')
  })
})

/**
 * #84 records one job row per element of a mapped step, all of them carrying
 * the one step's `order_index`. The jobs accordion was keyed by `step_id` in
 * three places — the item's `value`, `jobsMap` and `jobDetailsAccordionItems`
 * — so a step that mapped over thirty inputs rendered thirty entries sharing
 * one value, and the map kept whichever row arrived last. A live defect in
 * the analysis history, and the reason #90 extracts this block rather than
 * reusing it as it stood (AC8).
 */
describe('a step that mapped over a collection', () => {
  /** Every job entry of the jobs accordion, by the trigger that opens it. */
  function jobTriggers(panel: Awaited<ReturnType<typeof mountPanel>>) {
    return panel.findAll('[data-testid^="job-trigger-"]')
  }

  it('lists every one of its jobs, not just the last row to arrive', async () => {
    const panel = await mountPanel(10)

    // The mapped step's three, and the one job of the step after it.
    await vi.waitFor(() => {
      expect(jobTriggers(panel)).toHaveLength(4)
    })
  })

  it('gives each job its own state', async () => {
    const panel = await mountPanel(10)

    await vi.waitFor(() => {
      expect(panel.findAll('[data-testid="galaxy-status"]')).toHaveLength(4)
    })
    // In the order the rows are listed, which is by step and then by the job
    // row's own id rather than by whatever order Postgres answered in —
    // `jobs(*)` carries no `ORDER BY`.
    expect(panel.findAll('[data-testid="galaxy-status"]').map(icon => icon.attributes('data-state')))
      .toEqual(['ok', 'error', 'running', 'paused'])
  })

  it('names each job so a reader can tell three runs of one tool apart', async () => {
    const panel = await mountPanel(10)

    await vi.waitFor(() => {
      expect(jobTriggers(panel)).toHaveLength(4)
    })
    const labels = jobTriggers(panel).map(trigger => trigger.text())
    expect(labels[0]).toContain('1 of 3')
    expect(labels[2]).toContain('3 of 3')
    expect(new Set(labels).size).toBe(4)
    // And the step that ran once is not numbered: "1 of 1" beside a single
    // job is a count of nothing.
    expect(labels[3]).not.toContain('of')
  })

  it('opens the job that was pressed, not another of the same step', async () => {
    // The sharpest form of the defect: with one shared value, pressing any of
    // the three opened all of them, and every one showed the last row's
    // stdout.
    const panel = await mountPanel(10)

    await vi.waitFor(() => {
      expect(jobTriggers(panel)).toHaveLength(4)
    })
    await jobTriggers(panel)[1]!.trigger('click')

    const stdout = await vi.waitFor(() => {
      const trigger = panel.findAll('button').find(candidate => candidate.text().includes('Stdout'))
      expect(trigger, 'the opened job offers its stdout').toBeDefined()
      return trigger!
    })
    await stdout.trigger('click')

    await vi.waitFor(() => {
      expect(panel.text()).toContain('second element')
    })
    expect(panel.text()).not.toContain('third element')
  })
})

/**
 * #90. The marks come from this application's own job rows, and the panel is
 * where the jobs and the canvas meet: the graph's own suite proves it draws
 * what it is handed, and this proves it is handed the analysis's.
 */
describe('the graph following a running invocation', () => {
  /** The details region of the graph view, which is where a selected step's jobs go. */
  function detail(panel: Awaited<ReturnType<typeof mountPanel>>) {
    return panel.find('[data-testid="graph-detail-panel"]')
  }

  async function selectNode(panel: Awaited<ReturnType<typeof mountPanel>>, stepId: string) {
    const node = await vi.waitFor(() => {
      const found = panel.find(`.vue-flow__node[data-id="${stepId}"]`)
      expect(found.exists(), `step ${stepId} is on the canvas`).toBe(true)
      return found
    })
    await node.trigger('click')
    await nextTick()
  }

  it('colours the nodes with the states of the analysis\'s own job rows', async () => {
    const panel = await mountPanel(7)

    await vi.waitFor(() => {
      expect(panel.find('[data-testid="workflow-node-2"]').attributes('data-state')).toBe('succeeded')
    })
    // AC6: the input step runs no job, so it is never coloured by run state.
    expect(panel.find('[data-testid="workflow-node-1"]').attributes('data-state')).toBe('unmarked')
  })

  it('takes the mapped step\'s count from every one of its rows', async () => {
    const panel = await mountPanel(10)

    await vi.waitFor(() => {
      expect(panel.find('[data-testid="node-count-2"]').text()).toBe('1/3 Succeeded, 1 Failed, 1 Running')
    })
    expect(panel.find('[data-testid="workflow-node-3"]').attributes('data-state')).toBe('paused')
    // One job, so no count badge: the node's own colour already says it.
    expect(panel.find('[data-testid="node-count-3"]').exists()).toBe(false)
  })

  it('shows a selected step\'s jobs in the same block the list below uses', async () => {
    // AC7. Not a second per-job panel beside the canvas: the same component,
    // handed one step's rows instead of all of them (Q7).
    const panel = await mountPanel(10)
    await selectNode(panel, '2')

    // The mapped step's three rows, and **not** the fourth, which belongs to
    // the step after it.
    await vi.waitFor(() => {
      expect(detail(panel).findAll('[data-testid^="job-trigger-"]')).toHaveLength(3)
    })
    expect(detail(panel).text()).not.toContain('downstream')
  })

  it('offers no jobs at all for a step that runs none', async () => {
    // An input step has no job rows and never will, so "no jobs recorded
    // yet" would be a promise it is still to come.
    const panel = await mountPanel(10)
    await selectNode(panel, '1')

    await vi.waitFor(() => {
      expect(detail(panel).text()).toContain('Reads')
    })
    expect(detail(panel).findAll('[data-testid^="job-trigger-"]')).toHaveLength(0)
    expect(detail(panel).find('[data-testid="no-jobs"]').exists()).toBe(false)
  })
})

/** The report of unplaced job rows, once the description has arrived and it is on the page. */
async function unplacedReport(panel: Awaited<ReturnType<typeof mountPanel>>) {
  return vi.waitFor(() => {
    const found = panel.find('[data-testid="unplaced-jobs"]')
    expect(found.exists(), 'the report is on the page').toBe(true)
    return found
  })
}

/**
 * #120. A job row naming no step of the revision being described is dropped
 * from the marks on purpose — losing the whole canvas over one unplaceable
 * row would cost a reader far more — but the drop may not go unmentioned: a
 * non-zero count is the evidence that the revision shown is not the one that
 * ran, which is exactly when the rows that *are* placed mark the wrong
 * steps and the jobs list names a job with another step's tool.
 */
describe('a job row naming no step of the revision described', () => {
  it('is reported rather than dropped in silence, saying how many rows and which step ids', async () => {
    const panel = await mountPanel(11)

    const alert = await unplacedReport(panel)
    expect(alert.find('[data-slot="title"]').text(), 'how many rows')
      .toBe('3 job rows cannot be placed on this revision')
    expect(alert.find('[data-slot="description"]').text(), 'which step ids').toMatch(/^Steps 7, 9 — /)
  })

  it('says one row in the singular', async () => {
    const panel = await mountPanel(13)

    const alert = await unplacedReport(panel)
    expect(alert.find('[data-slot="title"]').text()).toBe('1 job row cannot be placed on this revision')
  })

  it('says one step in the singular, however many rows name it', async () => {
    // Two rows, one step id: "Step" follows the step ids the description
    // lists, and "rows" the rows the title counts — each its own number.
    const panel = await mountPanel(14)

    const alert = await unplacedReport(panel)
    expect(alert.find('[data-slot="title"]').text()).toBe('2 job rows cannot be placed on this revision')
    expect(alert.find('[data-slot="description"]').text()).toMatch(/^Step 7 — /)
  })

  it('says the revision shown may not be the one that ran', async () => {
    const panel = await mountPanel(11)

    await vi.waitFor(() => {
      expect(panel.find('[data-testid="unplaced-jobs"]').exists()).toBe(true)
    })
    expect(panel.find('[data-testid="unplaced-jobs"]').text()).toContain('may not be the one that ran')
  })

  it('names such a job by its step id in the list below, not by a missing tool', async () => {
    // A step the described revision does not declare has no tool to be named
    // by (`stepToTool[stepId]` misses), and "no tool name - no tool version"
    // would read as data this server lost rather than as a step of another
    // revision — the report above names step ids, so the list answers with
    // the same vocabulary. Still "1 of 2": the step that mapped still ran
    // twice, whatever revision its rows came from.
    const panel = await mountPanel(11)

    // The description has to arrive before the list can know the step is not
    // of it; until then every row keeps the long-standing fallback, which is
    // what a reader of a still-loading page sees.
    await vi.waitFor(() => {
      expect(panel.find('[data-testid="unplaced-jobs"]').exists()).toBe(true)
    })
    const triggers = panel.findAll('[data-testid^="job-trigger-"]')
    expect(triggers).toHaveLength(3)
    expect(triggers[0]!.text()).toContain('step 7 - not of the revision shown · 1 of 2')
    expect(triggers[1]!.text()).toContain('step 7 - not of the revision shown · 2 of 2')
    expect(triggers[2]!.text()).toContain('step 9 - not of the revision shown')
    expect(triggers[2]!.text()).not.toContain('of 3')
  })

  it('declares nothing when the analysis\'s recorded revision matches its rows', async () => {
    const panel = await mountPanel(7)

    await vi.waitFor(() => {
      expect(panel.find('[data-testid="workflow-node-2"]').exists()).toBe(true)
    })
    expect(panel.find('[data-testid="unplaced-jobs"]').exists()).toBe(false)
  })

  it('is said once, between the graph it bears on and the jobs list it bears on', async () => {
    // R8 of !231's review. The issue left "where it is said" to decide, and
    // this MR decides: under the graph, whose marks place what they can,
    // and above the jobs list, which names a job by the described
    // revision's tool. Pinned by document order, so moving the alert past
    // either surface fails.
    const panel = await mountPanel(11)

    const alert = await unplacedReport(panel)
    expect(panel.findAll('[data-testid="unplaced-jobs"]'), 'said once').toHaveLength(1)

    const before = panel.find('[data-testid="workflow-graph-view"]')
    const after = panel.findAll('[data-testid^="job-trigger-"]')[0]!
    const precedes = (a: { element: Element }, b: { element: Element }) =>
      Boolean(a.element.compareDocumentPosition(b.element) & Node.DOCUMENT_POSITION_FOLLOWING)
    expect(precedes(before, alert), 'the graph comes first, the report beside it').toBe(true)
    expect(precedes(alert, after), 'the report comes before the jobs list').toBe(true)
  })
})

/**
 * #120, R1. A job row naming a step the revision declares as an input is
 * placed nowhere either: an input step runs no job of its own and is drawn
 * unmarked whatever its rows say, so the row influences no mark — and it is
 * the same evidence of a revision disagreement as a row naming no step at
 * all, since the revision that ran had a tool at that index.
 */
describe('a job row naming an input step of the revision described', () => {
  it('is reported, since an input step cannot have run it', async () => {
    const panel = await mountPanel(12)

    const alert = await unplacedReport(panel)
    expect(alert.find('[data-slot="title"]').text()).toBe('1 job row cannot be placed on this revision')
    expect(alert.find('[data-slot="description"]').text()).toMatch(/^Step 1 — /)
  })

  it('names that job by its step id in the list below, and the tool step\'s job by its tool', async () => {
    const panel = await mountPanel(12)

    // The tool's name arrives with the description, which is also what the
    // list needs before it can say a step is not of the revision shown.
    await vi.waitFor(() => {
      expect(panel.find('[data-testid="job-trigger-99"]').text()).toBe('seqtk_seq - 1.3')
    })
    expect(panel.find('[data-testid="job-trigger-88"]').text()).toBe('step 1 - not of the revision shown')
  })

  it('still draws the input step unmarked, and the tool step with its own job', async () => {
    const panel = await mountPanel(12)

    await vi.waitFor(() => {
      expect(panel.find('[data-testid="workflow-node-2"]').attributes('data-state')).toBe('succeeded')
    })
    expect(panel.find('[data-testid="workflow-node-1"]').attributes('data-state')).toBe('unmarked')
  })
})

/**
 * #119, R9. A subworkflow step is drawn unmarked exactly like an input
 * step, but the rows at its index are not the same evidence: they are the
 * jobs of the steps inside it, which the revision that ran really did run
 * there. So they must stay placed — no report — and the list must not name
 * them "not of the revision shown", or the list and the report would
 * disagree about one and the same row.
 */
describe('a job row at a subworkflow step of the revision described', () => {
  it('declares nothing, and names the job as one the subworkflow ran', async () => {
    const panel = await mountPanel(15)

    await vi.waitFor(() => {
      expect(panel.find('[data-testid="workflow-node-4"]').exists()).toBe(true)
    })
    expect(panel.find('[data-testid="unplaced-jobs"]').exists()).toBe(false)
    // The step, not the row, names the job (#100), and a subworkflow step
    // runs no tool of its own — so the long-standing fallback, never the
    // unplaced vocabulary, which the report just said nothing about.
    expect(panel.find('[data-testid="job-trigger-155"]').text()).toBe('no tool name - no tool version')
    expect(panel.find('[data-testid="job-trigger-155"]').text()).not.toContain('not of the revision shown')
    // Like an input step, it is drawn unmarked whatever its rows say: the
    // jobs are the steps inside it, not the step's own.
    expect(panel.find('[data-testid="workflow-node-4"]').attributes('data-state')).toBe('unmarked')
  })
})

/**
 * #343. The analysis page keeps one panel mounted while the route moves from
 * one analysis to another, so every list the panel shows must follow its
 * `analysisId` prop, not the id it was mounted with.
 */
describe('the panel when its analysis changes', () => {
  it('reads the inputs, the jobs and the outputs of the new analysis', async () => {
    const Host = defineComponent({
      components: { UApp, AnalysisHistoryPanel },
      props: { analysisId: { type: Number, required: true } },
      template: `<UApp><AnalysisHistoryPanel :analysis-id="analysisId" /></UApp>`,
    })
    const host = await mountSuspended(Host, { props: { analysisId: 20 } })

    await vi.waitFor(() => {
      expect(host.text()).toContain('input of analysis 20')
      expect(host.text()).toContain('output of analysis 20')
      expect(host.find('[data-testid="job-trigger-201"]').exists()).toBe(true)
    })

    await host.setProps({ analysisId: 21 })

    await vi.waitFor(() => {
      expect(host.text()).toContain('input of analysis 21')
      expect(host.text()).toContain('output of analysis 21')
      expect(host.find('[data-testid="job-trigger-211"]').exists()).toBe(true)
    })
    expect(host.text()).not.toContain('input of analysis 20')
    expect(host.find('[data-testid="job-trigger-201"]').exists()).toBe(false)
  })
})

/**
 * #343. A failed read of the analysis was shown nowhere: the panel drew its
 * Inputs, Jobs and Outputs headings over nothing. It is said beside the rest
 * of the panel, as the description's failure is, since the inputs and the
 * outputs are read on their own and still arrive.
 */
describe('the panel when the analysis cannot be read', () => {
  it('says so, with the error, and still shows the inputs and the outputs', async () => {
    failingAnalyses.add(30)
    const panel = await mountPanel(30)

    await vi.waitFor(() => {
      expect(panel.find('[data-testid="analysis-read-error"]').exists()).toBe(true)
    })
    expect(panel.find('[data-testid="analysis-read-error"]').text()).toContain('The analysis could not be read')
    expect(panel.find('[data-testid="analysis-read-error"]').text()).toContain('analysis 30 could not be read')
    await vi.waitFor(() => {
      expect(panel.text()).toContain('input of analysis 30')
      expect(panel.text()).toContain('output of analysis 30')
    })
  })

  it('reads the analysis again on Retry, and drops the alert once it arrives', async () => {
    failingAnalyses.add(30)
    const panel = await mountPanel(30)

    await vi.waitFor(() => {
      expect(panel.find('[data-testid="retry-analysis-read"]').exists()).toBe(true)
    })
    expect(panel.find('[data-testid="job-trigger-1"]').exists()).toBe(false)

    failingAnalyses.delete(30)
    await panel.find('[data-testid="retry-analysis-read"]').trigger('click')

    await vi.waitFor(() => {
      expect(panel.find('[data-testid="job-trigger-1"]').exists()).toBe(true)
    })
    expect(panel.find('[data-testid="analysis-read-error"]').exists()).toBe(false)
  })

  it('shows Retry as busy while the read it started is in flight (R2)', async () => {
    failingAnalyses.add(31)
    const panel = await mountPanel(31)

    await vi.waitFor(() => {
      expect(panel.find('[data-testid="retry-analysis-read"]').exists()).toBe(true)
    })
    expect(panel.find('[data-testid="retry-analysis-read"]').attributes('disabled')).toBeUndefined()

    let release: (() => void) | undefined
    holdNextRead = (r) => {
      release = r
    }
    await panel.find('[data-testid="retry-analysis-read"]').trigger('click')

    await vi.waitFor(() => {
      expect(release).toBeDefined()
      expect(panel.find('[data-testid="retry-analysis-read"]').attributes('disabled')).toBeDefined()
    })

    release!()
    await vi.waitFor(() => {
      expect(panel.find('[data-testid="retry-analysis-read"]').attributes('disabled')).toBeUndefined()
    })
  })

  it('still gives a message when the read rejects with something other than an Error (R3)', async () => {
    stringRejectingAnalyses.add(32)
    const panel = await mountPanel(32)

    await vi.waitFor(() => {
      expect(panel.find('[data-testid="analysis-read-error"]').exists()).toBe(true)
    })
    expect(panel.find('[data-testid="analysis-read-error"]').text()).toContain('analysis 32 answered with a bare string')
  })
})

/**
 * #343, review R4. The page's realtime handler invalidates the analysis's
 * entry, and a read that fails then leaves Colada's earlier answer in place
 * beside the error: the jobs below are still the analysis's, but their states
 * may have moved on, so the alert says what is shown is out of date rather
 * than that the analysis could not be read at all.
 */
describe('the panel when a later read of the analysis fails', () => {
  it('keeps the earlier analysis, saying it may be out of date', async () => {
    const panel = await mountPanel(40)

    await vi.waitFor(() => {
      expect(panel.find('[data-testid="job-trigger-1"]').exists()).toBe(true)
    })
    expect(panel.find('[data-testid="analysis-read-error"]').exists()).toBe(false)

    failingAnalyses.add(40)
    queryCache!.invalidateQueries({ key: SUPABASE_ANALYSES_QUERY_KEYS.byIdWithDetails(40) }).catch(() => {})

    await vi.waitFor(() => {
      expect(panel.find('[data-testid="analysis-read-error"]').exists()).toBe(true)
    })
    const alert = panel.find('[data-testid="analysis-read-error"]')
    expect(alert.find('[data-slot="title"]').text()).toBe('The analysis could not be read again')
    expect(alert.find('[data-slot="description"]').text())
      .toBe('analysis 40 could not be read — what is shown below may be out of date.')
    expect(panel.find('[data-testid="job-trigger-1"]').exists()).toBe(true)
  })

  it('still says the analysis could not be read when nothing has arrived', async () => {
    failingAnalyses.add(41)
    const panel = await mountPanel(41)

    await vi.waitFor(() => {
      expect(panel.find('[data-testid="analysis-read-error"]').exists()).toBe(true)
    })
    const alert = panel.find('[data-testid="analysis-read-error"]')
    expect(alert.find('[data-slot="title"]').text()).toBe('The analysis could not be read')
    expect(alert.find('[data-slot="description"]').text()).toBe('analysis 41 could not be read')
  })
})
