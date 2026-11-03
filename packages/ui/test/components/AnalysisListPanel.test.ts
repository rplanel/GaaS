import type { analysesListWithWorkflowAndHistoryQuery } from '#imports'
import { UApp, UDashboardGroup } from '#components'
import { analysesListQuery, analysisByIdWithOutputsAndWorkflowsQuery, SUPABASE_ANALYSES_QUERY_KEYS, useQuery, useQueryCache, useSupabaseClient, useToast } from '#imports'
import { mockNuxtImport, mountSuspended, registerEndpoint } from '@nuxt/test-utils/runtime'
import { createError, setResponseStatus } from 'h3'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { defineComponent, h } from 'vue'
import AnalysisListPanel from '../../app/components/analysis/AnalysisListPanel.vue'
import AnalysesPage from '../../app/pages/analyses.vue'

/** The one analysis the list holds, as the list query serves it, reduced to what the panel reads. */
const ANALYSIS = {
  id: 5,
  name: 'Integrons of E. coli',
  state: 'ok',
  histories: { is_sync: true },
  workflows: { name: 'Integron Finder', version_key: '2.0', name_key: 'integronFinder' },
}

const { updates, writes, stored, realtimeListeners, loggedErrors } = vi.hoisted(() => ({
  /** What the panel handed `log.error`, in order (#201). */
  loggedErrors: [] as unknown[],
  /** Every update the panel sent to the analyses table, in the order it sent them. */
  updates: [] as { table: string, values: unknown, id: unknown }[],
  /**
   * What a sent update waits on before it answers; a test holds the write by
   * replacing it. `refusal`, when set, is the error Supabase answers instead,
   * and the row is left as it was (#201).
   */
  writes: {
    answered: Promise.resolve() as Promise<void>,
    refusal: undefined as { message: string, code: string } | undefined,
  },
  /**
   * The analyses the database holds. A write changes them, and a list shows
   * the change only once it reads again: every query below answers from here.
   */
  stored: {
    analyses: [] as { id: number, name: string, state: string }[],
    /** Set, the lists cannot be read, as when the network fails after a write. */
    unreadable: false,
  },
  /** The table each realtime subscription listens to, the options it passed, and what it runs on a change. */
  realtimeListeners: [] as { table: string, options: unknown, onChange: () => void }[],
}))

mockNuxtImport('useSupabaseClient', () => () => ({
  schema: () => ({
    from: (table: string) => ({
      update: (values: Record<string, unknown>) => ({
        eq: (_column: string, id: unknown) => ({
          select: async () => {
            updates.push({ table, values, id })
            await writes.answered
            if (writes.refusal)
              return { data: null, error: writes.refusal }
            const row = stored.analyses.find(analysis => analysis.id === id)
            if (row)
              Object.assign(row, values)
            return { data: [], error: null }
          },
        }),
      }),
    }),
  }),
}))

/**
 * Each query keeps the key its real factory gives it, since the key is what a
 * write has to reach, and answers from `stored` rather than from Supabase.
 */
mockNuxtImport<typeof analysesListWithWorkflowAndHistoryQuery>('analysesListWithWorkflowAndHistoryQuery', original => options => ({
  ...original(options),
  query: async () => {
    if (stored.unreadable)
      throw new Error('the list could not be read')
    return stored.analyses.map(analysis => ({ ...ANALYSIS, ...analysis })) as never
  },
}))
mockNuxtImport<typeof analysesListQuery>('analysesListQuery', original => options => ({
  ...original(options),
  query: async () => {
    if (stored.unreadable)
      throw new Error('the list could not be read')
    return stored.analyses.map(({ id, name }) => ({ id, name }))
  },
}))
mockNuxtImport<typeof analysisByIdWithOutputsAndWorkflowsQuery>('analysisByIdWithOutputsAndWorkflowsQuery', original => options => ({
  ...original(options),
  query: async () => ({ ...stored.analyses.find(analysis => analysis.id === options.id) }) as never,
}))

/** evlog's client `log`, auto-imported, keeping what is logged as an error. */
mockNuxtImport('log', () => ({
  error: (event: unknown) => {
    loggedErrors.push(event)
  },
  warn: () => {},
  info: () => {},
  debug: () => {},
}))

mockNuxtImport('useSupabaseRealtime', () => (table: string, onChange: () => void, options?: unknown) => {
  realtimeListeners.push({ table, options, onChange })
})

