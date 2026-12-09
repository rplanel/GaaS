/**
 * One run of the benchmark in Chromium: load a file into the summary table
 * of the playground's `/test/summary-table` page, then brush a histogram,
 * pick a category and search, timing each step (#289).
 *
 * A step is done when DuckDB has no query in flight and the page has not
 * changed for `QUIET_MS`. Waiting for the DOM alone would end a step whose
 * query is still running, since a summary draws nothing until its answer
 * comes. The probe counts DuckDB's queries off its worker's messages: the
 * page posts each with a `messageId`, and the worker answers it with that
 * number as `requestId`.
 */
import type { Browser, Page } from 'playwright-core'
import type { Outcome, StepKey } from './report.mts'

/** How long the page must stay unchanged, DuckDB idle, for a step to be done. */
const QUIET_MS = 500

/** The probe's state, on `window.__benchmark`. */
interface Probe {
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
  /**
   * What the page says went wrong, if anything: the table's load failed or
   * was refused (an alert in the panel), or a column summary failed (its
   * "No summary: …" or "Not filtered: …"), or DuckDB's worker stopped.
   */
  error: () => string | undefined
}

/** The id `UDashboardPanel` gives the panel of `/test/summary-table`. */
const PANEL = 'dashboard-panel-summary-table-test-page'

/** Installed before any script of the page runs. */
function installProbe(panelId: string) {
  const probe: Probe = {
    pending: new Set(),
    posted: 0,
    lastActivity: performance.now(),
    armed: false,
    error: () => {
      if (probe.workerError !== undefined)
        return `DuckDB's worker stopped: ${probe.workerError}`
      const panel = document.getElementById(panelId)
      // A `UAlert`'s root, which has no role.
      const alert = panel?.querySelector('[data-slot="root"][data-orientation]')?.textContent?.trim()
      if (alert)
        return `error: ${alert}`
      if (!panel)
        return undefined
      // A column summary says it failed in one text node of its own.
      const texts = document.createTreeWalker(panel, NodeFilter.SHOW_TEXT)
      while (texts.nextNode()) {
        const text = texts.currentNode.textContent?.trim()
        if (text && /^(?:No summary|Not filtered): /.test(text))
          return `error: ${text}`
      }
      return undefined
    },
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

/** A step that failed: the page said so, froze, or never got there. */
class StepFailed extends Error {}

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
  await page.addInitScript(installProbe, PANEL)
  let crashed = false
  page.on('crash', () => {
    crashed = true
  })
  const outcomes: Partial<Record<StepKey, Outcome>> = {}
  /** The step that failed, and how: the steps after it are not run. */
  let stopped: string | undefined
  /** Time one step, or note how it failed. */
  async function step(key: StepKey, time: () => Promise<number>) {
    if (stopped) {
      outcomes[key] = { failed: `not run: ${stopped}` }
      return
    }
    try {
      outcomes[key] = { ms: Math.round(await time()) }
    }
    catch (error) {
      const failed = crashed ? 'tab crashed' : error instanceof StepFailed ? error.message : `failed: ${firstLine(error)}`
      outcomes[key] = { failed }
      stopped = `${key} ${failed}`
    }
  }

  try {
    await step('firstSummary', async () => {
      await page.goto(url, { waitUntil: 'commit', timeout: timeoutMs })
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
      const before = await posted(page)
      const start = await now(page)
      await page.mouse.down()
      await page.mouse.move(x + width * 0.6, y + height / 2, { steps: 5 })
      await page.mouse.up()
      await page.mouse.move(0, 0)
      const redraw = await settled(page, start, timeoutMs)
      if (await posted(page) === before)
        throw new StepFailed('the brush sent no query')
      return redraw
    })

    const segment = page.locator('figure[data-summary="categories"] [data-layer="total"] rect[data-segment="value"]').first()
    let searched: string | undefined
    await step('pick', async () => {
      await clearFilters(page, timeoutMs)
      if (!await segment.count())
        throw new StepFailed('no column of categories')
      searched = await segment.getAttribute('data-value') ?? undefined
      // From the keyboard: in a column of many values, the most frequent may
      // be drawn too thin to click.
      await segment.focus()
      const before = await posted(page)
      const start = await now(page)
      await segment.press('Enter')
      const redraw = await settled(page, start, timeoutMs)
      if (await posted(page) === before)
        throw new StepFailed('the pick sent no query')
      return redraw
    })

    await step('search', async () => {
      await clearFilters(page, timeoutMs)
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
    })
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

/** How many requests the page has posted to DuckDB. */
function posted(page: Page): Promise<number> {
  return page.evaluate(() => (window as unknown as { __benchmark: Probe }).__benchmark.posted)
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
    answer = await until(page, timeoutMs, 'still busy', (quiet: number) => {
      const probe = (window as unknown as { __benchmark: Probe }).__benchmark
      return probe.error() ?? (probe.pending.size === 0 && performance.now() - probe.lastActivity >= quiet ? probe.lastActivity : undefined)
    }, QUIET_MS)
  }
  catch (error) {
    if (!(error instanceof StepFailed))
      throw error
    const busy = await Promise.race([
      page.evaluate(() => {
        const probe = (window as unknown as { __benchmark: Probe }).__benchmark
        return `${probe.pending.size} DuckDB requests in flight, the last activity ${((performance.now() - probe.lastActivity) / 1000).toFixed(1)} s before`
      }),
      new Promise<string>(resolve => setTimeout(resolve, 5000, 'the page answering nothing')),
    ]).catch(() => 'the page answering nothing')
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
    const answer = await Promise.race([
      page.evaluate(check, quiet),
      new Promise<'late'>(resolve => setTimeout(resolve, left, 'late')),
    ])
    if (answer !== 'late' && answer !== undefined)
      return answer as T
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  throw new StepFailed(`froze: ${what} after ${Math.round(timeoutMs / 1000)} s`)
}

function firstLine(error: unknown) {
  return String(error instanceof Error ? error.message : error).split('\n')[0]
}
