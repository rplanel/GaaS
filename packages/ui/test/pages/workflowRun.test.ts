import type { analysesListWithWorkflowAndHistoryQuery, galaxyHealthQuery, galaxyInstanceQuery, workflowsListQuery } from '#imports'
import { NuxtPage, UApp, UDashboardGroup } from '#components'
import {
  SUPABASE_ANALYSES_OUTPUTS_VIEW_QUERY_KEYS,
  SUPABASE_WORKFLOWS_QUERY_KEYS,
} from '#imports'
import { mockNuxtImport, mountSuspended, registerEndpoint } from '@nuxt/test-utils/runtime'
import { useQueryCache } from '@pinia/colada'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { defineComponent, h } from 'vue'
import RunPage from '../../app/pages/workflows/[workflowId]/run.vue'

/**
 * The page a workflow is started from (#345).
 *
 * Below the `lg` breakpoint it used to mount the Start form twice: once as
 * the page's own panel, once inside a slideover opened on arrival. Each copy
 * held its own state, so what the reader typed lived only in the copy a
 * dismissed slideover threw away, and the panel's dashboard id was in the
 * document twice. These tests hold the page to what the ticket decided: one
 * panel, at every width, with no overlay to dismiss it out from under the
 * reader.
 */

/**
 * The breakpoints the pre-#345 pages branched on, as a mock this file
 * controls. Both ways the pages used to read them come through it:
 * `useBreakpoints` from `@vueuse/core`, which the pages imported directly,
 * and `useDefinedBreakpoints`, which wraps it. The page under test reads
 * none of it — that is the point: a copy that reads a breakpoint to key the
 * panel on it, the way the duplication was gated, remounts when the flip
 * test flips it and fails there — and since `viewportIs` moves the mocked
 * refs with the viewport, a `setViewport` resize across the breakpoint moves
 * them too, which the resize tests catch from both mount widths. What the
 * environment's media-query listeners cannot be trusted for is `useMediaQuery`
 * keys (the resize test says why), and the flip test moves only the mocked
 * refs — so the no-breakpoint-keying those two cover is for keys read off
 * `useBreakpoints` or off the real viewport; the resize tests' crossings at
 * both breakpoints are what hold it for the rest.
 */
const breakpoint = vi.hoisted(() => ({
  refs: undefined as { md: { value: boolean }, lg: { value: boolean } } | undefined,
}))

vi.mock('@vueuse/core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@vueuse/core')>()
  const { computed, ref } = await import('vue')
  const refs = { md: ref(false), lg: ref(false) }
  breakpoint.refs = refs
  return {
    ...actual,
    useBreakpoints: () => ({
      smaller: (name: 'md' | 'lg') => refs[name],
      greaterOrEqual: (name: 'md' | 'lg') => computed(() => !refs[name].value),
    }),
    // The pages' breakpoint composable reads the queries Tailwind's variants
    // compile to (R55 of the review), so the mock maps exactly those three.
    useMediaQuery: (query: string) => {
      if (query === '(width < 48rem)') {
        return refs.md
      }
      if (query === '(width < 64rem)') {
        return refs.lg
      }
      if (query === '(width >= 48rem)') {
        return computed(() => !refs.md.value)
      }
      return actual.useMediaQuery(query)
    },
  }
})

/** How many times the form's reads ran since the last mount. */
let workflowRowReads = 0
let datasetsReads = 0
let instanceReads = 0
let descriptionReads = 0
/** How many counted reads are in flight since the last mount, for R31's wait. */
let readsInFlight = 0

/**
 * A counted read, tracked for in-flight state: the reads-once tests wait
 * until no read is in flight before counting (R31 of the review, round 16:
 * counting the moment the form first appeared let a read the page sent
 * after that go uncounted).
 */
async function countedRead<T>(count: () => void, data: T): Promise<T> {
  count()
  readsInFlight += 1
  try {
    return await data
  }
  finally {
    readsInFlight -= 1
  }
}

/** The pushes the page's close button made, cleared between tests. */
const routerPush = vi.fn()
/**
 * Every `navigateTo` call, cleared between tests. The mock below stands the
 * auth middleware's redirect down for the parent-page test; as a spy it also
 * holds the Escape test to the page: an Escape shortcut that leaves via
 * `navigateTo` instead of `router.push` fired on a pressed Escape and took
 * what was typed while the stub went unwatched (R23 of the review, round 11's
 * M1).
 */
const navigateToSpy = vi.fn()
/**
 * The rest of the router's navigation methods, spied for the same reason
 * `push` is (R23 and R24 of the review, reopened in round 15: with only
 * `push` watched, an Escape exit through `router.back()` reached the real
 * router and passed every press on both pages, and one through
 * `router.replace` was caught only by the auth middleware's redirect to the
 * sign-in page, which a signed-in session would let through).
 */
const routerReplace = vi.fn()
const routerBack = vi.fn()
const routerForward = vi.fn()
const routerGo = vi.fn()
/** Clears every navigation spy, for the tests that hold the page's own code to no navigation. */
function clearNavigationSpies() {
  routerPush.mockClear()
  routerReplace.mockClear()
  routerBack.mockClear()
  routerForward.mockClear()
  routerGo.mockClear()
  navigateToSpy.mockClear()
}

/** The workflow row the database holds, pinned to one Galaxy revision (#48). */
const GALAXY_WORKFLOW_ID = 'galaxy-wf-1'
const WORKFLOW_REVISION = 3

mockNuxtImport('useSupabaseClient', () => () => ({} as never))
// The router-level ways a page's own code can navigate, spied — `push` as a
// plain spy for the close button; `replace`, `back`, `forward` and `go`
// record the call and still run the real method, because Nuxt's own boot
// navigates by `router.replace(initialURL)` on the very instance
// `useRouter()` returns (packages/nuxt/src/app/plugins/router.ts), and the
// route chains below need that navigation to happen (R23 and R24 of the
// review, reopened in round 15: with only `push` watched, an Escape exit
// through `router.back()` reached the real router and passed every press,
// and one through `router.replace` was caught only by the auth middleware's
// redirect, which a signed-in session would let through). These six are not
// every way a page's own code leaves the page — the Escape test below also
// watches `window.history`, `window.location`, `window.open` and link
// clicks, and states the routes it cannot see, form submission among them
// (R37 of the review, round 21). Everything else on the router stays real,
// which Nuxt's own boot and test-utils setup need (`afterEach`,
// `beforeResolve`).
const routerSpies = {
  replace: routerReplace,
  back: routerBack,
  forward: routerForward,
  go: routerGo,
} as const
mockNuxtImport('useRouter', original => () => new Proxy(original(), {
  get: (router, key) => {
    if (key === 'push') {
      return routerPush
    }
    if (key in routerSpies) {
      const real = Reflect.get(router, key) as (...args: unknown[]) => unknown
      const spy = routerSpies[key as keyof typeof routerSpies]
      return (...args: unknown[]) => {
        spy(...args)
        return real.apply(router, args)
      }
    }
    const value = Reflect.get(router, key)
    return typeof value === 'function' ? value.bind(router) : value
  },
}))

// Without `typeof` the mock stays loose: the row served here is only what
// the page reads. The key is still the real factory's, taken from the same
// constants it is built from.
mockNuxtImport('workflowByIdQuery', () => ({ id }: { id: number }) => ({
  key: SUPABASE_WORKFLOWS_QUERY_KEYS.byId(id),
  query: () => countedRead(() => {
    workflowRowReads += 1
  }, { id: 1, name: 'A workflow', galaxy_id: GALAXY_WORKFLOW_ID, revision: WORKFLOW_REVISION, definition: null }),
}))

/** The list the dataset picker offers; empty, since the form declares no inputs here. */
mockNuxtImport('analysesOutputsViewQuery', () => () => ({
  key: SUPABASE_ANALYSES_OUTPUTS_VIEW_QUERY_KEYS.list(),
  query: () => countedRead(() => {
    datasetsReads += 1
  }, []),
}))

/**
 * One revision described in one call (#87): steps, inputs, parameters, tools.
 * The composable that reads it imports the factory directly, so a mock of
 * the auto-import name would never reach it; the endpoint is what to stand in.
 */
registerEndpoint(`/api/galaxy/workflows/${GALAXY_WORKFLOW_ID}/revisions/${WORKFLOW_REVISION}/description`, () => {
  descriptionReads += 1
  return { steps: {}, inputs: {}, workflowParameters: {}, tools: {}, unavailable: [] }
})

