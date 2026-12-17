import type { galaxyHealthQuery, galaxyInstanceQuery } from '#imports'
import type { ResultsViewAnalysis } from 'nuxt-galaxy'
import type { PropType } from 'vue'
import { setFlagsFromString } from 'node:v8'
import { runInNewContext } from 'node:vm'
import { UApp } from '#components'
import {
  SUPABASE_ANALYSES_OUTPUTS_VIEW_QUERY_KEYS,
  SUPABASE_ANALYSES_QUERY_KEYS,
  SUPABASE_WORKFLOWS_QUERY_KEYS,
} from '#imports'
import { mockNuxtImport, mountSuspended, registerEndpoint } from '@nuxt/test-utils/runtime'
import { useQueryCache } from '@pinia/colada'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { defineComponent, h, inject, provide } from 'vue'
import AnalysisDetailPage from '../../app/pages/analyses/[analysisId].vue'
import RerunPage from '../../app/pages/analyses/[analysisId]/rerun.vue'
import AnalysisResultsPage from '../../app/pages/analyses/[analysisId]/results.vue'

/**
 * The page an analysis is started again from (#345).
 *
 * Below the `lg` breakpoint it used to mount the Start form twice: once as
 * the page's own panel, once inside a slideover opened on arrival — one that
 * was not even client-only, so a narrow browser hydrated against a server
 * render that had assumed the other width. Each copy held its own state, so
 * what the reader typed lived only in the copy a dismissed slideover threw
 * away. These tests hold the page to what the ticket decided: one panel, at
 * every width, carrying the copy it seeds, with no overlay of its own to
 * dismiss it — what it sits inside below `lg` is #350's, out of scope here.
 *
 * What the parent does about the content the panel covers below `lg` is
 * this MR's too (!334, R2): while the panel is there, the covered header
 * and history leave tab order and assistive tech, the way `workflows.vue`
 * takes the covered list out while the run page's panel covers the
 * viewport. The parent-page tests at the end hold that pair; what the
 * container itself does to the page across `lg` stays #350's.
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

/**
 * The registry the build would have generated from
 * `app/workflows/satelliteFinder/0.11/results.vue`: one view that renders
 * how many outputs the analysis it was handed carries (the same stand-in
 * analysisDetail.test.ts and analysisResults.test.ts stand the real build's
 * registry in for). Only the results page reads it, on the route the
 * "nothing covers" test below renders it on.
 */
vi.mock('#build/nuxt-galaxy/results-views.mjs', async () => {
  const { defineComponent, h } = await import('vue')
  return {
    resultsViews: [
      {
        rung: 'exact',
        name: 'satelliteFinder',
        version: '0.11',
        component: defineComponent({
          props: {
            analysisId: { type: Number, required: true },
            analysis: { type: Object as PropType<ResultsViewAnalysis>, required: true },
          },
          setup: props => () => h('p', `satellite view for analysis ${props.analysisId}: ${props.analysis.analysis_outputs.length} output(s)`),
        }),
      },
    ],
  }
})

