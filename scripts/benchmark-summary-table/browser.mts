/**
 * One run of the benchmark in Chromium: load a file into the summary table
 * of the playground's `/test/summary-table` page, then brush a histogram,
 * pick a category, scroll the rows sideways with the pick still set (#305)
 * and search, timing each step and counting the DuckDB queries it sends
 * (#289).
 *
 * A step is done when DuckDB has no query in flight and the page has not
 * changed for `QUIET_MS`. Waiting for the DOM alone would end a step whose
 * query is still running, since a summary draws nothing until its answer
 * comes. The probe counts DuckDB's queries off its worker's messages: the
 * page posts each with a `messageId`, and the worker answers it with that
 * number as `requestId`.
 *
 * What the probe decides, it decides in `settledAt` and `pageError`, which
 * take what it reads off the page and touch no page themselves, so a test
 * can run them. The page runs those very functions: `probeScript` sends
 * their source along with the probe's.
 */
import type { Browser, Page } from 'playwright-core'
import type { Outcome, StepKey } from './report.mts'

/** How long the page must stay unchanged, DuckDB idle, for a step to be done. */
const QUIET_MS = 500

/** What `settledAt` decides on, as the probe reads it off the page. */
export interface SettleState {
  /** What the page says went wrong, if anything (`pageError`). */
  error: string | undefined
  /** How many DuckDB requests are in flight. */
  pending: number
  /** When DuckDB was last asked or answered, or the page last changed. */
  lastActivity: number
  /** The page's clock now. */
  now: number
  /** How long the page must stay unchanged, DuckDB idle, to be settled. */
  quiet: number
}

/**
 * Whether the page has settled: what went wrong, if it says so; else the
 * time of its last activity, once DuckDB has no request in flight and the
 * page has not changed for `quiet`; else undefined, still busy.
 *
 * The page runs it from its source: it can use nothing from this module.
 */
export function settledAt({ error, pending, lastActivity, now, quiet }: SettleState): number | string | undefined {
  return error ?? (pending === 0 && now - lastActivity >= quiet ? lastActivity : undefined)
}

/** What `pageError` decides on, as the probe reads it off the page. */
export interface PageState {
  /** Why DuckDB's worker stopped, if it did. */
  workerError: string | undefined
  /** Whether the page has loaded and holds no summary-table panel, as an error page. */
  loadedWithoutPanel: boolean
  /** The text of the alert in the panel, if it shows one. */
  alert: string | null | undefined
  /** The text nodes of the panel, read as far as needed. */
  texts: Iterable<string | null>
}

/**
 * What the page says went wrong, if anything: DuckDB's worker stopped, or
 * the page loaded without the summary table (an error page), or the
 * table's load failed or was refused (an alert in the panel), or a
 * column summary failed (its "No summary: …" or "Not filtered: …").
 *
 * The page runs it from its source: it can use nothing from this module.
 */
export function pageError({ workerError, loadedWithoutPanel, alert, texts }: PageState): string | undefined {
  if (workerError !== undefined)
    return `DuckDB's worker stopped: ${workerError}`
  if (loadedWithoutPanel)
    return 'error: the page loaded without the summary table'
  const alerted = alert?.trim()
  if (alerted)
    return `error: ${alerted}`
  // A column summary says it failed in one text node of its own.
  for (const node of texts) {
    const text = node?.trim()
    if (text && /^(?:No summary|Not filtered): /.test(text))
      return `error: ${text}`
  }
  return undefined
}

/** The probe's state, on `window.__benchmark`. */
export interface Probe {
  pending: Set<number>
  /** How many requests the page has posted to DuckDB. */
  posted: number
  /** When DuckDB was last asked or answered, or the page last changed. */
  lastActivity: number
  /** When the first column summary was drawn. */
  firstSummary?: number
  /** Whether to note when the next query is posted, as `firstPost`. */
  armed: boolean
  /** When the first query was posted once armed. */
  firstPost?: number
  /** Why DuckDB's worker stopped, if it did: it answers nothing after. */
  workerError?: string
  /** What the page says went wrong, if anything (`pageError`). */
  error: () => string | undefined
  /** Whether the page has settled, given the quiet time (`settledAt`). */
  settledAt: (quiet: number) => number | string | undefined
}

/** The id `UDashboardPanel` gives the panel of `/test/summary-table`. */
const PANEL = 'dashboard-panel-summary-table-test-page'