mockNuxtImport<typeof galaxyInstanceQuery>('galaxyInstanceQuery', original => options => ({
  ...original(options),
  query: () => countedRead(() => {
    instanceReads += 1
  }, { url: 'https://galaxy.example.org', version_major: '22.05', version_minor: '1' }),
}))

mockNuxtImport<typeof galaxyHealthQuery>('galaxyHealthQuery', original => options => ({
  ...original(options),
  query: async () => ({ status: 'up', url: 'https://galaxy.example.org', maintenance: null }),
}))

// The page under the run route reads these too. Its list is what the two
// "leaves the list in reach" tests hold: their reach checks (R39 of the
// review) run over the links the rows render, so the query serves one
// workflow — with the list empty, an `aria-hidden` on the list's content
// ran the link filter over zero links and passed every test (R41 of the
// review). The definition is one the page's `galaxyWorkflowExportSchema`
// parse accepts, since the page maps every row through it. The run-page
// tests hold only the panel and the hiding rule, which one row beside
// them does not disturb.
mockNuxtImport('useUserRole', () => () => ({ userRole: undefined }))

/** The workflow the list renders, as the table stores it. */
const listWorkflow = {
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
}

mockNuxtImport<typeof workflowsListQuery>('workflowsListQuery', original => options => ({
  ...original(options),
  query: async () => [listWorkflow],
}))
// The workflow's analyses page — the route the list's comment calls one that
// covers nothing — renders the analyses list, which reads this query and
// subscribes to the table; the page itself is not what these tests hold,
// only that nothing on it marks itself as covering the viewport.
mockNuxtImport<typeof analysesListWithWorkflowAndHistoryQuery>('analysesListWithWorkflowAndHistoryQuery', original => options => ({
  ...original(options),
  query: async () => [],
}))
mockNuxtImport('useSupabaseRealtime', () => () => undefined)
// The parent-page test below mounts the route chain, which runs the module's
// global auth middleware; with no session it would send the route to the
// sign-in page instead of the child. The tests hold no auth behaviour, so
// the redirect stands down here — as a spy, so the Escape test can hold the
// page to no navigation by the router-level routes: `navigateTo` here, and
// the router's `push`, `replace`, `back`, `forward` and `go` in the mock
// above (R23 and R24 of the review, reopened in round 15: with `push` and
// `navigateTo` alone watched, `router.back()` passed every press on both
// pages and `router.replace` was caught only by the auth middleware's
// redirect, which a signed-in session would let through). The Escape test
// also watches `window.history`, `window.location`, `window.open` and link
// clicks, and states the routes it cannot see — form submission among them
// (R37 of the review, round 21).
mockNuxtImport('navigateTo', () => (...args: unknown[]) => navigateToSpy(...args))

/**
 * Put the viewport on `width` px before the page mounts, the way a reader's
 * browser is already on that width when the page opens. The breakpoint the
 * pages used to read is a media query, so the viewport has to go through the
 * happy-dom window's own setter: an `innerWidth` assignment does not reach
 * `matchMedia`, which is what `useBreakpoints` evaluates.
 *
 * The mocked `useBreakpoints` follows the same width. The duplication this
 * file is about — main's second Start form in a slideover, shown when
 * `smaller('lg')` — passed every test below 1024 px while the mock said
 * "wide": the tests set the viewport to 800 px and left the mock's `lg` on
 * `false`, so the copy never rendered (R20 of the review). A test named
 * "below 1024 px" runs the code a reader below 1024 px runs, which reads
 * the breakpoint through the mock, so the mock has to say what the
 * viewport says.
 */
async function viewportIs(width: number) {
  const dom = (window as unknown as { happyDOM?: { setViewport: (viewport: { width: number, height: number }) => Promise<void> | void } }).happyDOM
  if (!dom) {
    throw new Error('the Nuxt environment runs no happy-dom window to set a viewport on')
  }
  await dom.setViewport({ width, height: 600 })
  breakpoint.refs!.md.value = width < 768
  breakpoint.refs!.lg.value = width < 1024
}

/**
 * The Colada cache the mounted app shares, reached from inside a component
 * because the store needs the app's pinia and a test body is outside it.
 */
let queryCache: ReturnType<typeof useQueryCache> | undefined

/** Forget every answer between tests: every mount in a file shares one cache. */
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

let wrapper: Awaited<ReturnType<typeof mountSuspended>> | undefined

/**
 * Mount the run page with the Start form on the page. The panel's guard
 * shows the form while its health read is in flight, so the form is in the
 * document as soon as the mount is; the wait only absorbs the tick the
 * client-only content takes to arrive.
 */
async function mountRunPage() {
  wrapper = await mountSuspended({
    components: { UApp, RunPage },
    template: '<UApp><RunPage :workflow-id="1" /></UApp>',
  }, { attachTo: document.body })
  await vi.waitFor(() => {
    expect(document.querySelectorAll('input[name="name"]').length, 'the Start form rendered').toBeGreaterThan(0)
  })
}

/**
 * Type into the Start form at one width, cross a breakpoint and back, and
 * hold the same input element still carrying what was typed. Runs from three
 * mount widths, crossing both breakpoints the pages used to branch on (R22:
 * the resize tests crossed 1024 px only, and a panel keyed on a real media
 * query or the window width at 768 px passed every test while a real resize
 * across 768 px — a phone turned sideways — reloaded the form and lost what
 * was typed). happy-dom seeds a media-query listener's tracked state to
 * `false` at registration, so a key whose query already matches at its mount
 * width is blind there — the listener delivers no state the ref does not
 * already hold, and neither crossing flips it — while one mounted where the
 * query does not match hears every crossing. Each mount width catches the
 * polarity that does not match it: the wide and between-breakpoints mounts
 * catch `max-width` keys, the narrow and phone-width mounts catch
 * `min-width` ones, and a key on the window width, which has no media query,
 * remounts from either. The flip test holds the same no-breakpoint-keying
 * for the mocked `useBreakpoints` refs — which real media queries do not
 * read — without depending on the environment's listener behaviour at all.
 */
async function resizeKeepsTheTyping(mountAt: 390 | 800 | 1280, crossed: 390 | 800 | 1280, typed: string) {
  await viewportIs(mountAt)
  await mountRunPage()

  expect(document.querySelectorAll('input[name="name"]'), `one Start form at ${mountAt} px`).toHaveLength(1)
  const shown = document.querySelector<HTMLInputElement>('input[name="name"]')!
  shown.value = typed
  shown.dispatchEvent(new Event('input'))

  await viewportIs(crossed)
  await vi.waitFor(() => {
    expect(document.querySelectorAll('input[name="name"]'), `one Start form remains after the crossing to ${crossed} px`).toHaveLength(1)
  })
  let remaining = document.querySelector<HTMLInputElement>('input[name="name"]')
  expect(remaining, `the crossing to ${crossed} px did not remount the form`).toBe(shown)
  expect(remaining?.value, 'what the reader typed is still there').toBe(typed)

  await viewportIs(mountAt)
  await vi.waitFor(() => {
    expect(document.querySelectorAll('input[name="name"]'), `one Start form remains after the crossing back to ${mountAt} px`).toHaveLength(1)
  })
  remaining = document.querySelector<HTMLInputElement>('input[name="name"]')
  expect(remaining, `the crossing back to ${mountAt} px did not remount the form either`).toBe(shown)
  expect(remaining?.value, 'what the reader typed is still there after the crossing back').toBe(typed)
}

/** Mount the run page through the real parent — the route's own `<NuxtPage />` — the way a reader reaches it. */
async function mountRouteRunPage() {
  wrapper = await mountSuspended({
    components: { UApp, UDashboardGroup, NuxtPage },
    template: '<UApp><UDashboardGroup><NuxtPage /></UDashboardGroup></UApp>',
  }, { route: '/workflows/1/run', attachTo: document.body })
  await vi.waitFor(() => {
    expect(document.querySelectorAll('input[name="name"]').length, 'the Start form rendered as the route\'s page').toBeGreaterThan(0)
  })
}

/**
 * The same crossings `resizeKeepsTheTyping` holds, on the real route — the
 * parent mounted around the page (R47 and R48 of the review): the counts and
 * the crossing hold ran only where the page is mounted alone, so a parent
 * that duplicates the page (a second `<NuxtPage />` in a slideover shown
 * below 768 px) or remounts it (`<NuxtPage>` keyed on a breakpoint or on a
 * media query) passed every mounted-alone test while a reader on the real
 * route lost the form or what was typed. The same four mounts, for the same
 * reason the mounted-alone tests use them: happy-dom seeds a media-query
 * listener's tracked state to `false` at registration, so a key whose query
 * already matches at its mount width is blind there, and the counts at each
 * mount catch a duplicate the parent shows at a width no other mount visits.
 */
