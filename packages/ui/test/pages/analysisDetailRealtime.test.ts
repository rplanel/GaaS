import type { analysisInputsViewByIdQuery, analysisOutputsViewByIdQuery } from '#imports'
import type { VueWrapper } from '@vue/test-utils'
import { UApp } from '#components'
import { SUPABASE_ANALYSES_QUERY_KEYS } from '#imports'
import { mockNuxtImport, mountSuspended } from '@nuxt/test-utils/runtime'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { ref } from 'vue'
import AnalysisHistoryPanel from '../../app/components/analysis/AnalysisHistoryPanel.vue'
import AnalysisDetailPage from '../../app/pages/analyses/[analysisId].vue'

/** The analysis the page is opened on; each test picks its own id so none meets another's cache entry. */
const analysisIdParam = ref('7')

mockNuxtImport('useRoute', () => () => ({ params: { analysisId: analysisIdParam.value } }))

/** A table listener a channel registered, the rows it asked for, and whether the channel has been removed since. */
interface TableListener {
  channelName: string
  table: string
  filter: string | undefined
  onChange: () => void
  removed: boolean
}

/** The name of every channel opened on the client, once per `channel(...)` call. */
const openedChannels: string[] = []
/** Every table listener registered on any channel, removed ones included. */
const tableListeners: TableListener[] = []

/**
 * The Supabase client, reduced to its realtime half: it records each channel
 * opened, and the table and filter each listens to, and removing a channel
 * silences its listeners. The page and its panel hand it to queries that are faked below,
 * so nothing else of the client is reached.
 */
const fakeSupabase = {
  channel(channelName: string) {
    openedChannels.push(channelName)
    const listeners: TableListener[] = []
    const channel = {
      listeners,
      on(_event: 'postgres_changes', binding: { table: string, filter?: string }, onChange: () => void) {
        const listener = { channelName, table: binding.table, filter: binding.filter, onChange, removed: false }
        listeners.push(listener)
        tableListeners.push(listener)
        return channel
      },
      subscribe() {
        return channel
      },
    }
    return channel
  },
  removeChannel(channel: { listeners: TableListener[] }) {
    for (const listener of channel.listeners)
      listener.removed = true
  },
}

mockNuxtImport('useSupabaseClient', () => () => fakeSupabase as never)

/**
 * A change to a row of the open analysis: every channel still listening to
 * the table hears it. Which rows reach a channel is Supabase's to decide from
 * the filter, so this fake applies none, and the tests open one analysis only.
 */
function changeRowIn(table: string) {
  for (const listener of tableListeners) {
    if (listener.table === table && !listener.removed)
      listener.onChange()
  }
}

/**
 * The navbar's buttons carry an icon and no label, and are told apart by
 * their icon as the rendered markup spells it — the page's source writes
 * `i-lucide-pen`, which Nuxt UI renders as the class `lucide:pen`.
 */
function buttonWithIcon(mounted: VueWrapper, icon: string) {
  return mounted.findAll('button').find(candidate => candidate.html().includes(icon))
}

/** How many times the page's own analysis query ran: its realtime handler invalidates it. */
let pageQueryRuns = 0
/** The analysis's name as stored: a rename made elsewhere changes it. */
let storedName = 'run'
/** Set, the page's analysis cannot be read, as when the network fails after a change. */
let pageQueryFails = false

mockNuxtImport('analysisByIdWithOutputsAndWorkflowsQuery', () => ({ id }: { id: number }) => ({
  key: SUPABASE_ANALYSES_QUERY_KEYS.byIdWithOutputsAndWorkflows(id, true, true),
  query: async () => {
    pageQueryRuns++
    if (pageQueryFails)
      throw new Error('the analysis could not be read')
    return {
      id,
      name: storedName,
      created_at: '2026-10-22T10:00:00Z',
      workflows: { id: 1, name: 'Satellite Finder', name_key: 'satelliteFinder', version_key: '0.11' },
      analysis_outputs: [],
    }
  },
}))

/**
 * How many times the history panel's analysis query ran. The panel leaves it
 * to the page's handler, whose `byId` key takes it in (#188).
 */
let panelAnalysisQueryRuns = 0

mockNuxtImport('analysisByIdWithDetailsQuery', () => ({ id }: { id: number }) => ({
  key: SUPABASE_ANALYSES_QUERY_KEYS.byIdWithDetails(id),
  query: async () => {
    panelAnalysisQueryRuns++
    return {
      id,
      name: 'run',
      state: 'running',
      parameters: {},
      workflow_revision: 3,
      workflows: { id: 1, galaxy_id: 'galaxy-wf-1', revision: 3 },
      jobs: [],
      analysis_outputs: [],
    }
  },
}))

/** How many times the history panel's inputs query ran: only the panel's realtime handler reads it again. */
let panelInputsQueryRuns = 0
/** How many times the history panel's outputs query ran: only the panel's realtime handler reads it again. */
let panelOutputsQueryRuns = 0

/**
 * The panel's inputs and outputs, under their real factories' keys and stale
 * time. Both keys sit outside the analysis's own, so the page's handler never
 * reaches them, and a run after a change can only be the panel's handler.
 */
