import type { analysisInputsViewByIdQuery, analysisOutputsViewByIdQuery } from '#imports'
import { UApp, UPageHeader } from '#components'
import { SUPABASE_ANALYSES_QUERY_KEYS, useToast } from '#imports'
import { mockNuxtImport, mountSuspended } from '@nuxt/test-utils/runtime'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ref } from 'vue'
import AnalysisDetailPage from '../../app/pages/analyses/[analysisId].vue'

/** The route parameter each test opens the page under; each picks its own id so none meets another's cache entry. */
const analysisIdParam = ref('20')

/** Both the analysis page and its results child ask for the route; they read the same params. */
mockNuxtImport('useRoute', () => () => ({ params: { analysisId: analysisIdParam.value } }))
mockNuxtImport('useSupabaseClient', () => () => ({} as never))
mockNuxtImport('useSupabaseRealtime', () => () => {})

/**
 * The arguments of every `push` a `useRouter()` caller made, read by the R5
 * test. The router itself stays live — Nuxt's own plugins call methods the
 * page never does — so the page's router is the real one with `push` shadowed
 * on top.
 */
const routerPushes = vi.hoisted(() => [] as string[][])
mockNuxtImport('useRouter', original => () => Object.create(original(), {
  push: {
    value: (to: string) => {
      routerPushes.push([to])
      return Promise.resolve()
    },
  },
}) as ReturnType<typeof original>)

/** Set in a test, the page draws its header in the slideover branch a narrow screen gets (R4). */
const narrowViewport = vi.hoisted(() => ({ on: false }))

// The page imports the composable by path, not through Nuxt's auto-imports,
// so the module itself is replaced; a computed keeps the test's choice
// readable from the render.
vi.mock('../../app/composables/useDefinedBreakpoints', async () => {
  const { computed } = await import('vue')
  return {
    useDefinedBreakpoints: () => ({
      isMobile: computed(() => false),
      isSmallDesktopOrMobile: computed(() => narrowViewport.on),
      isDesktop: computed(() => !narrowViewport.on),
    }),
  }
})

/** Set, the page's read fails with it; undefined, it answers. */
let analysisReadFailure: Error | undefined

/** Set, the page's read never answers: the read is still on its way. */
let analysisReadPending = false

/**
 * The query the page reads its analysis under, under its real key: the
 * navbar and the header the tests read live on it. It fails only when a
 * test asks it to, with the error whose failure the reader is then told
 * about, and hangs only while a test wants the read still on its way.
 */
mockNuxtImport('analysisByIdWithOutputsAndWorkflowsQuery', () => ({ id }: { id: number }) => ({
  key: SUPABASE_ANALYSES_QUERY_KEYS.byIdWithOutputsAndWorkflows(id, true, true),
  query: async () => {
    if (analysisReadFailure) {
      throw analysisReadFailure
    }
    if (analysisReadPending) {
      return new Promise<never>(() => {})
    }
    return {
      id,
      name: 'Integrons of E. coli',
      created_at: '2026-09-23T10:00:00Z',
      workflows: { id: 1, name: 'Integron Finder', name_key: 'integronFinder', version_key: '0.11' },
      analysis_outputs: [],
    }
  },
}))

/**
 * The query the history panel reads its analysis under, under its real key:
 * the panel's alert and its Retry live on it. It fails and hangs with the
 * page's read — both answer from the same database (#349, R1) — and answers
 * a row a test can recognise.
 */
mockNuxtImport('analysisByIdWithDetailsQuery', () => ({ id }: { id: number }) => ({
  key: SUPABASE_ANALYSES_QUERY_KEYS.byIdWithDetails(id),
  query: async () => {
    if (analysisReadFailure) {
      throw analysisReadFailure
    }
    if (analysisReadPending) {
      return new Promise<never>(() => {})
    }
    return {
      id,
      name: 'Integrons of E. coli',
      state: 'running',
      parameters: {},
      workflow_revision: 3,
      workflows: { id: 1, galaxy_id: 'galaxy-wf-1', revision: 3 },
      jobs: [],
      analysis_outputs: [],
    }
  },
}))