async function routeKeepsTheTyping(mountAt: 390 | 800 | 1280, crossed: 390 | 800 | 1280, typed: string) {
  await viewportIs(mountAt)
  await mountRouteRunPage()
  expect(document.querySelectorAll('input[name="name"]'), `one Start form at ${mountAt} px, whatever the parent renders beside it`).toHaveLength(1)
  expect(document.querySelectorAll('[id$="workflow-run-panel"]'), `one Start form panel id at ${mountAt} px`).toHaveLength(1)
  expect(document.querySelectorAll('[role="dialog"]'), `no dialog wraps the Start form at ${mountAt} px`).toHaveLength(0)
  const shown = document.querySelector<HTMLInputElement>('input[name="name"]')!
  shown.value = typed
  shown.dispatchEvent(new Event('input'))

  await viewportIs(crossed)
  await vi.waitFor(() => {
    expect(document.querySelectorAll('input[name="name"]'), `one Start form remains after the crossing to ${crossed} px`).toHaveLength(1)
  })
  expect(document.querySelectorAll('[id$="workflow-run-panel"]'), `one panel id remains after the crossing to ${crossed} px`).toHaveLength(1)
  expect(document.querySelectorAll('[role="dialog"]'), `no dialog opens after the crossing to ${crossed} px`).toHaveLength(0)
  let remaining = document.querySelector<HTMLInputElement>('input[name="name"]')
  expect(remaining, `the crossing to ${crossed} px did not remount the form`).toBe(shown)
  expect(remaining?.value, 'what the reader typed is still there').toBe(typed)

  await viewportIs(mountAt)
  await vi.waitFor(() => {
    expect(document.querySelectorAll('input[name="name"]'), `one Start form remains after the crossing back to ${mountAt} px`).toHaveLength(1)
  })
  expect(document.querySelectorAll('[id$="workflow-run-panel"]'), `one panel id remains after the crossing back to ${mountAt} px`).toHaveLength(1)
  expect(document.querySelectorAll('[role="dialog"]'), `no dialog opens after the crossing back to ${mountAt} px`).toHaveLength(0)
  remaining = document.querySelector<HTMLInputElement>('input[name="name"]')
  expect(remaining, `the crossing back to ${mountAt} px did not remount the form either`).toBe(shown)
  expect(remaining?.value, 'what the reader typed is still there after the crossing back').toBe(typed)
  // R54 of the review: the route-mounted tests counted no reads, so a
  // parent that refetches after the child mounts — a 20 ms delayed
  // `invalidateQueries()` cleared on unmount — sent every read twice on
  // the real route and passed every test. The counts wait until no read
  // is in flight, then a short window for a refetch the page schedules
  // once it settles (R31 of the review). An invalidate delayed longer
  // than the window can still pass — the review names that limit.
  await vi.waitFor(() => expect(readsInFlight, 'a counted read is still in flight').toBe(0))
  await new Promise(resolve => setTimeout(resolve, 100))
  expect(workflowRowReads, `the workflow row read once at ${mountAt} px, whatever the parent refetches`).toBe(1)
  expect(datasetsReads, `the datasets read once at ${mountAt} px, whatever the parent refetches`).toBe(1)
  expect(instanceReads, `the instance read once at ${mountAt} px, whatever the parent refetches`).toBe(1)
  expect(descriptionReads, `the description read once at ${mountAt} px, whatever the parent refetches`).toBe(1)
}

beforeEach(async () => {
  workflowRowReads = 0
  datasetsReads = 0
  instanceReads = 0
  descriptionReads = 0
  readsInFlight = 0
  breakpoint.refs!.md.value = false
  breakpoint.refs!.lg.value = false
  clearNavigationSpies()
  await forgetCachedAnswers()
})

afterEach(async () => {
  wrapper?.unmount()
  wrapper = undefined
  document.body.innerHTML = ''
  await viewportIs(1280)
})