/** Set, the panel's list cannot be read, as when the network fails after a change. */
const panelListUnreadable = { inputs: false, outputs: false }

mockNuxtImport<typeof analysisInputsViewByIdQuery>('analysisInputsViewByIdQuery', original => options => ({
  ...original(options),
  query: async () => {
    panelInputsQueryRuns++
    if (panelListUnreadable.inputs)
      throw new Error('the inputs could not be read')
    return []
  },
}))
mockNuxtImport<typeof analysisOutputsViewByIdQuery>('analysisOutputsViewByIdQuery', original => options => ({
  ...original(options),
  query: async () => {
    panelOutputsQueryRuns++
    if (panelListUnreadable.outputs)
      throw new Error('the outputs could not be read')
    return []
  },
}))

/** The revision's description plays no part here: a workflow of no steps, never asked of Galaxy. */
mockNuxtImport('useGalaxyWorkflowDescription', () => () => ({
  workflowSteps: ref({}),
  isLoading: ref(false),
  retry: () => {},
  error: ref(undefined),
}) as never)

let wrapper: VueWrapper | undefined

/**
 * The page with its real history panel, which listen to the same three
 * tables. The panel's lists and the child route stay out: they open no channel.
 */
async function mountPageWithPanel(analysisId: string) {
  analysisIdParam.value = analysisId
  const panelInputsQueryRunsBefore = panelInputsQueryRuns
  const panelOutputsQueryRunsBefore = panelOutputsQueryRuns
  wrapper = await mountSuspended({
    components: { UApp, AnalysisDetailPage },
    template: '<UApp><AnalysisDetailPage /></UApp>',
  }, {
    global: {
      stubs: { NuxtPage: true, GalaxyAnalysisIoDatasetsList: true, GalaxyAnalysisJobs: true },
    },
  })
  // The panel is mounted once it has asked for its inputs and outputs; until
  // then only the page's channels could have been opened.
  await vi.waitFor(() => {
    expect(panelInputsQueryRuns).toBeGreaterThan(panelInputsQueryRunsBefore)
    expect(panelOutputsQueryRuns).toBeGreaterThan(panelOutputsQueryRunsBefore)
  })
}

afterEach(() => {
  // The composable keeps its channels in module state, so a mount left
  // behind would hand the next test channels it never opened.
  wrapper?.unmount()
  wrapper = undefined
  openedChannels.length = 0
  tableListeners.length = 0
  storedName = 'run'
})

