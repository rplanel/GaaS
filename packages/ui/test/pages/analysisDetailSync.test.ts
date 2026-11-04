import { UApp } from '#components'
import { SUPABASE_ANALYSES_QUERY_KEYS, useToast } from '#imports'
import { mockNuxtImport, mountSuspended, registerEndpoint } from '@nuxt/test-utils/runtime'
import { createError, setResponseStatus } from 'h3'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { ref } from 'vue'
import AnalysisDetailPage from '../../app/pages/analyses/[analysisId].vue'

/** The route parameter each test opens the page under; each picks its own id so none meets another's cache entry. */
const analysisIdParam = ref('7')

/** Both the analysis page and its results child ask for the route; they read the same params. */
mockNuxtImport('useRoute', () => () => ({ params: { analysisId: analysisIdParam.value } }))
mockNuxtImport('useSupabaseClient', () => () => ({} as never))
mockNuxtImport('useSupabaseRealtime', () => () => {})

/**
 * The query the page reads its analysis under, under its real key, serving the
 * header alone: the sync button the tests press lives in it.
 */
mockNuxtImport('analysisByIdWithOutputsAndWorkflowsQuery', () => ({ id }: { id: number }) => ({
  key: SUPABASE_ANALYSES_QUERY_KEYS.byIdWithOutputsAndWorkflows(id, true, true),
  query: async () => ({
    id,
    name: 'Integrons of E. coli',
    created_at: '2026-09-23T10:00:00Z',
    workflows: { id: 1, name: 'Integron Finder', name_key: 'integronFinder', version_key: '0.11' },
    analysis_outputs: [],
  }),
}))

/** What the page handed `log.error`, in order (#208). */
const { loggedErrors } = vi.hoisted(() => ({ loggedErrors: [] as unknown[] }))

/** evlog's client `log`, auto-imported, keeping what is logged as an error. */
mockNuxtImport('log', () => ({
  error: (event: unknown) => {
    loggedErrors.push(event)
  },
  warn: () => {},
  info: () => {},
  debug: () => {},
}))

/**
 * Set, the endpoint answers the sync with this error and queues nothing
 * (#208). `withoutReasonPhrase` answers the status line with no reason
 * phrase, as HTTP/2 does, so the server's words arrive in the JSON body
 * alone (!215, R4). `noWordsAtAll` answers words nowhere — no JSON body,
 * as when the network fails or a proxy answers a page.
 */
let syncRefusal:
  | { statusCode: number, statusMessage: string, withoutReasonPhrase?: boolean }
  | { noWordsAtAll: true }
  | undefined

/** The id of the analysis each test syncs: one per test, each with its own endpoint registration. */
const SYNC_IDS = [7, 8, 9, 10, 11, 12]

for (const id of SYNC_IDS) {
  registerEndpoint(`/api/db/analyses/${id}/sync`, {
    method: 'POST',
    handler: (event) => {
      if (syncRefusal && 'noWordsAtAll' in syncRefusal) {
        // No JSON body the words reader can find: only the status, and a
        // body that is not an object.
        setResponseStatus(event, 500, '')
        return 'the server answered a page, not a JSON body'
      }
      if (syncRefusal && 'withoutReasonPhrase' in syncRefusal) {
        const { statusCode, statusMessage } = syncRefusal
        setResponseStatus(event, statusCode, '')
        // The body Nitro's error handler writes for a thrown error.
        return { error: true, statusCode, statusMessage, message: statusMessage }
      }
      if (syncRefusal)
        throw createError(syncRefusal)
      return { analysisId: id, status: 'queued', task: 'galaxy:sync-analyses' }
    },
  })
}

/** The page, without its panel and its results child, which run none of what is asserted here. */
async function mountPage() {
  return mountSuspended({
    components: { UApp, AnalysisDetailPage },
    template: '<UApp><AnalysisDetailPage /></UApp>',
  }, { attachTo: document.body, global: { stubs: { NuxtPage: true, AnalysisHistoryPanel: true } } })
}

/**
 * Press "Sync now", as a reader does. The button carries an icon and no
 * label, and it is the only one whose icon is `refresh-cw` ("Run Again"
 * next to it is `refresh-ccw`).
 */
async function pressSync(mounted: Awaited<ReturnType<typeof mountPage>>) {
  const button = await vi.waitFor(() => {
    const found = mounted.findAll('button').find(candidate => candidate.html().includes('refresh-cw'))
    expect(found, 'the page offers Sync now').toBeTruthy()
    return found!
  })
  await button.trigger('click')
}

