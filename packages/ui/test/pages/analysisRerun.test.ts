import type { analysesListQuery, galaxyHealthQuery, galaxyInstanceQuery } from '#imports'
import { NuxtPage, UApp, UDashboardGroup } from '#components'
import {
  SUPABASE_ANALYSES_OUTPUTS_VIEW_QUERY_KEYS,
  SUPABASE_ANALYSES_QUERY_KEYS,
  SUPABASE_WORKFLOWS_QUERY_KEYS,
  useRouter,
} from '#imports'
import { mockNuxtImport, mountSuspended, registerEndpoint } from '@nuxt/test-utils/runtime'
import { useQueryCache } from '@pinia/colada'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { defineComponent, h } from 'vue'

/**
 * The page an analysis is started again from, on its real route (#345).
 *
 * Below the `lg` breakpoint it used to mount the Start form twice: its own
 * panel, and a copy in a slideover of its own. Each copy held its own state,
 * so what the reader typed lived only in the copy a dismissed slideover
 * threw away. The page now mounts one panel and reads no breakpoint. Below
 * `lg` it renders inside the analysis page's slideover, which renders
 * nothing else while the Start form is open.
 *
 * What that slideover does to the form across `lg` (a remount) and on
 * Escape (a dismissal) is #350's and is not held here.
 */

const GALAXY_WORKFLOW_ID = 'galaxy-wf-1'
const WORKFLOW_REVISION = 3
const workflowRow = { id: 1, name: 'A workflow', name_key: 'satelliteFinder', version_key: '0.11' }

/** How many times each read ran since the last mount. */
const reads = { analysis: 0, copy: 0, workflowRow: 0, datasets: 0, instance: 0, description: 0 }

/** Whether the page's read of the analysis fails instead of answering (#326). */
let analysisUnavailable = false

/**
 * The analysis page's "below lg", which it reads from media queries that
 * happy-dom does not answer from the viewport. `viewportIs` moves it with
 * the window.
 */
const belowLg = await vi.hoisted(async () => (await import('vue')).ref(false))
vi.mock('../../app/composables/useDefinedBreakpoints', () => ({
  useDefinedBreakpoints: () => ({ isSmallDesktopOrMobile: belowLg }),
}))

mockNuxtImport('useSupabaseClient', () => () => ({} as never))
mockNuxtImport('useSupabaseRealtime', () => () => undefined)
// The route chain runs the global auth middleware, which would send a
// session-less test to the sign-in page.
mockNuxtImport('navigateTo', () => () => undefined)

mockNuxtImport<typeof analysesListQuery>('analysesListQuery', original => options => ({
  ...original(options),
  query: async () => [],
}))

mockNuxtImport('analysisByIdWithOutputsAndWorkflowsQuery', () => ({ id }: { id: number }) => ({
  key: SUPABASE_ANALYSES_QUERY_KEYS.byIdWithOutputsAndWorkflows(id, true, true),
  query: async () => {
    reads.analysis += 1
    if (analysisUnavailable) {
      throw new Error('the analysis is unavailable')
    }
    return { id: 7, name: 'First run', created_at: '2026-09-23T10:00:00Z', workflows: workflowRow, analysis_outputs: [] }
  },
}))

/** The analysis the form seeds its copy from. */
mockNuxtImport('analysisByIdWithJobsQuery', () => ({ id }: { id: number }) => ({
  key: SUPABASE_ANALYSES_QUERY_KEYS.byIdWithJobs(id, true),
  query: async () => {
    reads.copy += 1
    return { id: 7, name: 'First run', parameters: {}, datamap: null, jobs: [] }
  },
}))

/** The results page reads the analysis by a key of its own; it renders "not found" here. */
mockNuxtImport('analysisByIdForResultsViewQuery', () => ({ id }: { id: number }) => ({
  key: SUPABASE_ANALYSES_QUERY_KEYS.byIdForResultsView(id),
  query: async () => null,
}))

mockNuxtImport('workflowByIdQuery', () => ({ id }: { id: number }) => ({
  key: SUPABASE_WORKFLOWS_QUERY_KEYS.byId(id),
  query: async () => {
    reads.workflowRow += 1
    return { id: 1, name: 'A workflow', galaxy_id: GALAXY_WORKFLOW_ID, revision: WORKFLOW_REVISION, definition: null }
  },
}))

