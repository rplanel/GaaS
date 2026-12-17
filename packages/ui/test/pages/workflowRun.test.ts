import type { galaxyHealthQuery, galaxyInstanceQuery, workflowsListQuery } from '#imports'
import { NuxtPage, UApp, UDashboardGroup } from '#components'
import {
  SUPABASE_ANALYSES_OUTPUTS_VIEW_QUERY_KEYS,
  SUPABASE_WORKFLOWS_QUERY_KEYS,
  useRouter,
} from '#imports'
import { mockNuxtImport, mountSuspended, registerEndpoint } from '@nuxt/test-utils/runtime'
import { useQueryCache } from '@pinia/colada'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { defineComponent, h, nextTick } from 'vue'

/**
 * The page a workflow is started from, on its real route (#345).
 *
 * Below the `lg` breakpoint it used to mount the Start form twice: its own
 * panel, and a copy in a slideover opened on arrival. Each copy held its own
 * state, so what the reader typed lived only in the copy a dismissed
 * slideover threw away. The page now mounts one panel and reads no
 * breakpoint, and below `lg` the workflows list beside it steps aside.
 *
 * happy-dom applies no stylesheet, so what `max-lg:hidden` does to the
 * layout is not something these tests can see: they hold what renders, and
 * the layout was measured in a browser (the merge request says how).
 */

const GALAXY_WORKFLOW_ID = 'galaxy-wf-1'
const WORKFLOW_REVISION = 3

/** How many times each of the form's reads ran since the last mount. */
const reads = { workflowRow: 0, datasets: 0, instance: 0, description: 0 }

mockNuxtImport('useSupabaseClient', () => () => ({} as never))
mockNuxtImport('useSupabaseRealtime', () => () => undefined)
mockNuxtImport('useUserRole', () => () => ({ userRole: undefined }))
// The route chain runs the global auth middleware, which would send a
// session-less test to the sign-in page.
mockNuxtImport('navigateTo', () => () => undefined)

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

/** The one workflow the list beside the Start form renders. */
mockNuxtImport<typeof workflowsListQuery>('workflowsListQuery', original => options => ({
  ...original(options),
  query: async () => [{
    active: true,
    annotation: null,
    definition: {
      'a_galaxy_workflow': true,
      'format-version': '0.1',
      'name': 'A workflow',
      'tags': [] as string[],
      'annotation': '',
      'steps': {},
      'version': 0,
      'uuid': 'uuid-1',
    },
    galaxy_id: GALAXY_WORKFLOW_ID,
    id: 1,
    name: 'A workflow',
    name_key: 'a-workflow',
    published_at: '2026-09-20T10:00:00Z',
    published_by: null,
    revision: WORKFLOW_REVISION,
    revision_uuid: 'uuid-1',
    user_id: 1,
    version_key: '0.1',
  }],
}))

/**
 * Put the window on `width` px before the page mounts. The duplicate this
 * file guards against was gated on a media query, which happy-dom answers
 * from the viewport a component finds when it mounts.
 */
async function viewportIs(width: number) {
  const dom = (window as unknown as { happyDOM: { setViewport: (viewport: { width: number, height: number }) => Promise<void> | void } }).happyDOM
  await dom.setViewport({ width, height: 600 })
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

/** Mount a route under `/workflows` through its real parents, the way a reader reaches it. */
async function mountRoute(route: string) {
  wrapper = await mountSuspended({
    components: { UApp, UDashboardGroup, NuxtPage },
    template: '<UApp><UDashboardGroup><NuxtPage /></UDashboardGroup></UApp>',
  }, { route, attachTo: document.body })
  await vi.waitFor(() => {
    expect(document.querySelector('[id$="workflows-list-panel"]'), 'the workflows list rendered').toBeTruthy()
  })
}

const startForms = () => document.querySelectorAll('input[name="name"]')
const listPanel = () => document.querySelector('[id$="workflows-list-panel"]')!

beforeEach(async () => {
  reads.workflowRow = 0
  reads.datasets = 0
  reads.instance = 0
  reads.description = 0
  await forgetCachedAnswers()
})

afterEach(async () => {
  wrapper?.unmount()
  wrapper = undefined
  document.body.innerHTML = ''
  await viewportIs(1280)
})

describe('the page a workflow is started from', () => {
  it.each([390, 800, 1280])('mounts one Start form at %i px, and sends each of its reads once', async (width) => {
    await viewportIs(width)
    await mountRoute('/workflows/1/run')
    await vi.waitFor(() => expect(reads.description, 'the form described the workflow').toBe(1))

    expect(startForms(), 'one Start form').toHaveLength(1)
    expect(document.querySelectorAll('[id$="workflow-run-panel"]'), 'one panel id in the document').toHaveLength(1)
    expect(document.querySelectorAll('[role="dialog"]'), 'no overlay to dismiss the form with').toHaveLength(0)
    expect(reads, 'each read sent once').toEqual({ workflowRow: 1, datasets: 1, instance: 1, description: 1 })
  })

  it('keeps what was typed when the window crosses lg', async () => {
    await viewportIs(1280)
    await mountRoute('/workflows/1/run')
    await vi.waitFor(() => expect(startForms(), 'the Start form rendered').toHaveLength(1))
    const name = startForms()[0] as HTMLInputElement
    name.value = 'Typed by the reader'
    name.dispatchEvent(new Event('input', { bubbles: true }))

    for (const width of [800, 1280]) {
      await viewportIs(width)
      await vi.waitFor(() => expect(window.matchMedia('(width < 64rem)').matches, `the window is at ${width} px`).toBe(width < 1024))
      await nextTick()
      await new Promise(resolve => setTimeout(resolve, 0))

      expect(startForms()[0], `the same Start form at ${width} px`).toBe(name)
      expect(name.value, `what was typed, at ${width} px`).toBe('Typed by the reader')
    }
  })

  it('hides the workflows list below lg while the Start form is open, and only then', async () => {
    await mountRoute('/workflows/1/run')
    await vi.waitFor(() => expect(startForms(), 'the Start form rendered').toHaveLength(1))
    expect(listPanel().classList.contains('max-lg:hidden'), 'the list steps aside below lg beside the Start form').toBe(true)

    // Closing the form goes back to the list, on the same mounted parent.
    document.querySelector<HTMLButtonElement>('[id$="workflow-run-panel"] button')!.click()
    await vi.waitFor(() => expect(startForms(), 'the close button left the page').toHaveLength(0))
    expect(useRouter().currentRoute.value.path, 'the close button leaves for the workflows list').toBe('/workflows')
    expect(listPanel().classList.contains('max-lg:hidden'), 'the list is back once the form is gone').toBe(false)
  })

  it('leaves the workflows list in place on the routes with no Start form', async () => {
    await mountRoute('/workflows')
    expect(listPanel().classList.contains('max-lg:hidden'), 'the list is the page on /workflows').toBe(false)
    wrapper!.unmount()

    await mountRoute('/workflows/1/analyses')
    expect(startForms(), 'no Start form on the workflow\'s analyses').toHaveLength(0)
    expect(listPanel().classList.contains('max-lg:hidden'), 'the list stays beside the workflow\'s analyses').toBe(false)
  })
})