/**
 * Installed before any script of the page runs, handed `settledAt` and
 * `pageError` by `probeScript`.
 */
function installProbe(panelId: string, decideSettled: typeof settledAt, decideError: typeof pageError) {
  function* textsOf(root: Node) {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
    while (walker.nextNode())
      yield walker.currentNode.textContent
  }
  const probe: Probe = {
    pending: new Set(),
    posted: 0,
    lastActivity: performance.now(),
    armed: false,
    error: () => {
      const panel = document.getElementById(panelId)
      return decideError({
        workerError: probe.workerError,
        // The panel is in the page's server-rendered HTML.
        loadedWithoutPanel: !panel && document.readyState === 'complete',
        // A `UAlert`'s root, which has no role.
        alert: panel?.querySelector('[data-slot="root"][data-orientation]')?.textContent,
        texts: panel ? textsOf(panel) : [],
      })
    },
    settledAt: quiet => decideSettled({
      error: probe.error(),
      pending: probe.pending.size,
      lastActivity: probe.lastActivity,
      now: performance.now(),
      quiet,
    }),
  }
  ;(window as unknown as { __benchmark: Probe }).__benchmark = probe
  const touch = () => {
    probe.lastActivity = performance.now()
  }
  const PageWorker = window.Worker
  window.Worker = class extends PageWorker {
    constructor(...args: ConstructorParameters<typeof Worker>) {
      super(...args)
      this.addEventListener('message', (event: MessageEvent) => {
        const id = (event.data as { requestId?: unknown } | null)?.requestId
        if (typeof id === 'number' && probe.pending.delete(id))
          touch()
      })
      this.addEventListener('error', (event: ErrorEvent) => {
        probe.workerError = event.message || 'no message'
      })
    }

    postMessage(message: unknown, options?: StructuredSerializeOptions | Transferable[]) {
      const id = (message as { messageId?: unknown } | null)?.messageId
      if (typeof id === 'number') {
        probe.pending.add(id)
        probe.posted++
        if (probe.armed && probe.firstPost === undefined)
          probe.firstPost = performance.now()
        touch()
      }
      super.postMessage(message, options as StructuredSerializeOptions)
    }
  }
  new MutationObserver(() => {
    touch()
    if (probe.firstSummary === undefined && document.querySelector('figure[data-summary]'))
      probe.firstSummary = probe.lastActivity
  }).observe(document, { subtree: true, childList: true, attributes: true, characterData: true })
}

/**
 * The probe as the page runs it: `installProbe`, handed `settledAt` and
 * `pageError`. A function the page runs goes as its source, so each goes as
 * its own, and none can use this module's other names.
 */
export function probeScript(panelId: string): string {
  return `(${installProbe.toString()})(${JSON.stringify(panelId)}, ${settledAt.toString()}, ${pageError.toString()})`
}

/** A step that failed: the page said so, froze, or never got there. */
export class StepFailed extends Error {}

/**
 * Time steps in turn, each into `outcomes`, with how many DuckDB queries the
 * page posted during each when `posted` can tell (it answers undefined when
 * it cannot). Once one fails, the steps after it are not run, and say which
 * failed and how.
 */
export function stepRunner(crashed: () => boolean, posted: () => Promise<number | undefined> = async () => undefined) {
  const outcomes: Partial<Record<StepKey, Outcome>> = {}
  /** The step that failed, and how. */
  let stopped: string | undefined
  /**
   * Time one step, or note how it failed. Its `prepare`, if any, runs first,
   * neither timed nor counted, though its failure is the step's.
   */
  async function step(key: StepKey, time: () => Promise<number>, prepare?: () => Promise<void>) {
    if (stopped) {
      outcomes[key] = { failed: `not run: ${stopped}` }
      return
    }
    try {
      await prepare?.()
      const before = await posted()
      const ms = Math.round(await time())
      const after = await posted()
      outcomes[key] = before === undefined || after === undefined ? { ms } : { ms, queries: after - before }
    }
    catch (error) {
      const failed = crashed() ? 'tab crashed' : error instanceof StepFailed ? error.message : `failed: ${firstLine(error)}`
      outcomes[key] = { failed }
      stopped = `${key} ${failed}`
    }
  }
  return { outcomes, step }
}

/**
 * Run `act`, an action and the redraw after it, and fail the step if the
 * page posted DuckDB no request meanwhile (`posted` counts them): the action
 * missed, and the redraw timed nothing.
 */