/** How many times the form's reads ran since the last mount. */
let analysisPageReads = 0
let copyReads = 0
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
 * auth middleware's redirect down should the parent-page route chain reach
 * it; as a spy it also holds the Escape test to the page: an Escape shortcut
 * that leaves via `navigateTo` instead of `router.push` fired on a pressed
 * Escape and took what was typed while nothing watched it (R23 of the
 * review, round 11's M1, and R24 its counterpart here).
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

/** The workflow the analysis being copied ran, reduced to what the page reads. */
const workflowRow = { id: 1, name: 'A workflow', name_key: 'satelliteFinder', version_key: '0.11' }
/** The workflow row the database holds, pinned to one Galaxy revision (#48). */
const GALAXY_WORKFLOW_ID = 'galaxy-wf-1'
const WORKFLOW_REVISION = 3

mockNuxtImport('useRoute', () => () => ({ params: { analysisId: '7' } }))
// `navigateTo` stands down for the parent-page route chain should its auth
// middleware redirect, and is watched for the same reason the router's
// navigation methods are: the router-level ways a page's own code leaves
// the page are `navigateTo` and the router's `push`, `replace`, `back`,
// `forward` and `go`, all spied (R23 of the review, round 11; reopened in
// round 15 for the router's other methods, R24 their counterpart here).
// The Escape test below also watches `window.history`, `window.location`,
// `window.open` and link clicks, and states the routes it cannot see —
// form submission among them (R37 of the review, round 21).
mockNuxtImport('navigateTo', () => (...args: unknown[]) => navigateToSpy(...args))
mockNuxtImport('useSupabaseClient', () => () => ({} as never))
// The parent page under the rerun route subscribes to its analysis's tables;
// the rerun page reads none of them, and the parent-page tests hold no
// realtime behaviour, so the subscription is stood down here.
mockNuxtImport('useSupabaseRealtime', () => () => undefined)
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

/** The analysis the page opens on, with the workflow it ran: the page's own read. */
// Without `typeof` these mocks stay loose: the rows served here are only
// what the page and the form read. Each key is still the real factory's,
// taken from the same constants it is built from.
mockNuxtImport('analysisByIdWithOutputsAndWorkflowsQuery', () => ({ id }: { id: number }) => ({
  key: SUPABASE_ANALYSES_QUERY_KEYS.byIdWithOutputsAndWorkflows(id, true, true),
  query: () => countedRead(() => {
    analysisPageReads += 1
  }, {
    id: 7,
    name: 'First run',
    created_at: '2026-09-23T10:00:00Z',
    workflows: workflowRow,
    analysis_outputs: [],
  }),
}))

/** The analysis the form copies its values from: the form's own read. */
mockNuxtImport('analysisByIdWithJobsQuery', () => ({ id }: { id: number }) => ({
  key: SUPABASE_ANALYSES_QUERY_KEYS.byIdWithJobs(id, true),
  query: () => countedRead(() => {
    copyReads += 1
  }, { id: 7, name: 'First run', parameters: {}, datamap: null, jobs: [] }),
}))

/**
 * The analysis the results page reads: its own dedicated query (ADR 0003),
 * which the analysis page's shared one has no reason to load. The row is the
 * one analysisResults.test.ts renders the registered satellite view from.
 */
mockNuxtImport('analysisByIdForResultsViewQuery', () => ({ id }: { id: number }) => ({
  key: ['test', 'analysis', id],
  query: async () => ({
    id,
    name: 'run',
    workflows: workflowRow,
    analysis_inputs: [
      { id: 11, analysis_id: id, dataset_id: 3, state: 'ok', datasets: { id: 3, dataset_name: 'genome.fasta' }, tags: [{ id: 9, label: 'genome' }] },
    ],
    analysis_outputs: [
      { id: 21, analysis_id: id, dataset_id: 4, state: 'ok', datasets: { id: 4, dataset_name: 'hits.tsv' }, tags: [] },
    ],
  }),
}))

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
 * Mount the rerun page with the Start form on the page and seeded from the
 * analysis it copies. The seed lands when the analysis the form reads has
 * arrived, so waiting for its name settles the page past every read.
 */
async function mountRerunPage() {
  wrapper = await mountSuspended({
    components: { UApp, RerunPage },
    template: '<UApp><RerunPage /></UApp>',
  }, { attachTo: document.body })
  await vi.waitFor(() => {
    const input = document.querySelector<HTMLInputElement>('input[name="name"]')
    expect(input?.value, 'the Start form rendered with the copy seeded into it').toBe('Copy of First run')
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
 * What the page's container does to the form below `lg` — a remount of its
 * own when the width crosses `lg` — is #350's, out of scope here.
 */
async function resizeKeepsTheTyping(mountAt: 390 | 800 | 1280, crossed: 390 | 800 | 1280, typed: string) {
  await viewportIs(mountAt)
  await mountRerunPage()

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

/**
 * Stands in for `<NuxtPage />`, which reads router internals the route mock
 * does not carry (analysisDetail.test.ts): the analysis page's one renders
 * the rerun page, which this stub mounts at the slot the real one takes.
 */
const NuxtPageRerunStub = defineComponent({
  name: 'NuxtPageRerunStub',
  setup: () => () => h(RerunPage),
})

/** The analysis page's `<NuxtPage />` when no child route matches: nothing renders. */
const NuxtPageEmptyStub = defineComponent({
  name: 'NuxtPageEmptyStub',
  setup: () => () => null,
})

/** How deep inside `<NuxtPage />` a component sits: the results page is the first level, and it has one of its own. */
const nuxtPageDepth = Symbol('nuxtPageDepth')

/**
 * The analysis page's `<NuxtPage />` on the results route: the real results
 * page, so the claim that nothing on that route covers the content is held
 * with the page itself in the tree, not an empty stub (R19). The results
 * page keeps a nested `<NuxtPage />` of its own, for per-output routes, and
 * that one renders nothing — the same depth-aware stub
 * analysisDetail.test.ts stands the real one in for.
 */
const NuxtPageResultsStub = defineComponent({
  name: 'NuxtPageResultsStub',
  setup() {
    const depth = inject(nuxtPageDepth, 0)
    provide(nuxtPageDepth, depth + 1)
    return () => depth === 0 ? h(AnalysisResultsPage) : null
  },
})

/**
 * The history panel is stubbed out: it runs queries and subscriptions of its
 * own that play no part here (analysisDetail.test.ts). This one renders a
 * focusable control where the real panel's Retry button and its dataset and
 * job controls sit, so a test can say the covered content — the part the
 * finding is about — is inside the element the parent's hiding rule lands on.
 */
const HistoryPanelStub = defineComponent({
  name: 'HistoryPanelStub',
  setup: () => () => h('div', [
    h('button', { 'type': 'button', 'data-testid': 'covered-history-control' }, 'Retry'),
  ]),
})

/**
 * Mount the analysis page around the rerun route, below `lg`, where the
 * parent renders its history in a slideover and the rerun page covers the
 * content box. `NuxtPage` and `AnalysisHistoryPanel` are stubbed as above.
 */
async function mountAnalysisDetailPage(nuxtPage: typeof NuxtPageRerunStub | typeof NuxtPageEmptyStub | typeof NuxtPageResultsStub) {
  wrapper = await mountSuspended({
    components: { UApp, AnalysisDetailPage },
    template: '<UApp><AnalysisDetailPage /></UApp>',
  }, {
    attachTo: document.body,
    global: { stubs: { NuxtPage: nuxtPage, AnalysisHistoryPanel: HistoryPanelStub } },
  })
}

/** The wrapper the parent's hiding rule sits on, walked up from a covered control. */
function coveredWrapperOf(control: Element): Element | null {
  let covered: Element | null = control
  while (covered && !covered.classList.contains('[&:has(~_[data-covers-viewport])]:max-lg:invisible')) {
    covered = covered.parentElement
  }
  return covered
}

/**
 * R50 of the review: the parent's one-form counts ran only in the
 * covered-history test, which flips the mocked `lg` and leaves the real
 * viewport wherever the last test left it — a second `<NuxtPage
 * v-if="isMobile" />` in the parent's slideover passed every analysis-page
 * test while a reader at a phone width had two Start forms. These hold the
 * counts at a real 390 px and 800 px viewport, `viewportIs` moving the
 * mocked `md` with the width the way it does everywhere else.
 */
async function routeCountsHold(mountAt: 390 | 800) {
  await viewportIs(mountAt)
  await mountAnalysisDetailPage(NuxtPageRerunStub)
  await vi.waitFor(() => {
    const input = document.querySelector<HTMLInputElement>('input[name="name"]')
    expect(input?.value, 'the rerun page rendered with the copy seeded into it').toBe('Copy of First run')
  })
  expect(document.querySelectorAll('input[name="name"]'), `one Start form at ${mountAt} px, whatever the parent renders beside it`).toHaveLength(1)
  expect(document.querySelectorAll('[id$="workflow-run-panel"]'), `one Start form panel id at ${mountAt} px`).toHaveLength(1)
  expect(document.querySelectorAll('[role="dialog"]'), `the rerun form sits in the one slideover dialog at ${mountAt} px`).toHaveLength(1)
  // R54 of the review: the same read counts the page-alone tests hold —
  // a parent that refetches after the child mounts sends the form's reads
  // twice on the real route. The counts wait until no read is in flight,
  // then a short window for a refetch the page schedules once it settles
  // (R31 of the review).
  await vi.waitFor(() => expect(readsInFlight, 'a counted read is still in flight').toBe(0))
  await new Promise(resolve => setTimeout(resolve, 100))
  expect(analysisPageReads, `the analysis page read once at ${mountAt} px, whatever the parent refetches`).toBe(1)
  expect(copyReads, `the rerun copy read once at ${mountAt} px, whatever the parent refetches`).toBe(1)
  expect(workflowRowReads, `the workflow row read once at ${mountAt} px, whatever the parent refetches`).toBe(1)
  expect(datasetsReads, `the datasets read once at ${mountAt} px, whatever the parent refetches`).toBe(1)
  expect(instanceReads, `the instance read once at ${mountAt} px, whatever the parent refetches`).toBe(1)
  expect(descriptionReads, `the description read once at ${mountAt} px, whatever the parent refetches`).toBe(1)
}

beforeEach(async () => {
  analysisPageReads = 0
  copyReads = 0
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

/**
 * The parent-page tests unmount the analysis page with its slideover still
 * open. What an unmount leaves behind — the history's workflow graph among
 * it — is held by V8's WeakRef-target list until the current job ends:
 * @nuxt/test-utils keeps every wrapper, and happy-dom's query caches
 * re-dereference them in each test, so an ordinary GC never sees them
 * unkept. Across enough heavy mounts the worker starves and the whole file
 * fails after its last test, no assertion guilty — the docs suite's chart
 * tests died of exactly that under CI load (8f0f36fa21, where the wait
 * alone of 204c2bf8c8 had already proved not enough). Settle one macrotask
 * so the unmount's last callbacks run, then force a full GC, before the
 * next test's mounts pile on.
 */
setFlagsFromString('--expose-gc')
const collectGarbage = runInNewContext('gc') as () => void

afterEach(async () => {
  wrapper?.unmount()
  wrapper = undefined
  await new Promise(resolve => setTimeout(resolve))
  collectGarbage()
  document.body.innerHTML = ''
  await viewportIs(1280)
})

describe('the page an analysis is started again from', () => {
  it('mounts one Start form below 1024 px, with one panel id and nothing to dismiss', async () => {
    await viewportIs(800)
    await mountRerunPage()

    expect(document.querySelectorAll('[id$="workflow-run-panel"]')).toHaveLength(1)
    expect(document.querySelectorAll('form')).toHaveLength(1)
    // The page opens no overlay of its own to dismiss (#345). What it sits
    // inside below lg — the analysis panel's history slideover — is #350's
    // subject, out of scope here.
    expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(0)
  })

  it('mounts one Start form below 768 px, with one panel id and nothing to dismiss', async () => {
    await viewportIs(390)
    await mountRerunPage()

    // The acceptance is "at any width one Start form is mounted" (#345),
    // and the description's captures are 390×844. This is also the only
    // mount where the mocked `smaller('md')` is `true` from the start: a
    // copy gated on it shows here and nowhere else the suite mounts, and
    // in the flip test only long enough for one re-render to land.
    expect(document.querySelectorAll('[id$="workflow-run-panel"]')).toHaveLength(1)
    expect(document.querySelectorAll('form')).toHaveLength(1)
    expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(0)
    // R52 of the review: the same counts as the run page's 390 px test —
    // the reads were counted only at 800 and 1280 px here too, and a
    // refetch gated below 768 px passed every test. The counts wait until
    // no read is in flight, then a short window for a refetch the page
    // schedules once it settles (R31 of the review).
    await vi.waitFor(() => expect(readsInFlight, 'a counted read is still in flight').toBe(0))
    await new Promise(resolve => setTimeout(resolve, 100))
    expect(analysisPageReads).toBe(1)
    expect(copyReads).toBe(1)
    expect(workflowRowReads).toBe(1)
    expect(datasetsReads).toBe(1)
    expect(instanceReads).toBe(1)
    expect(descriptionReads).toBe(1)
  })

  it('mounts one Start form above 1024 px, with one panel id and nothing to dismiss', async () => {
    await viewportIs(1280)
    await mountRerunPage()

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
    expect(analysisPageReads).toBe(1)
    expect(copyReads).toBe(1)
    expect(workflowRowReads).toBe(1)
    expect(datasetsReads).toBe(1)
    expect(instanceReads).toBe(1)
    expect(descriptionReads).toBe(1)
  })

  it('gives the panel room below lg by covering its container', async () => {
    await viewportIs(800)
    await mountRerunPage()

    // happy-dom cannot measure CSS layout (see packages/ui/AGENTS.md), so
    // the test pins the classes that hand the panel its room inside the
    // slideover content it renders in below lg (the analysis panel's,
    // #350); the geometry was checked in a browser at 800 px, as the MR
    // describes.
    const panel = document.querySelector('[id$="workflow-run-panel"]')
    expect(panel?.classList.contains('max-lg:absolute'), 'the panel covers its container below lg (#345)').toBe(true)
    expect(panel?.classList.contains('max-lg:inset-0')).toBe(true)
    // The covering panel paints itself, so the covered history does not
    // show through it: neither the panel's theme nor anything inside it
    // paints a background of its own.
    expect(panel?.classList.contains('max-lg:bg-default'), 'the covered history does not show through the panel').toBe(true)
    // The covered history leaves paint, tab order and assistive tech while
    // a sibling covers the content — the analysis page keys its hiding rule
    // on this attribute, the way `workflows.vue` does for the list the run
    // page covers (!334, R2). The rule itself is held by the parent-page
    // tests below; this test pins the attribute it reads.
    expect(panel?.hasAttribute('data-covers-viewport'), 'the parent takes the covered history out of reach while this sibling is present').toBe(true)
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
    // R44 of the review: the same attribute pin as on the run page — the
    // class pin sees the class and nothing else, and `inert` or `hidden`
    // on the panel hid the form with the class untouched (M3, M4). The
    // panel renders the attributes it mounts with and no other.
    expect(panel!.getAttributeNames(), 'the panel renders the attributes it mounts with and nothing that hides or disables it — inert, hidden, aria-hidden, any attribute').toEqual(['id', 'data-slot', 'data-covers-viewport', 'data-dragging', 'class'])
  })

  it('sends each of the form\'s reads once', async () => {
    // The counts would stay at one with a second copy of the form mounted:
    // every query the form runs is a Colada query, and the copies share one
    // cache entry per key, so a duplication reads once. What this test
    // holds is the acceptance's count at this width (#345) — the
    // duplication's defects showed in the state and the id, not here.
    await viewportIs(800)
    await mountRerunPage()

    // The counts wait until no read is in flight, then a short window for a
    // refetch the page schedules once it settles: counting the moment the
    // form first appeared let a read sent after that go uncounted (R31 of
    // the review, round 16). An invalidate delayed longer than the window
    // can still pass — the review names that limit.
    await vi.waitFor(() => expect(readsInFlight, 'a counted read is still in flight').toBe(0))
    await new Promise(resolve => setTimeout(resolve, 100))
    expect(analysisPageReads).toBe(1)
    expect(copyReads).toBe(1)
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
    await mountRerunPage()

    expect(document.querySelectorAll('input[name="name"]'), 'one Start form below lg').toHaveLength(1)
    const shown = document.querySelector<HTMLInputElement>('input[name="name"]')!
    shown.value = 'Typed below lg'
    shown.dispatchEvent(new Event('input'))

    // Crossing `lg` is what the pre-#345 pages branched on. The page reads
    // no breakpoint, so every flip finds the same element holding what was
    // typed; a copy that keys the panel on one remounts and loses it, which
    // is what this test is here to fail on. The loop starts at `lg=false`:
    // `viewportIs(800)` already set `lg` true, so a `true` step first would
    // change nothing (R20). What the page's container does to it when the
    // width crosses `lg` is #350's, out of scope here.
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
    await mountRerunPage()

    // The leading button in the panel's navbar is its close button.
    document.querySelector<HTMLButtonElement>('[id$="workflow-run-panel"] button')!.click()
    expect(routerPush, 'the close button leaves the page for the analyses list').toHaveBeenCalledWith('/analyses')
  })

  it('keeps the page and what was typed when Escape is pressed', async () => {
    // The page is mounted alone, so the parent's history slideover — which
    // does dismiss on Escape below `lg` — is not here; that dismissal is
    // #350's (R6, known not fixed). What these presses hold off is the
    // page's own code: a shortcut or a keydown handler of its own for the
    // key would leave with what was typed (R24 of the review), and the
    // panel's close button is the only way out the page itself provides
    // (#345). R51 of the review: that gap went the other way too — the
    // presses never ran with the parent mounted, so an Escape shortcut in
    // the parent passed every press; the route-mounted run below covers
    // it, above `lg` only, since below `lg` the slideover would fail these
    // presses on R6.
    await escapeLeavesTheFormAlone(async () => {
      await mountRerunPage()
    }, [1280, 800, 390])
  })

  it('keeps the real route\'s page and what was typed when Escape is pressed', async () => {
    // R51 of the review: the presses ran only with the page mounted alone,
    // so an Escape shortcut added by the parent — `defineShortcuts` in
    // `analyses/[analysisId].vue` leaving for `/analyses` — passed every
    // press while a reader on the real route left the page and lost what
    // was typed. The presses run here the way they run on the page alone:
    // the same spies, the same holds. Only above `lg`: below it the
    // parent's slideover dismisses on Escape — R6, known not fixed,
    // #350's — and the presses would fail on that defect, not on the
    // page's own code.
    await escapeLeavesTheFormAlone(mountAnalysisDetailPageWithRerun, [1280])
  })

  /** Mount the analysis page around the rerun page, above `lg`. */
  async function mountAnalysisDetailPageWithRerun() {
    breakpoint.refs!.lg.value = false
    await mountAnalysisDetailPage(NuxtPageRerunStub)
    await vi.waitFor(() => {
      const input = document.querySelector<HTMLInputElement>('input[name="name"]')
      expect(input?.value, 'the rerun page rendered with the copy seeded into it').toBe('Copy of First run')
    })
  }

  async function escapeLeavesTheFormAlone(mount: () => Promise<void>, widths: number[]) {
    // R28 of the review: the presses hold both shapes at every width the
    // caller names — 1280, 800 and 390 px for the page alone. A page-side
    // shortcut that left only below `lg` — the shape `main`'s second
    // slideover had — passed every press at 1280 px, pushing /analyses at
    // 800 and 390 px. Each press is the keydown and the keyup a real key
    // press sends with it (R26 of the review), and the checks wait one
    // macrotask after each press, since the handler runs before Vue
    // re-renders and a synchronous read saw the DOM from before the key
    // (R25 of the review, round 12).
    await viewportIs(1280)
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
      for (const width of widths) {
        await pressAt(width)
      }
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

  it('takes the covered history out of reach while the rerun page covers the slideover content', async () => {
    // Below `lg` the rerun page renders inside the parent's history
    // slideover (#345), whose content stacks the history and the header
    // above the panel: painted over by the panel's opaque background, but
    // still in tab order and assistive tech, reachable inside the
    // slideover's focus trap — the Retry button, the dataset buttons, the
    // job accordions (!334, R2). The parent takes them out the way
    // `workflows.vue` takes the covered list out: a rule on the element
    // carrying the covered content, keyed on the `data-covers-viewport`
    // sibling the rerun page's panel marks itself with.
    breakpoint.refs!.lg.value = true
    await mountAnalysisDetailPage(NuxtPageRerunStub)
    await vi.waitFor(() => {
      const input = document.querySelector<HTMLInputElement>('input[name="name"]')
      expect(input?.value, 'the rerun page rendered with the copy seeded into it').toBe('Copy of First run')
    })
    // R47 of the review: the one-form and one-panel-id holds ran only where
    // the page is mounted alone; a duplicate added by the parent passed
    // them all. The counts hold them on the real route.
    expect(document.querySelectorAll('input[name="name"]'), 'the slideover renders exactly one Start form, whatever the parent duplicates beside it').toHaveLength(1)
    expect(document.querySelectorAll('[id$="workflow-run-panel"]'), 'the Start form panel id appears once, whatever the parent duplicates beside it').toHaveLength(1)
    expect(document.querySelectorAll('[role="dialog"]'), 'the rerun form sits in the one slideover dialog, and no other dialog opens beside it').toHaveLength(1)

    // The parent renders its history slideover below lg, and the rerun
    // page's panel is inside it, covering its content box.
    const dialog = document.querySelector('[role="dialog"]')
    expect(dialog, 'the parent renders its history slideover below lg').toBeTruthy()
    const covering = document.querySelector('[id$="workflow-run-panel"]')
    expect(covering, 'the rerun page renders its panel inside the slideover').toBeTruthy()
    expect(covering!.hasAttribute('data-covers-viewport'), 'the rerun page marks the panel that covers the content').toBe(true)
    expect(covering!.closest('[role="dialog"]'), 'the covering panel and the history it covers share the one slideover dialog').toBe(dialog)
    // R45 of the review: what the parent hands down through `<NuxtPage />`
    // reaches this panel — `inert` or a hiding class on the parent's
    // `<NuxtPage />` falls through the rerun page and `WorkflowRunPanel`
    // onto it, and the room tests that pin the panel mount the page
    // alone, so they never see what a parent passes. The panel keeps the
    // room classes and the attributes it mounts with — the same pins the
    // room test holds — so anything the parent adds is caught here.
    expect(covering!.className, 'the panel the rerun page renders keeps the room classes whatever the parent passes down').toBe('relative flex flex-col min-w-0 min-h-svh lg:not-last:border-e lg:not-last:border-default flex-1 overflow-auto max-lg:absolute max-lg:inset-0 max-lg:bg-default')
    expect(covering!.getAttributeNames(), 'the panel renders the attributes it mounts with and nothing the parent hands down — inert, hidden, aria-hidden, any attribute').toEqual(['id', 'data-slot', 'data-covers-viewport', 'data-dragging', 'class'])

    // The rule sits on the one element that can carry it: the history panel
    // renders more than one root element, so a class passed to it lands
    // nowhere. The wrapper holds the header and the panel together as the
    // covered content; the stubbed control stands where the real panel's
    // Retry button sits.
    const coveredControl = document.querySelector('[data-testid="covered-history-control"]')
    expect(coveredControl, 'the stub stands in for the covered panel\'s controls').toBeTruthy()
    const covered = coveredWrapperOf(coveredControl!)
    expect(covered, 'the hiding rule sits on an ancestor of the covered controls').toBeTruthy()
    expect(covered!.textContent, 'the covered wrapper holds the history and the analysis name the header shows').toContain('First run')
    expect(covered!.closest('[role="dialog"]'), 'the covered content is in the same slideover dialog').toBe(dialog)
    // The history renders the workflow's graph, and Vue Flow paints each
    // node with its own inline `visibility: visible` once it has measured
    // it — an inherited hidden loses to any direct declaration, so a second
    // rule takes the nodes out with an important one. happy-dom cannot
    // compute CSS, so this test pins the class; the browser capture in the
    // MR's description holds what it computes to.
    expect(covered!.classList.contains('[&:has(~_[data-covers-viewport])]:max-lg:[&_.vue-flow\\_\\_node]:invisible!'), 'the graph\'s own inline visibility does not keep its nodes in reach under the cover').toBe(true)

    // The tree the rule is rendered in must be one it matches: the covering
    // panel is the covered content's later sibling (`~` reads whatever sits
    // between). happy-dom's `:has` parser reads a leading `+` but not a
    // leading `~` (browsers accept both), so the sibling relation is
    // asserted with the DOM's own position, not a selector.
    expect(covered!.parentElement, 'the covered content and the covering panel are siblings — the parent\'s wrapper and the child page\'s panel render in the same content box').toBe(covering!.parentElement)
    expect(covered!.compareDocumentPosition(covering!) & Node.DOCUMENT_POSITION_FOLLOWING, 'the covering panel follows the covered content, the relation the rule\'s `~` reads').toBeTruthy()
  })

  it('counts one Start form on the real rerun route at a phone width', async () => {
    await routeCountsHold(390)
  })

  it('counts one Start form on the real rerun route below lg, at a real 800 px viewport', async () => {
    await routeCountsHold(800)
  })

  it('renders the same panel on the real route above lg, where the history sits beside it', async () => {
    // R46 of the review: above 1024 px the parent renders the rerun page
    // through the `<NuxtPage />` in its desktop branch, and no test mounted
    // that, so `inert` or a hiding class on it passed every test while a
    // desktop reader got a rerun form they could not focus or see. The
    // mount holds the panel to the room pins and the route to the one-form
    // counts — the same holds the below-`lg` mount holds. The parent and
    // the child page are real; the covered history is the same stub the
    // covered-history test mounts.
    await viewportIs(1280)
    await mountAnalysisDetailPage(NuxtPageRerunStub)
    await vi.waitFor(() => {
      const input = document.querySelector<HTMLInputElement>('input[name="name"]')
      expect(input?.value, 'the rerun page rendered with the copy seeded into it').toBe('Copy of First run')
    })
    expect(document.querySelectorAll('input[name="name"]'), 'the desktop branch renders exactly one Start form, whatever the parent duplicates beside it').toHaveLength(1)
    expect(document.querySelectorAll('[id$="workflow-run-panel"]'), 'the Start form panel id appears once, whatever the parent duplicates beside it').toHaveLength(1)
    expect(document.querySelectorAll('[role="dialog"]'), 'no dialog opens above lg, where the history sits beside the rerun page').toHaveLength(0)
    // R54 of the review: the same read counts the page-alone tests hold —
    // a parent that refetches after the child mounts sends the form's
    // reads twice on the real route.
    await vi.waitFor(() => expect(readsInFlight, 'a counted read is still in flight').toBe(0))
    await new Promise(resolve => setTimeout(resolve, 100))
    expect(analysisPageReads, 'the analysis page read once above lg, whatever the parent refetches').toBe(1)
    expect(copyReads, 'the rerun copy read once above lg, whatever the parent refetches').toBe(1)
    expect(workflowRowReads, 'the workflow row read once above lg, whatever the parent refetches').toBe(1)
    expect(datasetsReads, 'the datasets read once above lg, whatever the parent refetches').toBe(1)
    expect(instanceReads, 'the instance read once above lg, whatever the parent refetches').toBe(1)
    expect(descriptionReads, 'the description read once above lg, whatever the parent refetches').toBe(1)
    const covering = document.querySelector('[id$="workflow-run-panel"]')!
    expect(covering.className, 'the panel the rerun page renders keeps the room classes whatever the parent passes down').toBe('relative flex flex-col min-w-0 min-h-svh lg:not-last:border-e lg:not-last:border-default flex-1 overflow-auto max-lg:absolute max-lg:inset-0 max-lg:bg-default')
    expect(covering.getAttributeNames(), 'the panel renders the attributes it mounts with and nothing the parent hands down — inert, hidden, aria-hidden, any attribute').toEqual(['id', 'data-slot', 'data-covers-viewport', 'data-dragging', 'class'])
  })

  it('keeps what the reader typed when the analysis page crosses 768 px, mounted between the breakpoints', async () => {
    // R53 of the review: the rerun route's typing held only the 1024 px
    // crossing — the one R5 turns into lost typing, known not fixed,
    // #350's — so `<NuxtPage :key="isMobile ? 'phone' : 'tablet'" />` in
    // the parent's slideover passed every analysis-page test while a
    // reader who turned a phone from landscape to portrait lost what they
    // typed. Crossing 768 px stays inside the parent's slideover branch,
    // where the head keeps the same input and its value.
    await viewportIs(800)
    await mountAnalysisDetailPage(NuxtPageRerunStub)
    await vi.waitFor(() => {
      const input = document.querySelector<HTMLInputElement>('input[name="name"]')
      expect(input?.value, 'the rerun page rendered with the copy seeded into it').toBe('Copy of First run')
    })
    expect(document.querySelectorAll('input[name="name"]'), 'one Start form at 800 px, whatever the parent renders beside it').toHaveLength(1)
    expect(document.querySelectorAll('[id$="workflow-run-panel"]'), 'one Start form panel id at 800 px').toHaveLength(1)
    expect(document.querySelectorAll('[role="dialog"]'), 'the rerun form sits in the one slideover dialog at 800 px').toHaveLength(1)
    const shown = document.querySelector<HTMLInputElement>('input[name="name"]')!
    shown.value = 'Typed at 800'
    shown.dispatchEvent(new Event('input'))

    await viewportIs(390)
    await vi.waitFor(() => {
      expect(document.querySelectorAll('input[name="name"]'), 'one Start form remains after the crossing to 390 px').toHaveLength(1)
    })
    expect(document.querySelectorAll('[id$="workflow-run-panel"]'), 'one panel id remains after the crossing to 390 px').toHaveLength(1)
    expect(document.querySelectorAll('[role="dialog"]'), 'the rerun form sits in the one slideover dialog after the crossing to 390 px').toHaveLength(1)
    let remaining = document.querySelector<HTMLInputElement>('input[name="name"]')
    expect(remaining, 'the crossing to 390 px did not remount the form').toBe(shown)
    expect(remaining?.value, 'what the reader typed is still there').toBe('Typed at 800')

    await viewportIs(800)
    await vi.waitFor(() => {
      expect(document.querySelectorAll('input[name="name"]'), 'one Start form remains after the crossing back to 800 px').toHaveLength(1)
    })
    expect(document.querySelectorAll('[id$="workflow-run-panel"]'), 'one panel id remains after the crossing back to 800 px').toHaveLength(1)
    expect(document.querySelectorAll('[role="dialog"]'), 'the rerun form sits in the one slideover dialog after the crossing back to 800 px').toHaveLength(1)
    remaining = document.querySelector<HTMLInputElement>('input[name="name"]')
    expect(remaining, 'the crossing back to 800 px did not remount the form either').toBe(shown)
    expect(remaining?.value, 'what the reader typed is still there after the crossing back').toBe('Typed at 800')
    // R54 of the review: the same read counts the page-alone tests hold —
    // a parent that refetches after the child mounts sends the form's
    // reads twice on the real route.
    await vi.waitFor(() => expect(readsInFlight, 'a counted read is still in flight').toBe(0))
    await new Promise(resolve => setTimeout(resolve, 100))
    expect(analysisPageReads, 'the analysis page read once on the real rerun route, whatever the parent refetches').toBe(1)
    expect(copyReads, 'the rerun copy read once on the real rerun route, whatever the parent refetches').toBe(1)
    expect(workflowRowReads, 'the workflow row read once on the real rerun route, whatever the parent refetches').toBe(1)
    expect(datasetsReads, 'the datasets read once on the real rerun route, whatever the parent refetches').toBe(1)
    expect(instanceReads, 'the instance read once on the real rerun route, whatever the parent refetches').toBe(1)
    expect(descriptionReads, 'the description read once on the real rerun route, whatever the parent refetches').toBe(1)
  })

  it('leaves the history reachable when nothing covers the slideover content', async () => {
    // The plain analysis page below `lg` renders the same slideover with
    // the same wrapper — and no child page inside it. The rule must stay
    // inert: nothing marks a covering sibling, so the history keeps its
    // controls and its place in the tab order.
    breakpoint.refs!.lg.value = true
    await mountAnalysisDetailPage(NuxtPageEmptyStub)
    await vi.waitFor(() => {
      expect(document.querySelector('[data-testid="covered-history-control"]'), 'the history rendered in the slideover').toBeTruthy()
    })

    expect(document.querySelector('[role="dialog"]'), 'the parent still renders its history slideover below lg').toBeTruthy()
    expect(document.querySelector('[data-covers-viewport]'), 'nothing on this route covers the content').toBeNull()
    const coveredControl = document.querySelector('[data-testid="covered-history-control"]')!
    const coveredWrapper = coveredWrapperOf(coveredControl)
    expect(coveredWrapper, 'the rule is still on the wrapper, inert without a covering sibling').toBeTruthy()
    // The wrapper's class list is the two conditional rules and nothing
    // else. A class that hides it unconditionally — `max-lg:invisible`
    // without the `:has` — would take the header and the history out of
    // reach on every analysis page below `lg`, and this pin is what
    // notices one (R12: every other assertion on the file survived such a
    // class). The graph-node rule is part of the pin: it is the wrapper's
    // second hiding rule.
    expect(coveredWrapper!.className, 'the wrapper carries the conditional rules and nothing unconditional').toBe('[&:has(~_[data-covers-viewport])]:max-lg:invisible [&:has(~_[data-covers-viewport])]:max-lg:[&_.vue-flow\\_\\_node]:invisible!')
    // R36 of the review: the class pin sees the class and nothing else.
    // An attribute does the hiding just as well — `:inert` on the wrapper
    // left the header and the history's Retry, dataset and job controls
    // unclickable on every analysis page below 1024 px, with the class
    // untouched — and `hidden`, `aria-hidden`, an inline `style` or any
    // other attribute is the same door. The wrapper renders one
    // attribute, the class, and nothing else: whatever attribute the
    // wrapper grows is the hiding this pin is for. The class itself is
    // the pin above.
    expect(coveredWrapper!.getAttributeNames(), 'the wrapper renders the class attribute and nothing that hides or disables it — inert, hidden, aria-hidden, an inline style, any attribute — where nothing covers it').toEqual(['class'])
    // R39 of the review: the panel's own pins see one element — the same
    // holds here, where the wrapper's controls are its content. No
    // element inside the wrapper carries `inert` or `hidden`, and no
    // control sits inside an `aria-hidden` element, wherever nothing
    // covers it.
    const wrapperInertHidden = Array.from(coveredWrapper!.querySelectorAll('*')).filter(el => el.hasAttribute('inert') || el.hasAttribute('hidden')).map(el => el.tagName.toLowerCase())
    expect(wrapperInertHidden, 'no element inside the wrapper carries an attribute that takes it out of reach — inert, hidden — where nothing covers it').toEqual([])
    const outOfReachControls = Array.from(coveredWrapper!.querySelectorAll('a, button')).filter((control) => {
      let el: Element | null = control
      while (el && el !== coveredWrapper) {
        if (el.getAttribute('aria-hidden') === 'true') {
          return true
        }
        el = el.parentElement
      }
      return false
    }).map(el => el.tagName.toLowerCase())
    expect(outOfReachControls, 'no history control sits inside an aria-hidden element — out of the accessibility tree while nothing covers it').toEqual([])
    // R42 of the review, the same gap by symmetry: the checks above see
    // attributes, not classes, and a hiding class one level inside the
    // wrapper — `class="max-lg:invisible"` on the history panel — would
    // leave the history unreachable below `lg` with the wrapper's own
    // pins untouched. The chain from the history's control to the
    // wrapper, every attribute held to what it renders on the head, is
    // the same hold the Escape presses put on the form's chain (R38) and
    // the list's tests put on theirs; the wrapper's own element is held
    // by the two pins above.
    const chainToTheWrapper = () => {
      let element: Element | null = coveredControl
      const chain: Array<Record<string, string>> = []
      while (element && element !== coveredWrapper) {
        chain.push(Object.fromEntries(Array.from(element.attributes, a => [a.name, a.value] as const)))
        element = element.parentElement
      }
      if (element !== coveredWrapper) {
        throw new Error('the history control is not inside the wrapper')
      }
      return chain
    }
    expect(chainToTheWrapper(), 'every element from the history control to the wrapper renders the attributes it renders on the head, class included — a hiding class on any of them is caught the way an attribute is').toEqual([
      { 'data-testid': 'covered-history-control', 'type': 'button' },
      { 'analysis-id': '7' },
    ])
  })

  it('leaves the history reachable beside the results page, which covers nothing', async () => {
    // The results page is the analysis page's other child route. The claim
    // that the rules stay inert there has to be held with the real page in
    // the child slot, not an empty stub (R19): a `data-covers-viewport` mark
    // on it would aim the wrapper's rules at a route where nothing covers
    // the content, hiding the header and the history below `lg`.
    breakpoint.refs!.lg.value = true
    await mountAnalysisDetailPage(NuxtPageResultsStub)
    await vi.waitFor(() => {
      expect(document.querySelector('[data-testid="covered-history-control"]'), 'the history rendered in the slideover').toBeTruthy()
    })

    expect(document.body.textContent, 'the results page rendered its registered view beside the wrapper').toContain('satellite view for analysis 7')
    expect(document.querySelector('[role="dialog"]'), 'the parent renders its history slideover below lg').toBeTruthy()
    expect(document.querySelector('[data-covers-viewport]'), 'nothing on the results route covers the content').toBeNull()
  })
})