/** The panel's inputs and outputs lists, read under their real factories' keys and answered empty. */
mockNuxtImport<typeof analysisInputsViewByIdQuery>('analysisInputsViewByIdQuery', original => options => ({
  ...original(options),
  query: async () => [],
}))
mockNuxtImport<typeof analysisOutputsViewByIdQuery>('analysisOutputsViewByIdQuery', original => options => ({
  ...original(options),
  query: async () => [],
}))

/** The revision's description plays no part here: a workflow of no steps, never asked of Galaxy. */
mockNuxtImport('useGalaxyWorkflowDescription', () => () => ({
  workflowSteps: ref({}),
  isLoading: ref(false),
  retry: () => {},
  error: ref(undefined),
}) as never)

/** The page, without its panel and its results child, which run none of what is asserted here. */
async function mountPage() {
  return mountSuspended({
    components: { UApp, AnalysisDetailPage },
    template: '<UApp><AnalysisDetailPage /></UApp>',
  }, { global: { stubs: { NuxtPage: true, AnalysisHistoryPanel: true } } })
}

/**
 * The page with its real history panel, whose Retry a reader presses once
 * both reads have failed (R1). The panel's lists and jobs stay out: they
 * render nothing these tests read.
 */
async function mountPageWithPanel() {
  return mountSuspended({
    components: { UApp, AnalysisDetailPage },
    template: '<UApp><AnalysisDetailPage /></UApp>',
  }, { global: { stubs: { NuxtPage: true, GalaxyAnalysisIoDatasetsList: true, GalaxyAnalysisJobs: true } } })
}

/**
 * The navbar's buttons carry an icon and no label, and are told apart by
 * their icon as the rendered markup spells it — Nuxt UI renders the source's
 * `i-lucide-pen` as the class `lucide:pen`: Rename is the only `lucide:pen`;
 * Sync now the only `refresh-cw` ("Run Again" next to it is `refresh-ccw`);
 * Delete the only `lucide:trash`; the close button the only `lucide:x`.
 */
function buttonWithIcon(mounted: Awaited<ReturnType<typeof mountPage>>, icon: string) {
  return mounted.findAll('button').find(candidate => candidate.html().includes(icon))
}

/** The four actions the navbar offers a reader with the analysis in hand, by the icon that names each. */
const ACTIONS = [
  ['Rename', 'lucide:pen'],
  ['Sync now', 'refresh-cw'],
  ['Run again', 'refresh-ccw'],
  ['Delete', 'lucide:trash'],
] as const

/** The icon that names the close button, the reader's way out of the page. */
const CLOSE_ICON = 'lucide:x'

/**
 * The header's title element: the `UPageHeader`'s `h1` — not the navbar's,
 * which Nuxt UI renders empty above it when no title is given.
 */
function headerTitleOf(mounted: Awaited<ReturnType<typeof mountPage>>) {
  return mounted.findComponent(UPageHeader).find('h1')
}