/** What Supabase does with a row change: every subscription to the table hears it. */
function changeRowIn(table: string) {
  for (const listener of realtimeListeners) {
    if (listener.table === table)
      listener.onChange()
  }
}

/** The cache every mount in this file shares, kept to empty it between tests. */
let queryCache: ReturnType<typeof useQueryCache> | undefined

/**
 * The other readers of the analyses the panel changes, outside the panel: the
 * layout's sidebar counts them under the same `list()` key, and the analysis
 * page names the one it is opened on in its header.
 */
const OtherReaders = defineComponent({
  setup(_props, { slots }) {
    const supabase = useSupabaseClient()
    const { data: sidebar } = useQuery(() => analysesListQuery({ supabase }))
    const { data: header } = useQuery(() => analysisByIdWithOutputsAndWorkflowsQuery({ id: ANALYSIS.id, supabase }))
    queryCache = useQueryCache()
    return () => h('div', [
      slots.default?.(),
      h('p', { 'data-testid': 'sidebar-count' }, sidebar.value === undefined ? '' : String(sidebar.value.length)),
      h('p', { 'data-testid': 'page-header' }, header.value?.name ?? ''),
    ])
  },
})

let panel: Awaited<ReturnType<typeof mountPanel>> | undefined

async function mountPanel() {
  return mountSuspended({
    components: { UApp, AnalysisListPanel, OtherReaders },
    template: '<UApp><OtherReaders><AnalysisListPanel /></OtherReaders></UApp>',
  }, { attachTo: document.body })
}

/** What one of the other readers shows. */
function shownBy(mounted: NonNullable<typeof panel>, reader: 'sidebar-count' | 'page-header') {
  return mounted.find(`[data-testid="${reader}"]`).text()
}

/** What the panel itself lists, without the other readers' text beside it. */
function listed(mounted: NonNullable<typeof panel>) {
  return mounted.findComponent(AnalysisListPanel).text()
}

/** The ids the delete endpoint was asked for, in order. */
let deleteRequests: number[] = []
/** Set, the endpoint answers with this error and deletes nothing (#201). */
/**
 * Set, the endpoint answers with this error and deletes nothing (#201).
 * `withoutReasonPhrase` answers the status line with no reason phrase, as
 * HTTP/2 does, so the server's words arrive in the JSON body alone (!215, R4).
 */
let deleteRefusal: { statusCode: number, statusMessage: string, withoutReasonPhrase?: boolean } | undefined

registerEndpoint(`/api/db/analyses/${ANALYSIS.id}`, {
  method: 'DELETE',
  handler: (event) => {
    deleteRequests.push(ANALYSIS.id)
    if (deleteRefusal?.withoutReasonPhrase) {
      const { statusCode, statusMessage } = deleteRefusal
      setResponseStatus(event, statusCode, '')
      // The body Nitro's error handler writes for a thrown error.
      return { error: true, statusCode, statusMessage, message: statusMessage }
    }
    if (deleteRefusal)
      throw createError(deleteRefusal)
    stored.analyses = stored.analyses.filter(analysis => analysis.id !== ANALYSIS.id)
    return { id: ANALYSIS.id }
  },
})

/**
 * Open the analysis's action menu and press one of its entries, as a reader
 * does. The menu renders in a portal on `document.body`, outside the wrapper,
 * and each entry is a slot whose own element carries the click handler, so
 * the innermost element reading the entry's label is the one pressed.
 */