mockNuxtImport('analysesOutputsViewQuery', () => () => ({
  key: SUPABASE_ANALYSES_OUTPUTS_VIEW_QUERY_KEYS.list(),
  query: async () => {
    reads.datasets += 1
    return []
  },
}))

// The composable that reads the description imports its query factory
// directly, so the endpoint is what stands in.
registerEndpoint(`/api/galaxy/workflows/${GALAXY_WORKFLOW_ID}/revisions/${WORKFLOW_REVISION}/description`, () => {
  reads.description += 1
  return { steps: {}, inputs: {}, workflowParameters: {}, tools: {}, unavailable: [] }
})

mockNuxtImport<typeof galaxyInstanceQuery>('galaxyInstanceQuery', original => options => ({
  ...original(options),
  query: async () => {
    reads.instance += 1
    return { url: 'https://galaxy.example.org', version_major: '22.05', version_minor: '1' }
  },
}))

mockNuxtImport<typeof galaxyHealthQuery>('galaxyHealthQuery', original => options => ({
  ...original(options),
  query: async () => ({ status: 'up', url: 'https://galaxy.example.org', maintenance: null }),
}))

/**
 * The history panel and the analyses list run queries and subscriptions of
 * their own that play no part here. The history's stub renders one control,
 * where the real panel has its Retry button and its dataset and job rows.
 */
const HistoryPanelStub = defineComponent({
  name: 'HistoryPanelStub',
  setup: () => () => h('button', { 'type': 'button', 'data-testid': 'history-control' }, 'Retry'),
})

/**
 * Put the window on `width` px before the page mounts: the duplicate this
 * file guards against was gated on a media query, which happy-dom answers
 * from the viewport a component finds when it mounts.
 */
async function viewportIs(width: number) {
  const dom = (window as unknown as { happyDOM: { setViewport: (viewport: { width: number, height: number }) => Promise<void> | void } }).happyDOM
  await dom.setViewport({ width, height: 600 })
  belowLg.value = width < 1024
}

let wrapper: Awaited<ReturnType<typeof mountSuspended>> | undefined
let queryCache: ReturnType<typeof useQueryCache> | undefined

/** Every mount in a file shares one Colada cache: forget its answers between tests. */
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

/** Mount a route under `/analyses` through its real parents, the way a reader reaches it. */
async function mountRoute(route: string) {
  wrapper = await mountSuspended({
    components: { UApp, UDashboardGroup, NuxtPage },
    template: '<UApp><UDashboardGroup><NuxtPage /></UDashboardGroup></UApp>',
  }, {
    route,
    attachTo: document.body,
    global: { stubs: { AnalysisHistoryPanel: HistoryPanelStub, AnalysisListPanel: true } },
  })
}

/** Mount the rerun route and wait for the form to hold the copy it seeds. */
async function mountRerunRoute() {
  await mountRoute('/analyses/7/rerun')
  await vi.waitFor(() => {
    expect(document.querySelector<HTMLInputElement>('input[name="name"]')?.value, 'the Start form holds the copy').toBe('Copy of First run')
  })
  await vi.waitFor(() => expect(reads.description, 'the form described the workflow').toBe(1))
}

const startForms = () => document.querySelectorAll('input[name="name"]')
const runPanels = () => document.querySelectorAll('[id$="workflow-run-panel"]')
const dialogs = () => document.querySelectorAll('[role="dialog"]')
const historyControl = () => document.querySelector('[data-testid="history-control"]')

beforeEach(async () => {
  for (const read of Object.keys(reads) as (keyof typeof reads)[]) {
    reads[read] = 0
  }
  analysisUnavailable = false
  await forgetCachedAnswers()
})

afterEach(async () => {
  wrapper?.unmount()
  wrapper = undefined
  document.body.innerHTML = ''
  await viewportIs(1280)
})