describe('the analysis page while its read is on its way, failed, or read', () => {
  let page: Awaited<ReturnType<typeof mountPage>> | undefined

  beforeEach(() => {
    analysisReadFailure = undefined
    analysisReadPending = false
    routerPushes.length = 0
  })

  afterEach(() => {
    page?.unmount()
    page = undefined
    narrowViewport.on = false
    // A toast is kept in app-wide state, so the next mount's `UApp` would show
    // this test's again.
    useToast().clear()
    document.body.innerHTML = ''
  })

  // The read landed, so the page knows the analysis: its name in the header,
  // the date it was created, and every action that acts on the row.
  it('offers the analysis\'s actions once it is read', async () => {
    analysisIdParam.value = '20'
    page = await mountPage()

    await vi.waitFor(() => expect(page!.text()).toContain('Integrons of E. coli'))
    // The header's title element is where the name is read; the pending
    // test's empty-title assertion is only meaningful because this reaches
    // it.
    expect(headerTitleOf(page!).text()).toBe('Integrons of E. coli')

    for (const [label, icon] of ACTIONS) {
      expect(buttonWithIcon(page!, icon), `the page offers ${label}`).toBeTruthy()
    }
    // The date the badge shows comes from the row; a formatted one is there
    // once the read landed.
    expect(page!.text()).toMatch(/\d{1,2} [a-z]{3} \d{2}:\d{2}/i)
  })

  // The read failed, so the page knows no analysis: it says so where the
  // name would be, keeps the way out, and offers none of the four actions,
  // which each act on a row the page cannot see (#349).
  it('says the analysis could not be read, and offers only the way out', async () => {
    analysisIdParam.value = '21'
    analysisReadFailure = new Error('analysis 21 could not be read')
    page = await mountPage()

    await vi.waitFor(() => expect(page!.text()).toContain('The analysis could not be read'))
    expect(page!.text()).not.toContain('Unnamed')
    expect(buttonWithIcon(page!, CLOSE_ICON), 'the reader can still leave the page').toBeTruthy()
    for (const [label, icon] of ACTIONS) {
      expect(buttonWithIcon(page!, icon), `no ${label} without the row to act on`).toBeUndefined()
    }
    // No row was read, so no date is claimed either.
    expect(page!.text()).not.toMatch(/\d{1,2} [a-z]{3} \d{2}:\d{2}/i)
  })

  // The read is on its way: the way out is already there, nothing acts on a
  // row nobody has read yet, and the header claims no name.
  it('offers only the way out while the analysis is still being read', async () => {
    analysisIdParam.value = '22'
    analysisReadPending = true
    page = await mountPage()

    await vi.waitFor(() => {
      expect(buttonWithIcon(page!, CLOSE_ICON), 'the reader can leave while the read is on its way').toBeTruthy()
    })
    expect(page!.text()).not.toContain('Unnamed')
    // The read is on its way, not failed: the failure wording is not claimed
    // for it either (R2). And the title itself holds nothing — the healthy
    // test's title assertion is the control that this selector reaches the
    // header at all.
    expect(page!.text()).not.toContain('The analysis could not be read')
    expect(headerTitleOf(page!).text()).toBe('')
    for (const [label, icon] of ACTIONS) {
      expect(buttonWithIcon(page!, icon), `no ${label} before the row is read`).toBeUndefined()
    }
  })

  // Both reads failed together — they answer from the same database — and the
  // panel's alert offers the Retry: pressed, it reads the whole analysis
  // again, so the panel drops its alert and the page's header and actions
  // come back with it (#349, R1).
  it('recovers the page with the panel when the panel\'s Retry is pressed', async () => {
    analysisIdParam.value = '23'
    analysisReadFailure = new Error('analysis 23 could not be read')
    page = await mountPageWithPanel()

    await vi.waitFor(() => {
      expect(page!.find('[data-testid="analysis-read-error"]').exists()).toBe(true)
    })
    expect(page!.text()).toContain('The analysis could not be read')

    analysisReadFailure = undefined
    await page!.find('[data-testid="retry-analysis-read"]').trigger('click')

    await vi.waitFor(() => {
      expect(page!.text()).toContain('Integrons of E. coli')
      expect(page!.find('[data-testid="analysis-read-error"]').exists()).toBe(false)
    })
    expect(page!.text()).not.toContain('The analysis could not be read')
    for (const [label, icon] of ACTIONS) {
      expect(buttonWithIcon(page!, icon), `the page offers ${label} again`).toBeTruthy()
    }
  })

  // The way out is the close button, which the acceptance asks the reader to
  // be able to use (R5): pressed, it returns to the analyses list.
  it('leaves for the analyses list when the close button is pressed', async () => {
    analysisIdParam.value = '24'
    analysisReadFailure = new Error('analysis 24 could not be read')
    page = await mountPage()

    await vi.waitFor(() => expect(page!.text()).toContain('The analysis could not be read'))
    await buttonWithIcon(page!, CLOSE_ICON)!.trigger('click')

    expect(routerPushes).toEqual([['/analyses']])
  })

  // On a narrow screen the header is drawn in the slideover branch, which no
  // desktop render reaches: its title says the same there (R4). The slideover
  // portals to the body, so the assertions read the body.
  it('says the same where a narrow screen draws the header', async () => {
    narrowViewport.on = true
    analysisIdParam.value = '25'
    analysisReadFailure = new Error('analysis 25 could not be read')

    page = await mountSuspended({
      components: { UApp, AnalysisDetailPage },
      template: '<UApp><AnalysisDetailPage /></UApp>',
    }, {
      global: { stubs: { NuxtPage: true, AnalysisHistoryPanel: true } },
      attachTo: document.body,
    })

    await vi.waitFor(() => expect(document.body.textContent).toContain('The analysis could not be read'))
    expect(document.body.textContent).not.toContain('Unnamed')
  })
})