async function pressInMenu(mounted: NonNullable<typeof panel>, label: 'Rename' | 'Delete') {
  const trigger = await vi.waitFor(() => {
    const found = mounted.find('button[aria-haspopup="menu"]')
    expect(found.exists(), 'the analysis is listed with its action menu').toBe(true)
    return found
  })
  await trigger.trigger('click')
  const entry = await vi.waitFor(() => {
    const labels = [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"] div')]
      .filter(element => element.textContent?.trim() === label)
    expect(labels.length, `the menu offers ${label}`).toBeGreaterThan(0)
    return labels.at(-1)!
  })
  entry.click()
}

/** Press Rename in the analysis's menu, and wait for the name to open for editing. */
async function startRenaming(mounted: NonNullable<typeof panel>) {
  await pressInMenu(mounted, 'Rename')
  return vi.waitFor(() => {
    const input = mounted.find<HTMLInputElement>('input[aria-label="Name of the analysis"]')
    expect(input.exists(), 'the name is open for editing').toBe(true)
    return input
  })
}

/** Type `name` over the one being edited, then press the button that saves it. */
async function rename(mounted: NonNullable<typeof panel>, name: string) {
  const input = await startRenaming(mounted)
  await input.setValue(name)
  await mounted.find('button[aria-label="Save the name"]').trigger('click')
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

beforeEach(() => {
  updates.length = 0
  writes.answered = Promise.resolve()
  writes.refusal = undefined
  stored.analyses = [{ id: ANALYSIS.id, name: ANALYSIS.name, state: ANALYSIS.state }]
  stored.unreadable = false
  deleteRequests = []
  deleteRefusal = undefined
  loggedErrors.length = 0
})

afterEach(() => {
  panel?.unmount()
  panel = undefined
  // A toast is kept in app-wide state, so the next mount's `UApp` would show
  // this test's again.
  useToast().clear()
  document.body.innerHTML = ''
  realtimeListeners.length = 0
  // Every test starts from a cold cache: an answer still fresh from the
  // previous test would otherwise be served without reading `stored`.
  for (const entry of queryCache?.getEntries() ?? [])
    queryCache!.remove(entry)
})

/**
 * #80. Pinia Colada's `refresh` reads again only an entry older than its stale
 * time, 5 s by default, so a list refreshed right after a write could show the
 * rows as they were before it. Colada reads the age off `Date.now()`, so with
 * the clock stood still every entry stays inside its stale time, however slow
 * the run, and only a read that ignores it can pass.
 */
describe('the lists after a write', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] })
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('takes a deleted analysis off the list, and off the sidebar\'s count', async () => {
    panel = await mountPanel()
    await vi.waitFor(() => {
      expect(listed(panel!)).toContain(ANALYSIS.name)
      expect(shownBy(panel!, 'sidebar-count')).toBe('1')
    })

    await pressInMenu(panel, 'Delete')

    await vi.waitFor(() => expect(deleteRequests).toEqual([ANALYSIS.id]))
    await vi.waitFor(() => {
      expect(listed(panel!)).toContain('No analyses yet')
      expect(shownBy(panel!, 'sidebar-count')).toBe('0')
    })
  })

  it('shows a renamed analysis under its new name, in the list and in its page\'s header', async () => {
    panel = await mountPanel()
    await vi.waitFor(() => {
      expect(listed(panel!)).toContain(ANALYSIS.name)
      expect(shownBy(panel!, 'page-header')).toBe(ANALYSIS.name)
    })

    await rename(panel, 'Integrons, renamed')

    await vi.waitFor(() => expect(updates).toHaveLength(1))
    await vi.waitFor(() => {
      expect(listed(panel!)).toContain('Integrons, renamed')
      expect(shownBy(panel!, 'page-header')).toBe('Integrons, renamed')
    })
  })

  // The list shows every analysis of the user's, so it hears the whole table:
  // tied to one analysis, it would miss a change to any other (!213, R1).
  it('listens to every analysis, not to one', async () => {
    panel = await mountPanel()

    expect(realtimeListeners.map(({ table, options }) => [table, options])).toEqual([['analyses', undefined]])
  })

  // A realtime change is a write too, made by the sync or by another tab.
  it('shows a change made elsewhere as soon as Supabase announces it', async () => {
    panel = await mountPanel()
    await vi.waitFor(() => expect(listed(panel!)).toContain(ANALYSIS.name))

    stored.analyses[0]!.name = 'Renamed in another tab'
    changeRowIn('analyses')

    await vi.waitFor(() => expect(listed(panel!)).toContain('Renamed in another tab'))
  })

  // A list that cannot be read again holds the failure as its error, where
  // `useQuery`'s own `refresh` left it, never as an unhandled rejection
  // (!211, R4).
  it('leaves no unhandled rejection when the lists cannot be read again after a delete', async () => {
    const rejections = collectUnhandled()
    panel = await mountPanel()
    await vi.waitFor(() => expect(shownBy(panel!, 'sidebar-count')).toBe('1'))
    stored.unreadable = true

    await pressInMenu(panel, 'Delete')

    await vi.waitFor(() => expect(deleteRequests).toEqual([ANALYSIS.id]))
    await vi.waitFor(() => {
      const statuses = queryCache!.getEntries({ key: SUPABASE_ANALYSES_QUERY_KEYS.list() })
        .map(entry => entry.state.value.status)
      expect(statuses, 'both lists tried to read again, and failed').toEqual(['error', 'error'])
    })
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(rejections).toEqual([])
  })

  // The analyses page counts the list beside its title under the sidebar's
  // key, so the delete that reaches the sidebar reaches the badge too (!211, R3).
  it('counts a deleted analysis off the analyses page\'s badge', async () => {
    panel = await mountSuspended({
      components: { UApp, UDashboardGroup, AnalysesPage, OtherReaders },
      template: '<UApp><UDashboardGroup><AnalysesPage /></UDashboardGroup><OtherReaders /></UApp>',
    }, { attachTo: document.body })
    const badge = () => {
      const title = panel!.findAll('span').find(span => span.text() === 'Analyses')
      expect(title, 'the page names its list').toBeDefined()
      return title!.element.nextElementSibling?.textContent?.trim()
    }
    await vi.waitFor(() => {
      expect(listed(panel!)).toContain(ANALYSIS.name)
      expect(badge()).toBe('1')
    })

    await pressInMenu(panel, 'Delete')

    await vi.waitFor(() => expect(deleteRequests).toEqual([ANALYSIS.id]))
    await vi.waitFor(() => expect(badge()).toBe('0'))
  })

  // The sidebar has no channel of its own: the list's handler is what reads
  // its count again (!211, R1).
  it('lists an analysis started elsewhere, and counts it in the sidebar, as soon as Supabase announces it', async () => {
    panel = await mountPanel()
    await vi.waitFor(() => {
      expect(listed(panel!)).toContain(ANALYSIS.name)
      expect(shownBy(panel!, 'sidebar-count')).toBe('1')
    })

    stored.analyses.push({ id: 6, name: 'Started in another tab', state: 'new' })
    changeRowIn('analyses')

    await vi.waitFor(() => {
      expect(listed(panel!)).toContain('Started in another tab')
      expect(shownBy(panel!, 'sidebar-count')).toBe('2')
    })
  })
})