/**
 * The toasts raised, as `useToast` holds them. The colour is what marks a
 * failure apart from a notice, and it is not in the text (!215, R3).
 */
function raisedToasts() {
  return useToast().toasts.value.map(({ title, description, color }) => ({ title, description, color }))
}

/**
 * Every rejection left unhandled while the test runs, collected until it
 * finishes. Node reports one once the microtasks have run, so wait a
 * macrotask (`setTimeout(0)`) before asserting the list is empty.
 */
function collectUnhandled() {
  const unhandled: unknown[] = []
  const onRejection = (reason: unknown) => {
    unhandled.push(reason)
  }
  process.on('unhandledRejection', onRejection)
  onTestFinished(() => {
    process.off('unhandledRejection', onRejection)
  })
  return unhandled
}

/**
 * One test per status the sync endpoint can answer the page (#208): 401 a
 * caller with no session, 403 another owner's analysis, 404 an analysis
 * that is gone (or an id that is no number), 503 a Galaxy that is down,
 * 500 anything unmapped. The reader is told a sentence for the status,
 * never ofetch's request line, and the log keeps the server's own words.
 * The last test answers no words at all, as a network failure does: the
 * log then names the request itself, the fallback the page's comment
 * promises.
 */
describe('a sync the analysis page fails to queue', () => {
  let page: Awaited<ReturnType<typeof mountPage>> | undefined

  beforeEach(() => {
    syncRefusal = undefined
    loggedErrors.length = 0
  })

  afterEach(() => {
    page?.unmount()
    page = undefined
    // A toast is kept in app-wide state, so the next mount's `UApp` would show
    // this test's again.
    useToast().clear()
    document.body.innerHTML = ''
  })

  // The one 401 the endpoint can answer: its words are a bare "Unauthorized",
  // so the toast says what to do instead.
  it('tells the reader a sync refused for an expired session to sign in again, and throws nothing', async () => {
    const unhandled = collectUnhandled()
    analysisIdParam.value = '7'
    syncRefusal = { statusCode: 401, statusMessage: 'Unauthorized' }
    page = await mountPage()

    await pressSync(page)

    await vi.waitFor(() => {
      expect(document.body.textContent).toContain('Your session expired. Sign in again to sync it.')
    })
    expect(document.body.textContent).not.toContain('/api/db/analyses')
    expect(raisedToasts()).toEqual([{
      title: 'Sync failed',
      description: 'Your session expired. Sign in again to sync it.',
      color: 'error',
    }])
    expect(loggedErrors).toEqual([{
      action: 'analysis:sync_failed',
      tag: 'analyses/[analysisId]',
      analysisId: 7,
      statusCode: 401,
      error: 'Unauthorized',
    }])
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(unhandled).toEqual([])
  })

  // The analysis exists but belongs to another reader: the endpoint refuses
  // the sync, and its bare "Forbidden" names nobody, so the toast does.
  it('tells the reader a sync refused because the analysis is another reader\'s, and throws nothing', async () => {
    const unhandled = collectUnhandled()
    analysisIdParam.value = '8'
    syncRefusal = { statusCode: 403, statusMessage: 'Forbidden' }
    page = await mountPage()

    await pressSync(page)

    await vi.waitFor(() => {
      expect(document.body.textContent).toContain('You are not allowed to sync this analysis.')
    })
    expect(document.body.textContent).not.toContain('/api/db/analyses')
    expect(raisedToasts()).toEqual([{
      title: 'Sync failed',
      description: 'You are not allowed to sync this analysis.',
      color: 'error',
    }])
    expect(loggedErrors).toEqual([{
      action: 'analysis:sync_failed',
      tag: 'analyses/[analysisId]',
      analysisId: 8,
      statusCode: 403,
      error: 'Forbidden',
    }])
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(unhandled).toEqual([])
  })

  // Deleted elsewhere, in another tab, and not yet announced: the endpoint
  // answers 404, and the page's own id may be no number as well, which the
  // endpoint folds into the same answer.
  it('tells the reader a sync of an analysis that is gone, and throws nothing', async () => {
    const unhandled = collectUnhandled()
    analysisIdParam.value = '9'
    syncRefusal = { statusCode: 404, statusMessage: 'Analysis not found' }
    page = await mountPage()

    await pressSync(page)

    await vi.waitFor(() => {
      expect(document.body.textContent).toContain('The analysis is no longer there. It may have been deleted elsewhere.')
    })
    expect(document.body.textContent).not.toContain('/api/db/analyses')
    expect(raisedToasts()).toEqual([{
      title: 'Sync failed',
      description: 'The analysis is no longer there. It may have been deleted elsewhere.',
      color: 'error',
    }])
    expect(loggedErrors).toEqual([{
      action: 'analysis:sync_failed',
      tag: 'analyses/[analysisId]',
      analysisId: 9,
      statusCode: 404,
      error: 'Analysis not found',
    }])
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(unhandled).toEqual([])
  })

  // Anything the endpoint does not map is this server's fault, and the
  // reason goes to the log alone.
  it('tells the reader nothing but a fixed sentence for a sync the server failed on, and throws nothing', async () => {
    const unhandled = collectUnhandled()
    analysisIdParam.value = '10'
    syncRefusal = { statusCode: 500, statusMessage: 'Internal Server Error' }
    page = await mountPage()

    await pressSync(page)

    await vi.waitFor(() => {
      expect(document.body.textContent).toContain('Sync request failed. Please try again or check the analysis status.')
    })
    expect(document.body.textContent).not.toContain('/api/db/analyses')
    expect(raisedToasts()).toEqual([{
      title: 'Sync failed',
      description: 'Sync request failed. Please try again or check the analysis status.',
      color: 'error',
    }])
    expect(loggedErrors).toEqual([{
      action: 'analysis:sync_failed',
      tag: 'analyses/[analysisId]',
      analysisId: 10,
      statusCode: 500,
      error: 'Internal Server Error',
    }])
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(unhandled).toEqual([])
  })

  // The sync asks Galaxy to do the work, so a Galaxy that is down refuses
  // it, and the reader is told to wait rather than retry now. Answered as
  // HTTP/2 does, with no reason phrase: the log still records the server's
  // words, which only the body carries (!215, R1 and R4).
  it('tells the reader a sync refused because Galaxy is down to try again later, and logs the server\'s words', async () => {
    const unhandled = collectUnhandled()
    analysisIdParam.value = '11'
    syncRefusal = { statusCode: 503, statusMessage: 'Galaxy service is unavailable', withoutReasonPhrase: true }
    page = await mountPage()

    await pressSync(page)

    await vi.waitFor(() => {
      expect(document.body.textContent).toContain('Galaxy is unavailable right now. Try again in a few minutes.')
    })
    expect(document.body.textContent).not.toContain('/api/db/analyses')
    expect(raisedToasts()).toEqual([{
      title: 'Sync failed',
      description: 'Galaxy is unavailable right now. Try again in a few minutes.',
      color: 'error',
    }])
    expect(loggedErrors).toEqual([{
      action: 'analysis:sync_failed',
      tag: 'analyses/[analysisId]',
      analysisId: 11,
      statusCode: 503,
      error: 'Galaxy service is unavailable',
    }])
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(unhandled).toEqual([])
  })

  // Answered with no words anywhere: no JSON body, as when the network fails
  // or a proxy answers a page, so `serverWordsOf` finds nothing and the log
  // names the request itself, through ofetch's own message — the fallback
  // the page's comment promises for this case. The reader still gets the
  // fixed sentence, never the request line.
  it('logs the request\'s own name for a sync that answers no words, and keeps the fixed sentence', async () => {
    const unhandled = collectUnhandled()
    analysisIdParam.value = '12'
    syncRefusal = { noWordsAtAll: true }
    page = await mountPage()

    await pressSync(page)

    await vi.waitFor(() => {
      expect(document.body.textContent).toContain('Sync request failed. Please try again or check the analysis status.')
    })
    expect(document.body.textContent).not.toContain('/api/db/analyses')
    expect(raisedToasts()).toEqual([{
      title: 'Sync failed',
      description: 'Sync request failed. Please try again or check the analysis status.',
      color: 'error',
    }])
    // With no body, ofetch's message is the request line, which the log
    // keeps: it names what was asked of whom, the one thing known.
    const logged = loggedErrors[0] as { action: string, tag: string, analysisId: number, statusCode: number | undefined, error: unknown }
    expect(logged.action).toBe('analysis:sync_failed')
    expect(logged.tag).toBe('analyses/[analysisId]')
    expect(logged.analysisId).toBe(12)
    expect(logged.statusCode).toBe(500)
    expect(logged.error, 'the log names the request, as the page\'s comment promises').toContain('/api/db/analyses/12/sync')
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(unhandled).toEqual([])
  })
})