export async function expectQuery<T>(posted: () => Promise<number>, what: string, act: () => Promise<T>): Promise<T> {
  const before = await posted()
  const result = await act()
  if (await posted() === before)
    throw new StepFailed(`the ${what} sent no query`)
  return result
}

interface RunOptions {
  browser: Browser
  /** The page to load, its source in the query string. */
  url: string
  /** How long one step may take before it is called frozen, in ms. */
  timeoutMs: number
}

/** One run over one file: how each step ended. */
export async function runOnce({ browser, url, timeoutMs }: RunOptions): Promise<Partial<Record<StepKey, Outcome>>> {
  const context = await browser.newContext({ viewport: { width: 1600, height: 1000 } })
  const page = await context.newPage()
  await page.addInitScript({ content: probeScript(PANEL) })
  let crashed = false
  page.on('crash', () => {
    crashed = true
  })
  // A page that answers nothing, or has crashed, has its queries uncounted.
  const { outcomes, step } = stepRunner(() => crashed, () => orLate(posted(page), Math.min(timeoutMs, 5000), undefined).catch(() => undefined))

  try {
    await step('firstSummary', async () => {
      const response = await page.goto(url, { waitUntil: 'commit', timeout: timeoutMs })
      if (response && !response.ok())
        throw new StepFailed(`the page answered ${response.status()} ${response.statusText()}`.trimEnd())
      const first = await until(page, timeoutMs, 'no column summary', () => {
        const probe = (window as unknown as { __benchmark?: Probe }).__benchmark
        return probe?.firstSummary ?? probe?.error()
      })
      if (typeof first === 'string')
        throw new StepFailed(first)
      return first
    })
    await step('ready', async () => {
      const ready = await settled(page, 0, timeoutMs)
      // A probe that missed DuckDB's worker would time the DOM alone, and
      // end a step while its queries still run.
      if (!await page.evaluate(() => (window as unknown as { __benchmark: Probe }).__benchmark.posted))
        throw new StepFailed('the probe saw no DuckDB query')
      return ready
    })

    // The histogram's own chart, not the ∅ bar beside it.
    const histogram = page.locator('figure[data-summary="histogram"] svg:has(> g[data-layer="total"])').first()
    let box: { x: number, y: number, width: number, height: number } | null = null
    await step('brushReady', async () => {
      if (!await histogram.count())
        throw new StepFailed('no column of numbers')
      await histogram.scrollIntoViewIfNeeded()
      box = await histogram.boundingBox()
      if (!box)
        throw new StepFailed('the histogram is not drawn')
      const start = await now(page)
      await page.mouse.move(box.x + box.width * 0.25, box.y + box.height / 2)
      return settled(page, start, timeoutMs)
    })
    await step('brush', async () => {
      const { x, y, width, height } = box!
      return expectQuery(() => posted(page), 'brush', async () => {
        const start = await now(page)
        await page.mouse.down()
        await page.mouse.move(x + width * 0.6, y + height / 2, { steps: 5 })
        await page.mouse.up()
        await page.mouse.move(0, 0)
        return settled(page, start, timeoutMs)
      })
    })

    const segment = page.locator('figure[data-summary="categories"] [data-layer="total"] rect[data-segment="value"]').first()
    let searched: string | undefined
    await step('pick', async () => {
      if (!await segment.count())
        throw new StepFailed('no column of categories')
      searched = await segment.getAttribute('data-value') ?? undefined
      // From the keyboard: in a column of many values, the most frequent may
      // be drawn too thin to click.
      await segment.focus()
      return expectQuery(() => posted(page), 'pick', async () => {
        const start = await now(page)
        await segment.press('Enter')
        return settled(page, start, timeoutMs)
      })
    }, () => clearFilters(page, timeoutMs))

    // The pick still set: the summaries that come into view catch up
    // (#305). Scrolling the last header cell into view scrolls whichever
    // element holds the columns, the table's or the page's.
    const lastColumn = page.locator('thead th').last()
    await step('scrollAfterPick', async () => {
      if (!await lastColumn.count())
        throw new StepFailed('no column')
      const start = await now(page)
      await lastColumn.scrollIntoViewIfNeeded()
      // The summaries hear of the scroll a frame or more later: settled at
      // once, the page would be idle with their catch-up not started yet.
      await activitySince(page, start, QUIET_MS)
      return settled(page, start, timeoutMs)
    })

    await step('search', async () => {
      const box = page.getByRole('textbox', { name: 'Search the rows' })
      if (!await box.count() || await box.isDisabled())
        throw new StepFailed('no search box')
      if (!searched)
        throw new StepFailed('no value to search')
      await page.evaluate(() => {
        const probe = (window as unknown as { __benchmark: Probe }).__benchmark
        probe.firstPost = undefined
        probe.armed = true
      })
      await box.fill(searched)
      const start = await until(page, timeoutMs, 'the search sent no query', () =>
        (window as unknown as { __benchmark: Probe }).__benchmark.firstPost)
      return settled(page, start, timeoutMs)
    }, () => clearFilters(page, timeoutMs))
  }
  finally {
    await context.close().catch(() => {})
  }
  return outcomes
}