describe('analysis page realtime channels', () => {
  // The page and the history panel it mounts listen to the same tables, so
  // they share a channel per table; under two sets of names the page held six
  // (#170). Each listens to the open analysis's rows alone, not to every
  // analysis of the user's (#205), and nothing listens to `histories`.
  it('opens one channel per table for the page and its history panel together, each on the open analysis\'s rows', async () => {
    await mountPageWithPanel('7')

    expect([...openedChannels].sort()).toEqual([
      'galaxy:analyses:7',
      'galaxy:analysis_outputs:7',
      'galaxy:jobs:7',
    ])
    expect(tableListeners.map(({ table, filter }) => [table, filter]).sort()).toEqual([
      ['analyses', 'id=eq.7'],
      ['analysis_outputs', 'analysis_id=eq.7'],
      ['jobs', 'analysis_id=eq.7'],
    ])

    wrapper!.unmount()
    wrapper = undefined
    expect(tableListeners.every(listener => listener.removed)).toBe(true)
  })

  it.each([
    ['jobs', '9'],
    ['analysis_outputs', '10'],
  ])('reads the page and its history panel\'s lists again on a change to %s, inside their stale time', async (table, analysisId) => {
    // Colada judges staleness by `Date.now()`: frozen, every entry stays
    // fresh, so only a read that ignores the stale time passes (#188).
    vi.useFakeTimers({ toFake: ['Date'] })
    onTestFinished(() => {
      vi.useRealTimers()
    })
    await mountPageWithPanel(analysisId)
    const pageQueryRunsBefore = pageQueryRuns
    const panelAnalysisQueryRunsBefore = panelAnalysisQueryRuns
    const panelInputsQueryRunsBefore = panelInputsQueryRuns
    const panelOutputsQueryRunsBefore = panelOutputsQueryRuns

    changeRowIn(table)

    await vi.waitFor(() => {
      expect(pageQueryRuns).toBeGreaterThan(pageQueryRunsBefore)
      expect(panelAnalysisQueryRuns).toBeGreaterThan(panelAnalysisQueryRunsBefore)
      expect(panelInputsQueryRuns).toBeGreaterThan(panelInputsQueryRunsBefore)
      expect(panelOutputsQueryRuns).toBeGreaterThan(panelOutputsQueryRunsBefore)
    })
    // Once each, not more: the page's handler alone reads the panel's analysis,
    // since a second handler naming it would read it twice (!212, R2).
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(pageQueryRuns).toBe(pageQueryRunsBefore + 1)
    expect(panelAnalysisQueryRuns).toBe(panelAnalysisQueryRunsBefore + 1)
    expect(panelInputsQueryRuns).toBe(panelInputsQueryRunsBefore + 1)
    expect(panelOutputsQueryRuns).toBe(panelOutputsQueryRunsBefore + 1)
  })

  // An app on the layer may hand the panel another analysis without a remount:
  // its lists follow the prop, and so must its channels (!213, R2).
  it('moves the history panel\'s channels to the analysis its prop changes to', async () => {
    const panelAnalysisId = ref(21)
    wrapper = await mountSuspended({
      components: { UApp, AnalysisHistoryPanel },
      setup: () => ({ panelAnalysisId }),
      template: '<UApp><AnalysisHistoryPanel :analysis-id="panelAnalysisId" /></UApp>',
    }, {
      global: { stubs: { GalaxyAnalysisIoDatasetsList: true, GalaxyAnalysisJobs: true } },
    })
    await vi.waitFor(() => expect(openedChannels).toContain('galaxy:jobs:21'))

    panelAnalysisId.value = 22

    await vi.waitFor(() => expect(openedChannels).toContain('galaxy:jobs:22'))
    const listening = tableListeners.filter(listener => !listener.removed)
    expect(listening.map(({ channelName, filter }) => [channelName, filter]).sort()).toEqual([
      ['galaxy:analysis_outputs:22', 'analysis_id=eq.22'],
      ['galaxy:jobs:22', 'analysis_id=eq.22'],
    ])
  })

  // A rename made in another tab reaches the open page's header without a
  // refocus (#203). The history panel's lists hold no analysis field, so they
  // are left alone.
  it('shows a rename of the open analysis made elsewhere, inside the stale time', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    onTestFinished(() => {
      vi.useRealTimers()
    })
    storedName = 'first name'
    await mountPageWithPanel('14')
    await vi.waitFor(() => expect(wrapper!.text()).toContain('first name'))
    const pageQueryRunsBefore = pageQueryRuns
    const panelAnalysisQueryRunsBefore = panelAnalysisQueryRuns
    const panelInputsQueryRunsBefore = panelInputsQueryRuns
    const panelOutputsQueryRunsBefore = panelOutputsQueryRuns

    storedName = 'second name'
    changeRowIn('analyses')

    await vi.waitFor(() => expect(wrapper!.text()).toContain('second name'))
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(wrapper!.text()).not.toContain('first name')
    expect(pageQueryRuns).toBe(pageQueryRunsBefore + 1)
    expect(panelAnalysisQueryRuns).toBe(panelAnalysisQueryRunsBefore + 1)
    expect(panelInputsQueryRuns).toBe(panelInputsQueryRunsBefore)
    expect(panelOutputsQueryRuns).toBe(panelOutputsQueryRunsBefore)
  })

  // A change whose re-read fails leaves the failure as the entry's error,
  // never as an unhandled rejection (`packages/ui/AGENTS.md`; !211, R8).
  it('leaves no unhandled rejection when the analysis cannot be read again after a change', async () => {
    const rejections: unknown[] = []
    const onRejection = (reason: unknown) => {
      rejections.push(reason)
    }
    process.on('unhandledRejection', onRejection)
    onTestFinished(() => {
      process.off('unhandledRejection', onRejection)
      pageQueryFails = false
    })
    await mountPageWithPanel('11')
    const pageQueryRunsBefore = pageQueryRuns
    pageQueryFails = true

    changeRowIn('jobs')

    await vi.waitFor(() => expect(pageQueryRuns).toBeGreaterThan(pageQueryRunsBefore))
    // Node reports a rejection left unhandled once the microtasks have run.
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(rejections).toEqual([])
    // The earlier answer stays beside the error: the header keeps the name it
    // read and every action on the row (R3).
    expect(wrapper!.text()).toContain('run')
    for (const [label, icon] of [
      ['Rename', 'lucide:pen'],
      ['Sync now', 'refresh-cw'],
      ['Run again', 'refresh-ccw'],
      ['Delete', 'lucide:trash'],
    ] as const) {
      expect(buttonWithIcon(wrapper!, icon), `the page still offers ${label}`).toBeTruthy()
    }
  })

  it.each([
    ['inputs', '12'],
    ['outputs', '13'],
  ] as const)('leaves no unhandled rejection when the history panel\'s %s cannot be read again after a change', async (list, analysisId) => {
    const rejections: unknown[] = []
    const onRejection = (reason: unknown) => {
      rejections.push(reason)
    }
    process.on('unhandledRejection', onRejection)
    onTestFinished(() => {
      process.off('unhandledRejection', onRejection)
      panelListUnreadable[list] = false
    })
    await mountPageWithPanel(analysisId)
    const panelListQueryRuns = () => list === 'inputs' ? panelInputsQueryRuns : panelOutputsQueryRuns
    const panelListQueryRunsBefore = panelListQueryRuns()
    panelListUnreadable[list] = true

    changeRowIn('analysis_outputs')

    await vi.waitFor(() => expect(panelListQueryRuns()).toBeGreaterThan(panelListQueryRunsBefore))
    // Node reports a rejection left unhandled once the microtasks have run.
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(rejections).toEqual([])
  })
})