describe('the page a workflow is started from', () => {
  it('mounts one Start form below 1024 px, with one panel id and nothing to dismiss', async () => {
    await viewportIs(800)
    await mountRunPage()

    expect(document.querySelectorAll('[id$="workflow-run-panel"]')).toHaveLength(1)
    expect(document.querySelectorAll('form')).toHaveLength(1)
    // There is no overlay to dismiss: the narrow layout is the page itself,
    // so dismissing it can never take the reader's typing with it (#345).
    expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(0)
  })

  it('mounts one Start form below 768 px, with one panel id and nothing to dismiss', async () => {
    await viewportIs(390)
    await mountRunPage()

    // The acceptance is "at any width one Start form is mounted" (#345),
    // and the description's captures are 390×844. This is also the only
    // mount where the mocked `smaller('md')` is `true` from the start: a
    // copy gated on it shows here and nowhere else the suite mounts, and
    // in the flip test only long enough for one re-render to land.
    expect(document.querySelectorAll('[id$="workflow-run-panel"]')).toHaveLength(1)
    expect(document.querySelectorAll('form')).toHaveLength(1)
    expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(0)
    // R52 of the review: the reads were counted only at 800 and 1280 px —
    // a refetch gated below 768 px, a 20 ms delayed `invalidateQueries()`
    // on `smaller('md')` cleared on unmount, sent every read twice at
    // 390 px and passed every test. The counts here are the 1280 px ones:
    // they wait until no read is in flight, then a short window for a
    // refetch the page schedules once it settles (R31 of the review). An
    // invalidate delayed longer than the window can still pass — the
    // review names that limit.
    await vi.waitFor(() => expect(readsInFlight, 'a counted read is still in flight').toBe(0))
    await new Promise(resolve => setTimeout(resolve, 100))
    expect(workflowRowReads).toBe(1)
    expect(datasetsReads).toBe(1)
    expect(instanceReads).toBe(1)
    expect(descriptionReads).toBe(1)
  })

  it('mounts one Start form above 1024 px, with one panel id and nothing to dismiss', async () => {
    await viewportIs(1280)
    await mountRunPage()

    expect(document.querySelectorAll('[id$="workflow-run-panel"]')).toHaveLength(1)
    expect(document.querySelectorAll('form')).toHaveLength(1)
    expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(0)
    // The acceptance names each of the form's reads sent once above 1024 px
    // too (#345). The counts wait until no read is in flight, then a short
    // window for a refetch the page schedules once it settles: counting the
    // moment the form first appeared let a read sent after that go
    // uncounted (R31 of the review, round 16). An invalidate delayed longer
    // than the window can still pass — the review names that limit.
    await vi.waitFor(() => expect(readsInFlight, 'a counted read is still in flight').toBe(0))
    await new Promise(resolve => setTimeout(resolve, 100))
    expect(workflowRowReads).toBe(1)
    expect(datasetsReads).toBe(1)
    expect(instanceReads).toBe(1)
    expect(descriptionReads).toBe(1)
  })

  it('gives the panel room below lg by covering its container', async () => {
    await viewportIs(800)
    await mountRunPage()

    // happy-dom cannot measure CSS layout (see packages/ui/AGENTS.md), so
    // the test pins the classes that hand the panel its room; the geometry
    // was checked in a browser at 800 px, as the MR describes.
    const panel = document.querySelector('[id$="workflow-run-panel"]')
    expect(panel?.classList.contains('max-lg:absolute'), 'the panel covers its container below lg (#345)').toBe(true)
    expect(panel?.classList.contains('max-lg:inset-0')).toBe(true)
    // The covering panel paints itself, so the covered list does not show
    // through it: neither the panel's theme nor anything inside it paints a
    // background of its own.
    expect(panel?.classList.contains('max-lg:bg-default'), 'the covered list does not show through the panel').toBe(true)
    // The covered list leaves paint, tab order and assistive tech while a
    // sibling covers the viewport — `workflows.vue` keys its hiding rule on
    // this attribute. The rule itself is held by the parent-page test below;
    // this test pins the attribute it reads.
    expect(panel?.hasAttribute('data-covers-viewport'), 'the parent takes the covered list out of reach while this sibling is present').toBe(true)
    // The panel is the thing that covers, so what it renders with is pinned
    // whole. What renders is the theme's own classes merged with the
    // `overflow-auto` the panel's template passes its `UDashboardPanel` and
    // the room classes the page passes `WorkflowRunPanel`: Nuxt UI builds
    // the class attribute as `ui.root({ class: [props.ui?.root,
    // props.class] })`, so a hiding class through either input reaches the
    // element while a pin on one input still passes (R14's rounds: the name
    // filters that knew `invisible` and `hidden`, then their `!` forms,
    // then `max-lg:collapse` and `max-lg:opacity-0`, then the `ui` prop).
    // The theme's classes are part of what renders, so this pin is
    // re-measured when the theme moves, the way the geometry above was. A
    // hiding class here — `max-lg:invisible`, `max-lg:hidden`,
    // `max-lg:collapse` (which compiles to `visibility: collapse`),
    // `max-lg:opacity-0` (to `opacity: 0%`), in plain or important form,
    // under `@media (width < 64rem)` — would take the form out of reach
    // below 1024 px while every test kept passing, the way the one-form
    // tests count forms in the DOM, which a hidden form still is (!334,
    // R14).
    expect(panel!.className, 'the panel renders the room classes and nothing that hides').toBe('relative flex flex-col min-w-0 min-h-svh lg:not-last:border-e lg:not-last:border-default flex-1 overflow-auto max-lg:absolute max-lg:inset-0 max-lg:bg-default')
    // R44 of the review: the class pin sees the class and nothing else.
    // An attribute does the hiding just as well — `inert` or `hidden` on
    // the panel left the form unfocusable or unpainted at every width,
    // with the class untouched (M1, M2) — and `aria-hidden` or any other
    // attribute is the same door. The panel renders the attributes it
    // mounts with and no other: whatever attribute the panel grows is the
    // hiding this pin is for. The class itself is the pin above.
    expect(panel!.getAttributeNames(), 'the panel renders the attributes it mounts with and nothing that hides or disables it — inert, hidden, aria-hidden, any attribute').toEqual(['id', 'data-slot', 'data-covers-viewport', 'data-dragging', 'class'])
  })

  it('sends each of the form\'s reads once', async () => {
    // The counts would stay at one with a second copy of the form mounted:
    // every query the form runs is a Colada query, and the copies share one
    // cache entry per key, so a duplication reads once. What this test
    // holds is the acceptance's count at this width (#345) — the
    // duplication's defects showed in the state and the id, not here.
    await viewportIs(800)
    await mountRunPage()

    // The counts wait until no read is in flight, then a short window for a
    // refetch the page schedules once it settles: counting the moment the
    // form first appeared let a read sent after that go uncounted (R31 of
    // the review, round 16). An invalidate delayed longer than the window
    // can still pass — the review names that limit.
    await vi.waitFor(() => expect(readsInFlight, 'a counted read is still in flight').toBe(0))
    await new Promise(resolve => setTimeout(resolve, 100))
    expect(workflowRowReads).toBe(1)
    expect(datasetsReads).toBe(1)
    expect(instanceReads).toBe(1)
    expect(descriptionReads).toBe(1)
  })

  it('keeps what the reader typed across a resize across the breakpoint, mounted wide', async () => {
    await resizeKeepsTheTyping(1280, 800, 'Typed above lg')
  })

  it('keeps what the reader typed across a resize across the breakpoint, mounted narrow', async () => {
    await resizeKeepsTheTyping(800, 1280, 'Typed below lg')
  })

  it('keeps what the reader typed across a resize across 768 px, mounted between the breakpoints', async () => {
    await resizeKeepsTheTyping(800, 390, 'Typed below lg')
  })

  it('keeps what the reader typed across a resize across 768 px, mounted at a phone width', async () => {
    await resizeKeepsTheTyping(390, 800, 'Typed below md')
  })

  it('keeps the same form when the breakpoint the duplication was gated on flips', async () => {
    await viewportIs(800)
    await mountRunPage()

    expect(document.querySelectorAll('input[name="name"]'), 'one Start form below lg').toHaveLength(1)
    const shown = document.querySelector<HTMLInputElement>('input[name="name"]')!
    shown.value = 'Typed below lg'
    shown.dispatchEvent(new Event('input'))

    // Crossing `lg` is what the pre-#345 pages branched on. The page reads
    // no breakpoint, so every flip finds the same element holding what was
    // typed; a copy that keys the panel on one remounts and loses it, which
    // is what this test is here to fail on. The loop starts at `lg=false`:
    // `viewportIs(800)` already set `lg` true, so a `true` step first would
    // change nothing (R20).
    for (const [name, value] of [
      ['lg', false],
      ['md', true],
      ['md', false],
    ] as const) {
      breakpoint.refs![name].value = value
      // Setting a mocked ref only queues Vue's re-render: `vi.waitFor`
      // checks once synchronously and resolves if that passes, so a check
      // that ran first would read the DOM from the step before — the
      // `md=true` state lasts one step, and a copy shown only below 768 px
      // passed every test because nothing saw it while it was shown (R21
      // of the review). One macrotask settles the flip's render; the
      // checks then read what the flip produced.
      await new Promise(resolve => setTimeout(resolve))
      await vi.waitFor(() => {
        expect(document.querySelector('input[name="name"]'), `the ${name}=${value} flip remounted the form`).toBe(shown)
        // The identity check above reads only the first input, which a
        // second copy does not displace: main's slideover copy added a
        // second form and a second panel id whenever the mock said "below
        // lg", and `querySelector` kept returning the page's own input, so
        // every flip passed with the duplication in place (R20 of the
        // review). The counts hold the acceptance's one form, one panel id
        // and no dialog at every width the flips visit (#345).
        expect(document.querySelectorAll('input[name="name"]'), `the ${name}=${value} flip mounted a second Start form`).toHaveLength(1)
        expect(document.querySelectorAll('[id$="workflow-run-panel"]'), `the ${name}=${value} flip mounted a second panel id`).toHaveLength(1)
        expect(document.querySelectorAll('[role="dialog"]'), `the ${name}=${value} flip opened a dialog to dismiss`).toHaveLength(0)
      })
    }
    expect(shown.value, 'what the reader typed is still there').toBe('Typed below lg')
  })

  it('leaves the page when the panel\'s close button is pressed', async () => {
    await viewportIs(800)
    await mountRunPage()

    // The leading button in the panel's navbar is its close button.
    document.querySelector<HTMLButtonElement>('[id$="workflow-run-panel"] button')!.click()
    expect(routerPush, 'the close button leaves the page for the workflows list').toHaveBeenCalledWith('/workflows')
  })

  it('keeps the page and what was typed when Escape is pressed', async () => {
    await escapeLeavesTheFormAlone(async () => {
      await mountRunPage()
    })
  })

  it('keeps the real route\'s page and what was typed when Escape is pressed', async () => {
    // R49 of the review: the presses ran only with the page mounted alone,
    // so an Escape shortcut added by the parent — `defineShortcuts` in
    // `workflows.vue` leaving for `/workflows` — passed every press while
    // a reader on the real route left the page and lost what was typed.
    // The presses run here the way they run on the page alone: the same
    // spies, the same holds, the same three widths.
    await escapeLeavesTheFormAlone(mountRouteRunPage)
  })

  async function escapeLeavesTheFormAlone(mount: () => Promise<void>) {
    await viewportIs(800)
    await mount()
    // The record-and-run router spies hold Nuxt's own boot navigation —
    // the initial `router.replace(initialURL)` the router plugin makes on
    // the instance `useRouter()` returns — which is not the page's. What
    // the presses hold off is the page's own code, so the record starts
    // here, after the mount and before the first press.
    clearNavigationSpies()
    // R30 of the review: the same router is also reachable without
    // `useRouter()` — the template's `$router`, `useNuxtApp().$router` —
    // and every router reference ends at `window.history`, which nothing
    // on the head calls during the presses. The spy records the call and
    // still runs it, the way the router's own spies do; the originals go
    // back in place when this test ends.
    const historyOriginals = new Map<string, (...args: unknown[]) => unknown>()
    const historySpy = vi.fn()
    const historyRecord = window.history as unknown as Record<string, (...args: unknown[]) => unknown>
    for (const method of ['go', 'back', 'forward', 'pushState', 'replaceState'] as const) {
      historyOriginals.set(method, historyRecord[method]!.bind(window.history))
      historyRecord[method] = (...args: unknown[]) => {
        historySpy(...args)
        return historyOriginals.get(method)!(...args)
      }
    }
    // R34 of the review: a reload leaves `href` as it was — happy-dom's
    // `reload()` is `goto(this.href)` — so the href check below cannot see
    // one, and an Escape that reloaded the page passed every press, a full
    // page load in a browser, what was typed with it. The presses spy
    // `window.location`'s `reload`, `assign` and `replace` the way they spy
    // the history methods, record only: a real reload would tear the
    // document down under the checks, and on the head nothing calls them
    // during the presses — the router navigates through history, not
    // location. The originals go back in place when this test ends.
    const locationOriginals = new Map<string, (...args: unknown[]) => unknown>()
    const locationReload = vi.fn()
    const locationAssign = vi.fn()
    const locationReplace = vi.fn()
    const locationSpies = { reload: locationReload, assign: locationAssign, replace: locationReplace } as const
    const locationRecord = window.location as unknown as Record<string, (...args: unknown[]) => unknown>
    for (const method of ['reload', 'assign', 'replace'] as const) {
      locationOriginals.set(method, locationRecord[method]!.bind(window.location))
      locationRecord[method] = (...args: unknown[]) => {
        locationSpies[method](...args)
        return undefined as never
      }
    }
    // R34, round 19: the method spies catch `reload()` and `assign`, but a
    // same-URL write to `href` leaves it as it was — the value the check
    // below compares — and both the `href` setter and `window.open(url,
    // '_self')` reach the frame's `goto` directly, never through the spied
    // `assign` or `replace`. Each is a full page load in a browser, what
    // was typed with it. The presses record writes to `href` through an own
    // accessor — record only: the real setter navigates — and spy
    // `window.open` the same way, restored when this test ends.
    const hrefOwn = Object.getOwnPropertyDescriptor(window.location, 'href')
    const hrefDescriptor = hrefOwn ?? Object.getOwnPropertyDescriptor(Object.getPrototypeOf(window.location), 'href')!
    const hrefWrites = vi.fn()
    Object.defineProperty(window.location, 'href', {
      configurable: true,
      get: () => hrefDescriptor.get!.call(window.location),
      set: (value: string) => {
        hrefWrites(value)
      },
    })
    const windowRecord = window as unknown as Record<string, (...args: unknown[]) => unknown>
    const openOriginalFn = windowRecord.open!.bind(window)
    const openSpy = vi.fn()
    windowRecord.open = (...args: unknown[]) => {
      openSpy(...args)
      return null as never
    }
    // R35 of the review: an Escape can leave by clicking a link it builds —
    // `createElement('a')`, `href = location.href`, `click()` — which
    // happy-dom's link click handles on the element's own window, not the
    // one the presses spy, and which never navigates in this environment,
    // so nothing else the presses check changes. A click listener on the
    // document records any anchor click nobody cancelled during the
    // presses — on the head there is none — and the check below holds the
    // page to none; the listener goes off when the test ends.
    const linkClicks: string[] = []
    const recordLinkClicks = (event: Event) => {
      const anchor = (event.target as Element | null)?.closest('a')
      if (anchor && !event.defaultPrevented) {
        linkClicks.push(anchor.getAttribute('href') ?? '')
      }
    }
    document.addEventListener('click', recordLinkClicks)
    // R29 and R32 of the review: the presses checked that the form stayed
    // in the page, the same element, holding what was typed, with nothing
    // navigating — not that it was still shown. An Escape that hid the
    // panel passed every test, first through a class — `hidden`,
    // `invisible` — then through the `hidden` attribute itself, which
    // Tailwind's preflight turns into `display: none !important`, and
    // through `inert`, which leaves the form painted but unfocusable. And
    // round 22's R38: hiding one level down passed every press too — the
    // `hidden` attribute on the `<form>` itself, `display: none` on its
    // container — the panel element untouched. What each press holds is
    // what the typing held: the attributes, name and value, of every
    // element from the name input up to the panel — the chain a hiding
    // mechanism has to cross to take the form out of reach while the
    // panel element stays put.
    const chainAttributes = () => {
      const input = document.querySelector<HTMLInputElement>('input[name="name"]')!
      const panel = document.querySelector('[id$="workflow-run-panel"]')!
      let element: Element | null = input
      const chain: Element[] = []
      while (element) {
        chain.push(element)
        if (element === panel) {
          return chain.map(el => Object.fromEntries(Array.from(el.attributes, a => [a.name, a.value] as const)))
        }
        element = element.parentElement
      }
      throw new Error('the name input is not inside the workflow run panel')
    }

    const shown = document.querySelector<HTMLInputElement>('input[name="name"]')!
    shown.value = 'Typed before Escape'
    shown.dispatchEvent(new Event('input'))
    // The input event's model update flushes asynchronously: one macrotask
    // settles the re-render before the chain is read — the same wait the
    // presses take — or the flush lands between the snapshot and the first
    // press, and the input's `value` attribute differs from what the
    // presses then see.
    await new Promise(resolve => setTimeout(resolve))
    const chainAtTyping = chainAttributes()
    const expectFormStillShown = (where: string) => {
      expect(chainAttributes(), `${where} the form and every element between it and the panel render the attributes they held after typing`).toEqual(chainAtTyping)
    }

    // The panel's close button is the only way out of this page (#345).
    // Each press is the keydown and the keyup a real key press sends with
    // it (R26 of the review: a `@keyup.esc` handler on the panel left the
    // page past a keydown-only press). The ways an Escape can leave listen
    // in different places (R23, round 11): a window-level shortcut —
    // `defineShortcuts`, which listens on the window and only while the
    // active element is not an input — fires with focus on the body, so
    // the first press happens there, with both ways the page navigates
    // watched; a handler bound to the panel or the field itself only hears
    // the key from inside the panel's subtree, which the second press is —
    // the field, where a reader who is typing presses it. While the field
    // is focused a window-level shortcut is disabled, so the presses hold
    // disjoint shapes. The checks wait one macrotask after each press: the
    // handler runs before Vue re-renders, so reading in the same
    // synchronous step read the DOM from before the key, which is how an
    // Escape that only took the form away — no navigation — passed every
    // test (R25 of the review, round 12).
    // R28 of the review: the presses hold both shapes at every width —
    // 800, 390 and 1280 px. A page-side shortcut that left only below
    // `md` passed every press at 800 px, pushing /workflows at 390 px.
    const pressEscape = async (target: Element) => {
      target.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
      target.dispatchEvent(new KeyboardEvent('keyup', { key: 'Escape', bubbles: true, cancelable: true }))
      await new Promise(resolve => setTimeout(resolve))
    }

    // R23 and R24 of the review, reopened in round 15: `router.push` and
    // `navigateTo` are not the only ways a page's own code navigates — the
    // wrapper spies the router's `replace`, `back`, `forward` and `go` too,
    // and every press holds the page to silence from all of them, plus the
    // `window.history` calls any other router reference ends at (R30 of
    // the review, round 16) and the `window.location` an Escape can
    // navigate through directly, which is a full page load in a browser
    // (R33 of the review, round 17). happy-dom updates `href` for a
    // location change and for every router or history navigation alike.
    const hrefAtMount = window.location.href
    const expectNoNavigation = (where: string) => {
      expect(routerPush, `${where} does not leave the page by router.push`).not.toHaveBeenCalled()
      expect(routerReplace, `${where} does not leave the page by router.replace`).not.toHaveBeenCalled()
      expect(routerBack, `${where} does not leave the page by router.back`).not.toHaveBeenCalled()
      expect(routerForward, `${where} does not leave the page by router.forward`).not.toHaveBeenCalled()
      expect(routerGo, `${where} does not leave the page by router.go`).not.toHaveBeenCalled()
      expect(navigateToSpy, `${where} does not leave the page by navigateTo`).not.toHaveBeenCalled()
      expect(historySpy, `${where} does not leave the page by window.history`).not.toHaveBeenCalled()
      expect(window.location.href, `${where} does not leave the page by window.location`).toBe(hrefAtMount)
      expect(locationReload, `${where} does not leave the page by window.location.reload`).not.toHaveBeenCalled()
      expect(locationAssign, `${where} does not leave the page by window.location.assign`).not.toHaveBeenCalled()
      expect(locationReplace, `${where} does not leave the page by window.location.replace`).not.toHaveBeenCalled()
      expect(hrefWrites, `${where} does not leave the page by a window.location.href write`).not.toHaveBeenCalled()
      expect(openSpy, `${where} does not leave the page by window.open`).not.toHaveBeenCalled()
      expect(linkClicks, `${where} does not leave the page by clicking a link`).toEqual([])
    }

    const pressAt = async (width: number) => {
      await viewportIs(width)
      // The flip queues Vue's re-render: one macrotask settles it before
      // the presses read the DOM (R21 of the review).
      await new Promise(resolve => setTimeout(resolve))
      // A press outside the field only reaches a window-level shortcut
      // while the active element is not an input, so the field press of
      // the width before must not carry its focus into this one.
      if (document.activeElement instanceof HTMLElement) {
        document.activeElement.blur()
      }

      await pressEscape(document.body)
      expectNoNavigation(`at ${width} px, Escape outside the field`)
      expectFormStillShown(`at ${width} px, after Escape outside the field`)
      expect(document.querySelectorAll('input[name="name"]'), `at ${width} px, Escape outside the field took the Start form away`).toHaveLength(1)
      expect(document.querySelector<HTMLInputElement>('input[name="name"]'), `at ${width} px, Escape outside the field replaced the Start form`).toBe(shown)
      expect(shown.value, `at ${width} px, what was typed is still there after Escape outside the field`).toBe('Typed before Escape')

      shown.focus()
      await pressEscape(shown)
      expectNoNavigation(`at ${width} px, Escape in the field`)
      expectFormStillShown(`at ${width} px, after Escape in the field`)
      expect(document.querySelectorAll('input[name="name"]'), `at ${width} px, Escape in the field took the Start form away`).toHaveLength(1)
      expect(document.querySelector<HTMLInputElement>('input[name="name"]'), `at ${width} px, Escape in the field replaced the Start form`).toBe(shown)
      expect(shown.value, `at ${width} px, what was typed is still there after Escape in the field`).toBe('Typed before Escape')
    }

    try {
      await pressAt(800)
      await pressAt(390)
      await pressAt(1280)
    }
    finally {
      // The history spies go back in place whether or not the presses
      // failed: they hold globals, and a test that ends on a failure must
      // not leave its replacement behind for the next one. So do the
      // location spies (R34 of the review).
      const historyRecord = window.history as unknown as Record<string, (...args: unknown[]) => unknown>
      for (const [method, original] of historyOriginals) {
        historyRecord[method] = original
      }
      const locationRecord = window.location as unknown as Record<string, (...args: unknown[]) => unknown>
      for (const [method, original] of locationOriginals) {
        locationRecord[method] = original
      }
      // The own `href` accessor and the `window.open` spy go back in place
      // with the history and location methods: the original `href` lives on
      // the prototype, so the own one is deleted; should an environment
      // ever define it on the instance, the captured descriptor goes back.
      if (hrefOwn) {
        Object.defineProperty(window.location, 'href', hrefOwn)
      }
      else {
        delete (window.location as unknown as { href?: unknown }).href
      }
      windowRecord.open = openOriginalFn
      document.removeEventListener('click', recordLinkClicks)
    }
  }

  it('takes the covered list out of reach while its child page covers the viewport', async () => {
    await viewportIs(800)
    wrapper = await mountSuspended({
      components: { UApp, UDashboardGroup, NuxtPage },
      template: '<UApp><UDashboardGroup><NuxtPage /></UDashboardGroup></UApp>',
    }, { route: '/workflows/1/run', attachTo: document.body })
    await vi.waitFor(() => {
      expect(document.querySelectorAll('input[name="name"]').length, 'the Start form rendered as the route\'s page').toBeGreaterThan(0)
    })
    // R47 of the review: the one-form, one-panel-id and no-dialog holds ran
    // only where the page is mounted alone; a duplicate or a remount added
    // by the parent passed them all. The counts hold them on the real route.
    expect(document.querySelectorAll('input[name="name"]'), 'the route renders exactly one Start form, whatever the parent duplicates beside it').toHaveLength(1)
    expect(document.querySelectorAll('[id$="workflow-run-panel"]'), 'the Start form panel id appears once, whatever the parent duplicates beside it').toHaveLength(1)
    expect(document.querySelectorAll('[role="dialog"]'), 'no dialog wraps the Start form on this route').toHaveLength(0)
    // R54 of the review: the same read counts the page-alone tests hold —
    // a parent that refetches after the child mounts sends the form's
    // reads twice on the real route. The counts wait until no read is in
    // flight, then a short window for a refetch the page schedules once
    // it settles (R31 of the review).
    await vi.waitFor(() => expect(readsInFlight, 'a counted read is still in flight').toBe(0))
    await new Promise(resolve => setTimeout(resolve, 100))
    expect(workflowRowReads, 'the workflow row read once on the real route, whatever the parent refetches').toBe(1)
    expect(datasetsReads, 'the datasets read once on the real route, whatever the parent refetches').toBe(1)
    expect(instanceReads, 'the instance read once on the real route, whatever the parent refetches').toBe(1)
    expect(descriptionReads, 'the description read once on the real route, whatever the parent refetches').toBe(1)

    const list = document.querySelector('[id$="workflows-list-panel"]')
    expect(list, 'the parent renders the list beside the child page').toBeTruthy()
    // The stylesheet is not loaded in this environment, so the hiding is
    // held at the DOM level: the rule must be present (the class pin), and
    // the tree it is rendered in must be one it matches. This panel is
    // resizable and Nuxt UI renders its resize handle right after it, so
    // the child page is not the very next element — the reason the rule
    // skips over whatever sits between (`~`) instead of standing next to
    // it (`+`). happy-dom's `:has` parser reads a leading `+` but not a
    // leading `~` (browsers accept both), so the sibling relation is
    // asserted with the DOM's own position, not a selector.
    expect(list!.matches(':has(+ [data-covers-viewport])'), 'the child page is not the list\'s very next element').toBe(false)
    const covering = document.querySelector('[data-covers-viewport]')
    expect(covering, 'the child page marks the panel that covers the viewport').toBeTruthy()
    expect(covering!.parentElement === list!.parentElement, 'the covered list and the covering panel are siblings').toBe(true)
    expect(list!.compareDocumentPosition(covering!) & Node.DOCUMENT_POSITION_FOLLOWING, 'the covering panel follows the list, the relation the rule\'s `~` reads').toBeTruthy()
    // R45 of the review: what the parent hands down through `<NuxtPage />`
    // reaches this panel — `inert` or a hiding class on the parent's
    // `<NuxtPage />` falls through the child page and `WorkflowRunPanel`
    // onto it, and the room tests that pin the panel mount the page
    // alone, so they never see what a parent passes. The panel keeps the
    // room classes and the attributes it mounts with — the same pins the
    // room test holds — so anything the parent adds is caught here.
    expect(covering!.className, 'the panel the child page renders keeps the room classes whatever the parent passes down').toBe('relative flex flex-col min-w-0 min-h-svh lg:not-last:border-e lg:not-last:border-default flex-1 overflow-auto max-lg:absolute max-lg:inset-0 max-lg:bg-default')
    expect(covering!.getAttributeNames(), 'the panel renders the attributes it mounts with and nothing the parent hands down — inert, hidden, aria-hidden, any attribute').toEqual(['id', 'data-slot', 'data-covers-viewport', 'data-dragging', 'class'])
    // What the list renders with is pinned whole. What renders is the
    // theme's own classes merged with the covering rule: Nuxt UI builds the
    // class attribute as `ui.root({ class: [props.ui?.root, props.class] })`,
    // so a hiding class beside the rule through either input — the `class`
    // prop or the `ui` prop's `root` key (R17's rounds: the name filter,
    // then the `!` form, then `:ui="{ root: 'max-lg:hidden' }"`) — would
    // take the list out of reach on every narrow `/workflows` visit, and
    // this pin is what notices one (R12: the wrapper's whole className pin
    // is what these follow). The theme's classes are part of what renders,
    // so the pin is re-measured when the theme moves. The prop pins and
    // name filters this pin replaces each held one input; what the reader
    // sees is the whole thing.
    expect(list!.className, 'the list renders the covering rule and nothing unconditional').toBe('relative flex flex-col min-w-0 min-h-svh lg:not-last:border-e lg:not-last:border-default shrink-0 w-full lg:w-(--width) [&:has(~_[data-covers-viewport])]:max-lg:invisible')
  })

  it('leaves the list in reach on /workflows, where no child covers the viewport', async () => {
    await viewportIs(800)
    wrapper = await mountSuspended({
      components: { UApp, UDashboardGroup, NuxtPage },
      template: '<UApp><UDashboardGroup><NuxtPage /></UDashboardGroup></UApp>',
    }, { route: '/workflows', attachTo: document.body })
    await vi.waitFor(() => {
      expect(document.querySelector('[id$="workflows-list-panel"]'), 'the list rendered').toBeTruthy()
    })

    // `/workflows` renders no covering panel: its only child is the
    // placeholder the route shows with no workflow picked, and that
    // placeholder hides itself below `lg` on its own. A `data-covers-viewport`
    // mark here would aim the list's hiding rule at a route where nothing
    // covers the viewport, blanking `/workflows` below `lg` (the review's
    // M9, R17), and an unconditional hiding class beside the rule — any
    // form — would blank it just the same, which the rendered-class pin below
    // holds. The same two pins as on the covered route, pointed the other
    // way.
    expect(document.querySelectorAll('[data-covers-viewport]'), 'nothing on /workflows marks itself as covering the viewport').toHaveLength(0)
    expect(document.querySelector('[id$="workflows-list-panel"]')!.className, 'the list renders the covering rule and nothing unconditional').toBe('relative flex flex-col min-w-0 min-h-svh lg:not-last:border-e lg:not-last:border-default shrink-0 w-full lg:w-(--width) [&:has(~_[data-covers-viewport])]:max-lg:invisible')
    // R36 of the review: the class pin sees the class and nothing else.
    // An attribute does the hiding just as well — `:inert` on the panel
    // left `/workflows` without its list below 1024 px, with the class
    // untouched — and `hidden`, `aria-hidden` or any other attribute is
    // the same door. The list renders the six attributes it mounts with
    // and no other: whatever attribute the panel grows is the hiding this
    // pin is for. The panel's inline style is its size — the one thing
    // `useResizable` writes there — and it is pinned exactly, so a style
    // that hides the list is caught the same way.
    expect(document.querySelector('[id$="workflows-list-panel"]')!.getAttributeNames(), 'the list renders the attributes it mounts with and nothing that hides or disables it — inert, hidden, aria-hidden, any attribute — where nothing covers it').toEqual(['id', 'data-slot', 'title', 'data-dragging', 'class', 'style'])
    expect(document.querySelector('[id$="workflows-list-panel"]')!.getAttribute('style'), 'the list renders only the width its size holds, the one thing the panel writes inline').toBe('--width: 25%;')
    // R39 of the review: the panel's own pins see one element. An
    // attribute one level inside — `:inert` on the list component — left
    // every workflow link unclickable and unfocusable below 1024 px with
    // the panel element untouched (M9). No element inside the list
    // carries an attribute that takes it out of reach — `inert`,
    // `hidden` — wherever nothing covers it; `aria-hidden` is checked on
    // the links' own chains, since the icons the list renders carry it
    // legitimately and it is on an ancestor of a link that a reader
    // loses the link from the accessibility tree while nothing covers
    // it.
    const list = document.querySelector('[id$="workflows-list-panel"]')!
    // R41 of the review: a reach check is only as good as the elements it
    // runs over — with the query serving no workflow, the `aria-hidden`
    // filter below ran over zero links and an `aria-hidden` on the list's
    // content passed every test. The wait holds the link the checks below
    // run over, the positive control they are paired with, and it keeps
    // the `inert`/`hidden` filter from reading the list before the row
    // has rendered.
    await vi.waitFor(() => {
      expect(list.querySelectorAll('a'), 'the list renders the workflow the query serves, the link the reach checks below hold').toHaveLength(1)
    })
    // R42 of the review: the reach checks around this one see attributes,
    // not classes — a hiding class one level inside the panel,
    // `class="max-lg:invisible"` on the list component (M2), fell through
    // to the content div around the link and passed every test. What
    // holds here is what the Escape presses hold on the form's chain
    // (R38): every attribute, class included, of each element from the
    // link up to the panel, pinned to what it renders on the head. The
    // panel's own element is held by the two pins above — its whole class
    // (R17) and its attribute list and style (R36) — so the chain runs to
    // it and stops.
    const chainToThePanel = () => {
      let element: Element | null = list.querySelector('a')
      const chain: Array<Record<string, string>> = []
      while (element && element !== list) {
        chain.push(Object.fromEntries(Array.from(element.attributes, a => [a.name, a.value] as const)))
        element = element.parentElement
      }
      if (element !== list) {
        throw new Error('the workflow link is not inside the workflow list panel')
      }
      return chain
    }
    expect(chainToThePanel(), 'every element from the workflow link to the panel renders the attributes it renders on the head, class included — a hiding class on any of them is caught the way an attribute is').toEqual([
      { href: '/workflows/1/run' },
      {},
      { class: 'overflow-y-auto divide-y divide-default' },
    ])
    const hidingInsideTheList = Array.from(list.querySelectorAll('*')).filter(el => el.hasAttribute('inert') || el.hasAttribute('hidden')).map(el => el.tagName.toLowerCase())
    expect(hidingInsideTheList, 'no element inside the list carries an attribute that takes it out of reach — inert, hidden — where nothing covers it').toEqual([])
    const outOfReachLinks = Array.from(list.querySelectorAll('a')).filter((link) => {
      let el: Element | null = link
      while (el && el !== list) {
        if (el.getAttribute('aria-hidden') === 'true') {
          return true
        }
        el = el.parentElement
      }
      return false
    }).map(link => link.getAttribute('href') ?? link.textContent ?? '')
    expect(outOfReachLinks, 'no workflow link sits inside an aria-hidden element — out of the accessibility tree while nothing covers it').toEqual([])
  })

  it('leaves the list in reach on the workflow\'s analyses page, which covers nothing', async () => {
    await viewportIs(800)
    wrapper = await mountSuspended({
      components: { UApp, UDashboardGroup, NuxtPage },
      template: '<UApp><UDashboardGroup><NuxtPage /></UDashboardGroup></UApp>',
    }, { route: '/workflows/1/analyses', attachTo: document.body })
    await vi.waitFor(() => {
      expect(document.querySelector('[id$="workflows-list-panel"]'), 'the list rendered').toBeTruthy()
    })

    // The analyses page is the workflow's other child route. The claim that
    // the rule stays inert there has to be held with the real page in the
    // child slot, not nothing (R19): a `data-covers-viewport` mark on it
    // would aim the list's hiding rule at a route where nothing covers the
    // viewport, blanking the list below `lg` — and an unconditional hiding
    // class beside the rule, any form, would blank it just the same, which
    // the rendered-class pin below holds. The same two pins as the covered
    // route and `/workflows`, pointed at this route.
    expect(document.querySelectorAll('[data-covers-viewport]'), 'nothing on the workflow\'s analyses page marks itself as covering the viewport').toHaveLength(0)
    expect(document.querySelector('[id$="workflows-list-panel"]')!.className, 'the list renders the covering rule and nothing unconditional').toBe('relative flex flex-col min-w-0 min-h-svh lg:not-last:border-e lg:not-last:border-default shrink-0 w-full lg:w-(--width) [&:has(~_[data-covers-viewport])]:max-lg:invisible')
    // R36 of the review: the same pins as on `/workflows` — the class pin
    // sees the class and nothing else, and `:inert` hid a route where
    // nothing covers with the class untouched. The list renders the
    // attributes it mounts with and the style its size holds here too.
    expect(document.querySelector('[id$="workflows-list-panel"]')!.getAttributeNames(), 'the list renders the attributes it mounts with and nothing that hides or disables it — inert, hidden, aria-hidden, any attribute — where nothing covers it').toEqual(['id', 'data-slot', 'title', 'data-dragging', 'class', 'style'])
    expect(document.querySelector('[id$="workflows-list-panel"]')!.getAttribute('style'), 'the list renders only the width its size holds, the one thing the panel writes inline').toBe('--width: 25%;')
    // R39 of the review: the same pins as on `/workflows` — the panel's
    // own pins see one element, and an attribute one level inside hid the
    // list's content with them untouched. No element inside the list
    // carries `inert` or `hidden`, and no workflow link sits inside an
    // `aria-hidden` element, here either.
    const list = document.querySelector('[id$="workflows-list-panel"]')!
    // R41 of the review: the same positive control as on `/workflows` —
    // the wait holds the link the reach checks below run over, since with
    // the query serving none they ran over zero elements and an
    // `aria-hidden` on the list's content passed every test.
    await vi.waitFor(() => {
      expect(list.querySelectorAll('a'), 'the list renders the workflow the query serves, the link the reach checks below hold').toHaveLength(1)
    })
    // R42 of the review: the same chain pin as on `/workflows` — every
    // attribute, class included, of each element from the link up to the
    // panel, so a hiding class one level inside the panel is caught the
    // way an attribute is. The route does not change it: the row's
    // highlighted state renders inside the link, not on the chain.
    const chainToThePanel = () => {
      let element: Element | null = list.querySelector('a')
      const chain: Array<Record<string, string>> = []
      while (element && element !== list) {
        chain.push(Object.fromEntries(Array.from(element.attributes, a => [a.name, a.value] as const)))
        element = element.parentElement
      }
      if (element !== list) {
        throw new Error('the workflow link is not inside the workflow list panel')
      }
      return chain
    }
    expect(chainToThePanel(), 'every element from the workflow link to the panel renders the attributes it renders on the head, class included — a hiding class on any of them is caught the way an attribute is').toEqual([
      { href: '/workflows/1/run' },
      {},
      { class: 'overflow-y-auto divide-y divide-default' },
    ])
    const hidingInsideTheList = Array.from(list.querySelectorAll('*')).filter(el => el.hasAttribute('inert') || el.hasAttribute('hidden')).map(el => el.tagName.toLowerCase())
    expect(hidingInsideTheList, 'no element inside the list carries an attribute that takes it out of reach — inert, hidden — where nothing covers it').toEqual([])
    const outOfReachLinks = Array.from(list.querySelectorAll('a')).filter((link) => {
      let el: Element | null = link
      while (el && el !== list) {
        if (el.getAttribute('aria-hidden') === 'true') {
          return true
        }
        el = el.parentElement
      }
      return false
    }).map(link => link.getAttribute('href') ?? link.textContent ?? '')
    expect(outOfReachLinks, 'no workflow link sits inside an aria-hidden element — out of the accessibility tree while nothing covers it').toEqual([])
  })

  it('leaves the list in reach beside the Start form on the covered route at desktop width', async () => {
    // R43 of the review: `/workflows/:id/run` is the one route where the
    // hiding rule finds a `data-covers-viewport` sibling, so above 1024 px
    // only the rule's `max-lg:` prefix keeps the list usable beside the
    // Start form. No test mounted this route above 1024 px, so a
    // route-conditional hiding mechanism on the list — `:inert` or an
    // `invisible` class gated on `$route.path.endsWith('/run')` — passed
    // all 15 tests while a desktop reader could not use the list beside
    // the form to switch workflows. This mount holds the list to the same
    // chain, attribute and reach checks the `/workflows` test holds, at a
    // width where the covering rule is present in the class but must not
    // reach.
    await viewportIs(1280)
    wrapper = await mountSuspended({
      components: { UApp, UDashboardGroup, NuxtPage },
      template: '<UApp><UDashboardGroup><NuxtPage /></UDashboardGroup></UApp>',
    }, { route: '/workflows/1/run', attachTo: document.body })
    await vi.waitFor(() => {
      expect(document.querySelectorAll('input[name="name"]').length, 'the Start form rendered as the route\'s page').toBeGreaterThan(0)
    })
    // R47 of the review: the same counts as the covered route below lg —
    // the desktop width renders the same single form, whatever the parent
    // duplicates beside it.
    expect(document.querySelectorAll('input[name="name"]'), 'the desktop width renders exactly one Start form, whatever the parent duplicates beside it').toHaveLength(1)
    expect(document.querySelectorAll('[id$="workflow-run-panel"]'), 'the Start form panel id appears once, whatever the parent duplicates beside it').toHaveLength(1)
    expect(document.querySelectorAll('[role="dialog"]'), 'no dialog wraps the Start form at desktop width either').toHaveLength(0)
    // R54 of the review: the same read counts the page-alone tests hold —
    // a parent that refetches after the child mounts sends the form's
    // reads twice on the real route.
    await vi.waitFor(() => expect(readsInFlight, 'a counted read is still in flight').toBe(0))
    await new Promise(resolve => setTimeout(resolve, 100))
    expect(workflowRowReads, 'the workflow row read once at desktop width, whatever the parent refetches').toBe(1)
    expect(datasetsReads, 'the datasets read once at desktop width, whatever the parent refetches').toBe(1)
    expect(instanceReads, 'the instance read once at desktop width, whatever the parent refetches').toBe(1)
    expect(descriptionReads, 'the description read once at desktop width, whatever the parent refetches').toBe(1)
    // R45 of the review: the same hold as the covered-route test — what
    // the parent hands down through `<NuxtPage />` reaches the panel, and
    // nothing here may hide or disable the Start form at desktop width
    // either. The panel keeps the room classes and the attributes it
    // mounts with.
    const runPanel = document.querySelector('[id$="workflow-run-panel"]')!
    expect(runPanel.className, 'the panel the child page renders keeps the room classes whatever the parent passes down').toBe('relative flex flex-col min-w-0 min-h-svh lg:not-last:border-e lg:not-last:border-default flex-1 overflow-auto max-lg:absolute max-lg:inset-0 max-lg:bg-default')
    expect(runPanel.getAttributeNames(), 'the panel renders the attributes it mounts with and nothing the parent hands down — inert, hidden, aria-hidden, any attribute').toEqual(['id', 'data-slot', 'data-covers-viewport', 'data-dragging', 'class'])
    const list = document.querySelector('[id$="workflows-list-panel"]')!
    expect(list, 'the parent renders the list beside the child page').toBeTruthy()
    expect(list.className, 'the list renders the covering rule and nothing unconditional').toBe('relative flex flex-col min-w-0 min-h-svh lg:not-last:border-e lg:not-last:border-default shrink-0 w-full lg:w-(--width) [&:has(~_[data-covers-viewport])]:max-lg:invisible')
    expect(list.getAttributeNames(), 'the list renders the attributes it mounts with and nothing that hides or disables it — inert, hidden, aria-hidden, any attribute — where nothing covers it').toEqual(['id', 'data-slot', 'title', 'data-dragging', 'class', 'style'])
    expect(list.getAttribute('style'), 'the list renders only the width its size holds, the one thing the panel writes inline').toBe('--width: 25%;')
    await vi.waitFor(() => {
      expect(list.querySelectorAll('a'), 'the list renders the workflow the query serves, the link the reach checks below hold').toHaveLength(1)
    })
    const chainToThePanel = () => {
      let element: Element | null = list.querySelector('a')
      const chain: Array<Record<string, string>> = []
      while (element && element !== list) {
        chain.push(Object.fromEntries(Array.from(element.attributes, a => [a.name, a.value] as const)))
        element = element.parentElement
      }
      if (element !== list) {
        throw new Error('the workflow link is not inside the workflow list panel')
      }
      return chain
    }
    expect(chainToThePanel(), 'every element from the workflow link to the panel renders the attributes it renders on the head, class included — a hiding class on any of them is caught the way an attribute is').toEqual([
      { href: '/workflows/1/run' },
      {},
      { class: 'overflow-y-auto divide-y divide-default' },
    ])
    const hidingInsideTheList = Array.from(list.querySelectorAll('*')).filter(el => el.hasAttribute('inert') || el.hasAttribute('hidden')).map(el => el.tagName.toLowerCase())
    expect(hidingInsideTheList, 'no element inside the list carries an attribute that takes it out of reach — inert, hidden — where nothing covers it').toEqual([])
    const outOfReachLinks = Array.from(list.querySelectorAll('a')).filter((link) => {
      let el: Element | null = link
      while (el && el !== list) {
        if (el.getAttribute('aria-hidden') === 'true') {
          return true
        }
        el = el.parentElement
      }
      return false
    }).map(link => link.getAttribute('href') ?? link.textContent ?? '')
    expect(outOfReachLinks, 'no workflow link sits inside an aria-hidden element — out of the accessibility tree while nothing covers it').toEqual([])
  })

  it('keeps what the reader typed when the route\'s parent crosses the breakpoint, mounted wide', async () => {
    // R47 of the review: the typing-across-a-resize holds ran only where
    // the page is mounted alone; a parent that remounts its `<NuxtPage />`
    // — keying it on the breakpoint, the way R5 breaks the rerun page —
    // passed them all. R48 of the review: one mount was not enough, the
    // same gap R9, R16 and R22 closed for the mounted-alone tests, so
    // these hold the same four mounts the mounted-alone ones do.
    await routeKeepsTheTyping(1280, 800, 'Typed above lg')
  })

  it('keeps what the reader typed when the route\'s parent crosses the breakpoint, mounted narrow', async () => {
    await routeKeepsTheTyping(800, 1280, 'Typed below lg')
  })

  it('keeps what the reader typed when the route\'s parent crosses 768 px, mounted between the breakpoints', async () => {
    await routeKeepsTheTyping(800, 390, 'Typed below lg')
  })

  it('keeps what the reader typed when the route\'s parent crosses 768 px, mounted at a phone width', async () => {
    await routeKeepsTheTyping(390, 800, 'Typed below md')
  })
})