/**
 * #194. Starting an analysis refuses a blank or over-long name and stores it
 * trimmed; the rename wrote whatever was typed, so it stored names the start
 * would never have let through. Both now apply nuxt-galaxy's one rule.
 */
describe('renaming an analysis from the list', () => {
  it('writes nothing for a name of only spaces, and says a name is required', async () => {
    panel = await mountPanel()

    await rename(panel, '   ')

    await vi.waitFor(() => {
      expect(panel!.text()).toContain('Required')
    })
    expect(updates).toEqual([])
  })

  // A screen reader reads the refusal out on the box it describes, so the box
  // is named, as the start form names the same value (!206, R2).
  it('says a refusal against the box it refuses, which is named', async () => {
    panel = await mountPanel()

    await rename(panel, '   ')

    await vi.waitFor(() => {
      expect(panel!.text()).toContain('Required')
    })
    const input = panel.find('input[aria-label="Name of the analysis"]').element
    expect(input.getAttribute('aria-invalid')).toBe('true')
    const description = document.getElementById(input.getAttribute('aria-describedby') ?? '')
    expect(description?.textContent?.trim()).toBe('Required')
  })

  // The box a reader clears is still open: it used to close the moment it
  // emptied, which left nowhere to say why nothing was written.
  it('writes nothing for a cleared name, and keeps the box open to say a name is required', async () => {
    panel = await mountPanel()

    await rename(panel, '')

    await vi.waitFor(() => {
      expect(panel!.text()).toContain('Required')
    })
    expect(panel.find('input').exists()).toBe(true)
    expect(updates).toEqual([])
  })

  it('forgets a refusal once renaming is cancelled', async () => {
    panel = await mountPanel()
    await rename(panel, '   ')
    await vi.waitFor(() => {
      expect(panel!.text()).toContain('Required')
    })

    await panel.find('button[aria-label="Cancel renaming"]').trigger('click')
    const input = await startRenaming(panel)

    expect(input.element.value, 'renaming opened again').toBe(ANALYSIS.name)
    expect(panel.text()).not.toContain('Required')
  })

  it('forgets a refusal once Rename is pressed again, which puts the stored name back', async () => {
    panel = await mountPanel()
    await rename(panel, '   ')
    await vi.waitFor(() => {
      expect(panel!.text()).toContain('Required')
    })

    const input = await startRenaming(panel)

    await vi.waitFor(() => {
      expect(input.element.value, 'the stored name is back in the box').toBe(ANALYSIS.name)
    })
    expect(panel.text()).not.toContain('Required')
  })

  it('forgets a refusal once a corrected name is written', async () => {
    panel = await mountPanel()
    const input = await startRenaming(panel)
    await input.setValue('   ')
    await panel.find('button[aria-label="Save the name"]').trigger('click')
    await vi.waitFor(() => {
      expect(panel!.text()).toContain('Required')
    })

    await input.setValue('Integrons, again')
    await panel.find('button[aria-label="Save the name"]').trigger('click')
    await vi.waitFor(() => {
      expect(updates).toHaveLength(1)
    })
    await startRenaming(panel)

    expect(panel.text()).not.toContain('Required')
  })

  // The write is held, so the box is still open: a write that answered would
  // close it, and the refusal would be gone whether or not it was forgotten.
  it('forgets a refusal once a corrected name passes, before the write answers', async () => {
    panel = await mountPanel()
    const input = await startRenaming(panel)
    await input.setValue('   ')
    await panel.find('button[aria-label="Save the name"]').trigger('click')
    await vi.waitFor(() => {
      expect(panel!.text()).toContain('Required')
    })
    let answer!: () => void
    writes.answered = new Promise((resolve) => {
      answer = resolve
    })

    await input.setValue('Integrons, again')
    await panel.find('button[aria-label="Save the name"]').trigger('click')
    await vi.waitFor(() => {
      expect(updates, 'the corrected name is being written').toHaveLength(1)
    })

    expect(panel.find('input').exists(), 'the write has not answered').toBe(true)
    expect(panel.text()).not.toContain('Required')
    answer()
    await vi.waitFor(() => {
      expect(panel!.find('input').exists(), 'the write answered').toBe(false)
    })
  })

  it('writes the name trimmed', async () => {
    panel = await mountPanel()

    await rename(panel, '  x  ')

    await vi.waitFor(() => {
      expect(updates).toEqual([{ table: 'analyses', values: { name: 'x' }, id: ANALYSIS.id }])
    })
  })

  // The column is `varchar(256)`: a longer name was refused by the database,
  // and the click handler threw with nothing shown to the reader.
  it('writes nothing for a name of 257 characters, and says how long a name may be', async () => {
    panel = await mountPanel()

    await rename(panel, 'a'.repeat(257))

    await vi.waitFor(() => {
      expect(panel!.text()).toContain('Must be at most 256 characters')
    })
    expect(updates).toEqual([])
  })
})

