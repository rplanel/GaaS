import { UApp } from '#components'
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

/** The page, without its panel and its results child, which run none of what is asserted here. */
async function mountPage() {
  return mountSuspended({
    components: { UApp, AnalysisDetailPage },
    template: '<UApp><AnalysisDetailPage /></UApp>',
  }, { global: { stubs: { NuxtPage: true, AnalysisHistoryPanel: true } } })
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

describe('the analysis page while its read is on its way, failed, or read', () => {
  let page: Awaited<ReturnType<typeof mountPage>> | undefined

  beforeEach(() => {
    analysisReadFailure = undefined
    analysisReadPending = false
  })

  afterEach(() => {
    page?.unmount()
    page = undefined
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
    for (const [label, icon] of ACTIONS) {
      expect(buttonWithIcon(page!, icon), `no ${label} before the row is read`).toBeUndefined()
    }
  })
})