/** Clear the filters, if any is set, and wait for the redraw. */
async function clearFilters(page: Page, timeoutMs: number) {
  const button = page.getByRole('button', { name: 'Clear filters' })
  if (await button.count() && await button.isEnabled()) {
    const start = await now(page)
    await button.click()
    await settled(page, start, timeoutMs)
  }
}

/**
 * Wait until the page has changed or asked DuckDB anything since `since`
 * (page clock), for at most `ms` of wall time: a page that does not react
 * is not waited for longer.
 */
async function activitySince(page: Page, since: number, ms: number) {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    const active = await orLate(page.evaluate(since =>
      (window as unknown as { __benchmark: Probe }).__benchmark.lastActivity > since, since), deadline - Date.now(), false)
    if (active)
      return
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}

/** How many requests the page has posted to DuckDB: none before it loads. */
function posted(page: Page): Promise<number> {
  return page.evaluate(() => (window as unknown as { __benchmark?: Probe }).__benchmark?.posted ?? 0)
}

/** The page's clock, in ms from the start of its load. */
function now(page: Page): Promise<number> {
  return page.evaluate(() => performance.now())
}

/**
 * How long from `since` (page clock) the page took to settle: DuckDB idle and
 * the page unchanged for `QUIET_MS`. The time is that of its last activity.
 * Fails when the page says something went wrong, or is still busy at the
 * timeout, saying how.
 */
async function settled(page: Page, since: number, timeoutMs: number): Promise<number> {
  let answer: number | string
  try {
    answer = await until(page, timeoutMs, 'still busy', (quiet: number) =>
      (window as unknown as { __benchmark: Probe }).__benchmark.settledAt(quiet), QUIET_MS)
  }
  catch (error) {
    if (!(error instanceof StepFailed))
      throw error
    const busy = await orLate(page.evaluate(() => {
      const probe = (window as unknown as { __benchmark: Probe }).__benchmark
      return `${probe.pending.size} DuckDB requests in flight, the last activity ${((performance.now() - probe.lastActivity) / 1000).toFixed(1)} s before`
    }), 5000, 'the page answering nothing').catch(() => 'the page answering nothing')
    throw new StepFailed(`${error.message}, with ${busy}`)
  }
  if (typeof answer === 'string')
    throw new StepFailed(answer)
  return Math.max(0, answer - since)
}

/**
 * Poll `check` in the page until it answers something, for at most
 * `timeoutMs` of wall time. A page whose main thread is blocked answers no
 * poll, which the timeout catches as well.
 */
async function until<T>(page: Page, timeoutMs: number, what: string, check: (quiet: number) => T | undefined, quiet = 0): Promise<T> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const left = deadline - Date.now()
    const answer = await orLate(page.evaluate(check, quiet), left, 'late' as const)
    if (answer !== 'late' && answer !== undefined)
      return answer as T
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  throw new StepFailed(`froze: ${what} after ${Math.round(timeoutMs / 1000)} s`)
}

/**
 * What `promise` answers, or `late` once `ms` have passed, whichever comes
 * first. The timer is cleared either way, so none keeps the process alive.
 */
async function orLate<T, L>(promise: Promise<T>, ms: number, late: L): Promise<T | L> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([promise, new Promise<L>((resolve) => {
      timer = setTimeout(resolve, ms, late)
    })])
  }
  finally {
    clearTimeout(timer)
  }
}

function firstLine(error: unknown) {
  return String(error instanceof Error ? error.message : error).split('\n')[0]
}