/**
 * #201. Each handler threw `createError` when its write failed: the reader
 * was told nothing, and under Vitest the throw from a click handler was an
 * unhandled error that failed the run.
 */
describe('a write that fails', () => {
  /**
   * The toasts raised, as `useToast` holds them. The colour is what marks a
   * failure apart from a notice, and it is not in the text (!215, R3).
   */
  function raisedToasts() {
    return useToast().toasts.value.map(({ title, description, color }) => ({ title, description, color }))
  }

  // The name passes the rule, so what refuses it is the database, for a
  // reason editing the name does not fix: it is said in a toast, not under
  // the box, which keeps the typed name for another try.
  it('tells the reader a refused rename, keeps the typed name in the box, and throws nothing', async () => {
    const unhandled = collectUnhandled()
    writes.refusal = { message: 'JWT expired', code: 'PGRST301' }
    panel = await mountPanel()

    await rename(panel, 'Integrons, renamed')

    await vi.waitFor(() => expect(updates).toHaveLength(1))
    await vi.waitFor(() => {
      expect(document.body.textContent).toContain('Could not rename the analysis')
    })
    const input = panel.find<HTMLInputElement>('input[aria-label="Name of the analysis"]')
    expect(input.exists(), 'the box is still open').toBe(true)
    expect(input.element.value).toBe('Integrons, renamed')
    expect(stored.analyses[0]!.name).toBe(ANALYSIS.name)
    expect(raisedToasts()).toEqual([{
      title: 'Could not rename the analysis',
      description: 'The name was not changed. Please try again.',
      color: 'error',
    }])
    // What Supabase said goes to the log, not to the reader (!215, R2).
    expect(loggedErrors).toEqual([{
      action: 'analysis:rename_failed',
      tag: 'AnalysisListPanel',
      analysisId: ANALYSIS.id,
      error: 'JWT expired',
      code: 'PGRST301',
    }])
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(unhandled).toEqual([])
  })

  // The one 4xx refusal the endpoint can answer this panel, whose id is always
  // a number (a 404 means the analysis is gone, below): its words are a bare
  // "Unauthorized", so the toast says what to do.
  it('tells the reader a delete refused for an expired session to sign in again, keeps the analysis listed, and throws nothing', async () => {
    const unhandled = collectUnhandled()
    deleteRefusal = { statusCode: 401, statusMessage: 'Unauthorized' }
    panel = await mountPanel()
    await vi.waitFor(() => expect(listed(panel!)).toContain(ANALYSIS.name))

    await pressInMenu(panel, 'Delete')

    await vi.waitFor(() => expect(deleteRequests).toEqual([ANALYSIS.id]))
    await vi.waitFor(() => {
      expect(document.body.textContent).toContain('Could not delete the analysis')
      expect(document.body.textContent).toContain('Your session expired. Sign in again to delete it.')
    })
    expect(document.body.textContent).not.toContain('Unauthorized')
    expect(raisedToasts()).toEqual([{
      title: 'Could not delete the analysis',
      description: 'Your session expired. Sign in again to delete it.',
      color: 'error',
    }])
    expect(listed(panel)).toContain(ANALYSIS.name)
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(unhandled).toEqual([])
  })

  // The delete removes the analysis's Galaxy history first, so a Galaxy that
  // is down refuses it, and the reader is told to wait rather than retry now.
  // Answered as HTTP/2 does, with no reason phrase: the log still records the
  // server's words, which only the body carries (!215, R1 and R4).
  it('tells the reader a delete refused because Galaxy is down to try again later, and logs the server\'s words', async () => {
    deleteRefusal = { statusCode: 503, statusMessage: 'Galaxy service is unavailable', withoutReasonPhrase: true }
    panel = await mountPanel()
    await vi.waitFor(() => expect(listed(panel!)).toContain(ANALYSIS.name))

    await pressInMenu(panel, 'Delete')

    await vi.waitFor(() => {
      expect(document.body.textContent).toContain('Could not delete the analysis')
      expect(document.body.textContent).toContain('Galaxy is unavailable right now. Try again in a few minutes.')
    })
    expect(loggedErrors).toEqual([{
      action: 'analysis:delete_failed',
      tag: 'AnalysisListPanel',
      analysisId: ANALYSIS.id,
      statusCode: 503,
      error: 'Galaxy service is unavailable',
    }])
  })

  // Deleted elsewhere, in another tab, and not yet announced: the endpoint
  // answers 404 (#206). What the reader asked for is done, so the list reads
  // again and the toast is a notice, with nothing logged as an error.
  it('reads the lists again after a delete of an analysis already gone, and says so without an error', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    onTestFinished(() => {
      vi.useRealTimers()
    })
    const unhandled = collectUnhandled()
    panel = await mountPanel()
    await vi.waitFor(() => {
      expect(listed(panel!)).toContain(ANALYSIS.name)
      expect(shownBy(panel!, 'sidebar-count')).toBe('1')
    })
    stored.analyses = []
    deleteRefusal = { statusCode: 404, statusMessage: 'Analysis not found' }

    await pressInMenu(panel, 'Delete')

    await vi.waitFor(() => expect(deleteRequests).toEqual([ANALYSIS.id]))
    await vi.waitFor(() => {
      expect(listed(panel!)).toContain('No analyses yet')
      expect(shownBy(panel!, 'sidebar-count')).toBe('0')
    })
    expect(raisedToasts()).toEqual([{
      title: 'Analysis already deleted',
      description: 'It was deleted elsewhere, so it is no longer listed.',
      color: 'neutral',
    }])
    expect(loggedErrors).toEqual([])
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(unhandled).toEqual([])
  })

  // A 500 is what the server answers when it fails. Its words are the
  // server's fallback, written for no reader, so the toast says a sentence of
  // its own.
  it('tells the reader a delete that failed on the server in a sentence of its own, not the server\'s', async () => {
    deleteRefusal = { statusCode: 500, statusMessage: 'Internal Server Error' }
    panel = await mountPanel()
    await vi.waitFor(() => expect(listed(panel!)).toContain(ANALYSIS.name))

    await pressInMenu(panel, 'Delete')

    await vi.waitFor(() => {
      expect(document.body.textContent).toContain('Could not delete the analysis')
      expect(document.body.textContent).toContain('The analysis is still listed. Please try again.')
    })
    expect(document.body.textContent).not.toContain('Internal Server Error')
  })
})