describe('the page an analysis is started again from', () => {
  it.each([390, 800])('mounts one Start form at %i px, alone in the analysis page\'s slideover', async (width) => {
    await viewportIs(width)
    await mountRerunRoute()

    expect(startForms(), 'one Start form').toHaveLength(1)
    expect(runPanels(), 'one panel id in the document').toHaveLength(1)
    expect(dialogs(), 'the analysis page\'s slideover is the one overlay').toHaveLength(1)
    expect(runPanels()[0]!.closest('[role="dialog"]'), 'the form is in that slideover').toBe(dialogs()[0])
    expect(historyControl(), 'the history is not rendered behind the form').toBeNull()
    expect(dialogs()[0]!.textContent, 'nor is the analysis header, which names the analysis').not.toContain('First run')
    expect(reads, 'each read sent once').toEqual({ analysis: 1, copy: 1, workflowRow: 1, datasets: 1, instance: 1, description: 1 })
  })

  it('mounts one Start form above lg, beside the history', async () => {
    await viewportIs(1280)
    await mountRerunRoute()

    expect(startForms(), 'one Start form').toHaveLength(1)
    expect(runPanels(), 'one panel id in the document').toHaveLength(1)
    expect(dialogs(), 'no overlay above lg').toHaveLength(0)
    expect(historyControl(), 'the history stays beside the form').toBeTruthy()
    expect(reads, 'each read sent once').toEqual({ analysis: 1, copy: 1, workflowRow: 1, datasets: 1, instance: 1, description: 1 })
  })

  it('shows the history in the slideover when no Start form is open', async () => {
    await viewportIs(800)
    await mountRoute('/analyses/7')
    await vi.waitFor(() => expect(historyControl(), 'the history rendered').toBeTruthy())

    expect(historyControl()!.closest('[role="dialog"]'), 'the history is in the slideover below lg').toBe(dialogs()[0])
    expect(startForms(), 'no Start form on the analysis itself').toHaveLength(0)
  })

  it('follows the route while the analysis page stays mounted', async () => {
    await viewportIs(800)
    await mountRoute('/analyses/7/results')
    await vi.waitFor(() => expect(historyControl(), 'the history is beside the results page').toBeTruthy())
    expect(historyControl()!.closest('[role="dialog"]'), 'in the slideover below lg').toBe(dialogs()[0])

    await useRouter().push('/analyses/7/rerun')
    await vi.waitFor(() => expect(startForms(), 'the Start form opened').toHaveLength(1))
    expect(historyControl(), 'the history stepped aside for the form').toBeNull()

    await useRouter().push('/analyses/7')
    await vi.waitFor(() => expect(historyControl(), 'the history is back once the form is gone').toBeTruthy())
    expect(startForms(), 'and the form with it').toHaveLength(0)
  })

  it('leaves for the analyses list when the panel\'s close button is pressed', async () => {
    await viewportIs(800)
    await mountRerunRoute()

    // The leading button in the panel's navbar is its close button.
    document.querySelector<HTMLButtonElement>('[id$="workflow-run-panel"] button')!.click()
    await vi.waitFor(() => expect(useRouter().currentRoute.value.path).toBe('/analyses'))
  })

  // #326. The page learns which workflow to start from the analysis, so a
  // failed read left it with no form and, below lg, nothing else either:
  // the analysis page renders only this page while the Start form is open.
  it.each([800, 1280])('says the analysis could not be read at %i px, and opens the Start form on retry', async (width) => {
    await viewportIs(width)
    analysisUnavailable = true
    await mountRoute('/analyses/7/rerun')

    const alert = await vi.waitFor(() => {
      const found = document.querySelector('[data-testid="rerun-analysis-error"]')
      expect(found, 'the failure is on screen').not.toBeNull()
      return found!
    })
    expect(alert.getAttribute('role')).toBe('alert')
    expect(alert.textContent).toContain('could not be read')
    expect(startForms(), 'no Start form without the workflow').toHaveLength(0)

    analysisUnavailable = false
    document.querySelector<HTMLButtonElement>('[data-testid="retry-rerun-analysis"]')!.click()
    await vi.waitFor(() => expect(startForms(), 'the Start form opened').toHaveLength(1))
    expect(document.querySelector('[data-testid="rerun-analysis-error"]')).toBeNull()
  })

  it('leaves for the analyses list from a failed read, by the panel\'s close button', async () => {
    await viewportIs(800)
    analysisUnavailable = true
    await mountRoute('/analyses/7/rerun')
    await vi.waitFor(() => expect(document.querySelector('[data-testid="rerun-analysis-error"]')).not.toBeNull())

    document.querySelector<HTMLButtonElement>('[id$="workflow-run-panel"] button')!.click()
    await vi.waitFor(() => expect(useRouter().currentRoute.value.path).toBe('/analyses'))
  })
})
