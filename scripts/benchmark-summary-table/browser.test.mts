import type { Probe } from './browser.mts'
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import vm from 'node:vm'
import { expectQuery, pageError, probeScript, runOnce, settledAt, StepFailed, stepRunner } from './browser.mts'

describe('settledAt', () => {
  const idle = { error: undefined, pending: 0, lastActivity: 1000, now: 1500, quiet: 500 }

  it('answers the time of the last activity once DuckDB is idle and the page unchanged for the quiet time', () => {
    assert.equal(settledAt(idle), 1000)
  })

  it('waits while a DuckDB request is in flight, however long the page has not changed', () => {
    assert.equal(settledAt({ ...idle, pending: 1, now: 60_000 }), undefined)
  })

  it('waits until the page has not changed for the quiet time', () => {
    assert.equal(settledAt({ ...idle, now: 1499 }), undefined)
  })

  it('answers what went wrong, busy or not', () => {
    assert.equal(settledAt({ ...idle, error: 'error: No magic bytes', pending: 2, now: 1000 }), 'error: No magic bytes')
  })
})

describe('pageError', () => {
  const calm = { workerError: undefined, loadedWithoutPanel: false, alert: undefined, texts: ['Genomes', '1,204 rows'] }

  it('says nothing went wrong when the page says nothing did', () => {
    assert.equal(pageError(calm), undefined)
  })

  it('says DuckDB\'s worker stopped before anything the page shows', () => {
    assert.equal(
      pageError({ workerError: 'Out of memory', loadedWithoutPanel: true, alert: 'Could not read the file', texts: ['No summary: Out of memory'] }),
      'DuckDB\'s worker stopped: Out of memory',
    )
  })

  it('says the page loaded without the summary table, as an error page does', () => {
    assert.equal(pageError({ ...calm, loadedWithoutPanel: true, texts: [] }), 'error: the page loaded without the summary table')
  })

  it('gives the panel\'s alert, trimmed, and skips a blank one', () => {
    assert.equal(pageError({ ...calm, alert: '  Could not read the file\n' }), 'error: Could not read the file')
    assert.equal(pageError({ ...calm, alert: '  ' }), undefined)
  })

  it('gives a column summary\'s failure, of either kind, trimmed', () => {
    assert.equal(pageError({ ...calm, texts: ['Genomes', ' No summary: Binder Error '] }), 'error: No summary: Binder Error')
    assert.equal(pageError({ ...calm, texts: ['Genomes', 'Not filtered: Binder Error'] }), 'error: Not filtered: Binder Error')
  })

  it('takes a text for a failure only when it starts with one', () => {
    assert.equal(pageError({ ...calm, texts: ['See No summary: below', 'No summary', 'Not filtered:x', null] }), undefined)
  })
})

describe('stepRunner', () => {
  it('times each step, to the ms', async () => {
    const { outcomes, step } = stepRunner(() => false)
    await step('firstSummary', async () => 912.4)
    await step('ready', async () => 1830.5)
    assert.deepEqual(outcomes, { firstSummary: { ms: 912 }, ready: { ms: 1831 } })
  })

  it('counts the DuckDB queries the page posted during each timed step', async () => {
    let posted = 4
    const { outcomes, step } = stepRunner(() => false, async () => posted)
    await step('pick', async () => {
      posted += 3
      return 450
    })
    await step('search', async () => 700)
    assert.deepEqual(outcomes, { pick: { ms: 450, queries: 3 }, search: { ms: 700, queries: 0 } })
  })

  it('counts and times from after the step\'s preparation, which fails the step when it fails', async () => {
    let posted = 0
    const { outcomes, step } = stepRunner(() => false, async () => posted)
    await step('pick', async () => {
      posted += 2
      return 450
    }, async () => {
      posted += 5
    })
    await step('search', async () => 700, async () => {
      throw new StepFailed('froze: still busy after 180 s')
    })
    assert.deepEqual(outcomes, { pick: { ms: 450, queries: 2 }, search: { failed: 'froze: still busy after 180 s' } })
  })

  it('times a step whose queries cannot be counted, leaving its count out', async () => {
    let readable = true
    const { outcomes, step } = stepRunner(() => false, async () => readable ? 4 : undefined)
    await step('pick', async () => {
      readable = false
      return 450
    })
    assert.deepEqual(outcomes, { pick: { ms: 450 } })
  })

  it('runs no step after one fails, and says which failed and how', async () => {
    const { outcomes, step } = stepRunner(() => false)
    const ran: string[] = []
    await step('firstSummary', async () => {
      ran.push('firstSummary')
      return 900
    })
    await step('ready', async () => {
      ran.push('ready')
      throw new StepFailed('the probe saw no DuckDB query')
    })
    await step('brushReady', async () => {
      ran.push('brushReady')
      return 10
    })
    await step('brush', async () => {
      ran.push('brush')
      return 10
    })
    assert.deepEqual(ran, ['firstSummary', 'ready'])
    assert.deepEqual(outcomes, {
      firstSummary: { ms: 900 },
      ready: { failed: 'the probe saw no DuckDB query' },
      brushReady: { failed: 'not run: ready the probe saw no DuckDB query' },
      brush: { failed: 'not run: ready the probe saw no DuckDB query' },
    })
  })

  it('gives the first line of an error the step did not expect', async () => {
    const { outcomes, step } = stepRunner(() => false)
    await step('pick', async () => {
      throw new Error('locator.focus: Timeout 30000ms exceeded.\nCall log:\n  - waiting for locator')
    })
    await step('search', async () => 10)
    assert.deepEqual(outcomes, {
      pick: { failed: 'failed: locator.focus: Timeout 30000ms exceeded.' },
      search: { failed: 'not run: pick failed: locator.focus: Timeout 30000ms exceeded.' },
    })
  })

  it('says the tab crashed when it did during the step, whatever the error', async () => {
    let crashed = false
    const { outcomes, step } = stepRunner(() => crashed)
    await step('firstSummary', async () => {
      crashed = true
      throw new StepFailed('froze: no column summary after 180 s')
    })
    await step('ready', async () => 10)
    assert.deepEqual(outcomes, {
      firstSummary: { failed: 'tab crashed' },
      ready: { failed: 'not run: firstSummary tab crashed' },
    })
  })
})

describe('expectQuery', () => {
  it('answers what the action answers when the page posted DuckDB a request meanwhile', async () => {
    let posted = 3
    assert.equal(await expectQuery(async () => posted, 'brush', async () => {
      posted += 2
      return 640
    }), 640)
  })

  it('fails the step when the page posted DuckDB no request meanwhile', async () => {
    await assert.rejects(
      expectQuery(async () => 3, 'brush', async () => 640),
      error => error instanceof StepFailed && error.message === 'the brush sent no query',
    )
  })
})

describe('probeScript', () => {
  /** A Worker that posts nowhere, and lets a test answer for it. */
  class FakeWorker {
    listeners = new Map<string, ((event: unknown) => void)[]>()
    addEventListener(type: string, listener: (event: unknown) => void) {
      this.listeners.set(type, [...this.listeners.get(type) ?? [], listener])
    }

    postMessage(_message: unknown) {}
    emit(type: string, event: unknown) {
      for (const listener of this.listeners.get(type) ?? [])
        listener(event)
    }
  }

  /**
   * Run the probe's script as the page does, in a context with none of this
   * module's names: a page with a clock the test sets, the Worker above and,
   * if given, the panel, its alert and its text nodes.
   */
  function loadProbe(panel?: { alert?: string, texts: string[] }, readyState = 'loading') {
    const clock = { now: 0 }
    /** What the page draws: whether a column summary is on it yet. */
    const drawn = { summary: false }
    const observers: { callback: () => void, options: MutationObserverInit }[] = []
    const element = panel && {
      querySelector: (selector: string) =>
        selector === '[data-slot="root"][data-orientation]' && panel.alert !== undefined ? { textContent: panel.alert } : null,
      texts: panel.texts,
    }
    const page = vm.createContext({
      Worker: FakeWorker,
      performance: { now: () => clock.now },
      MutationObserver: class {
        callback: () => void
        constructor(callback: () => void) {
          this.callback = callback
        }

        observe(_target: unknown, options: MutationObserverInit) {
          observers.push({ callback: this.callback, options })
        }
      },
      NodeFilter: { SHOW_TEXT: 4 },
      document: {
        readyState,
        getElementById: (id: string) => id === 'panel' ? element ?? null : null,
        querySelector: (selector: string) => selector === 'figure[data-summary]' && drawn.summary ? {} : null,
        createTreeWalker: (root: { texts: string[] }) => {
          let index = -1
          return {
            nextNode: () => ++index < root.texts.length,
            get currentNode() {
              return { textContent: root.texts[index] }
            },
          }
        },
      },
    })
    page.window = page
    vm.runInContext(probeScript('panel'), page)
    return {
      clock,
      drawn,
      /**
       * The page changes, by default a node added deep inside it: each
       * observer whose options cover that change hears of it.
       */
      change: (type: 'childList' | 'attributes' | 'characterData' = 'childList', deep = true) => {
        for (const { callback, options } of observers) {
          if (options[type] && (!deep || options.subtree))
            callback()
        }
      },
      probe: page.__benchmark as Probe,
      worker: () => new page.Worker('duckdb.worker.js') as FakeWorker,
    }
  }

  it('waits for each request the page posts DuckDB to be answered, then for the quiet time', () => {
    const { clock, probe, worker } = loadProbe()
    const duckdb = worker()
    clock.now = 100
    duckdb.postMessage({ messageId: 1, type: 'RUN_QUERY' })
    clock.now = 5000
    assert.equal(probe.settledAt(500), undefined)
    duckdb.emit('message', { data: { requestId: 1 } })
    assert.equal(probe.settledAt(500), undefined)
    clock.now = 5500
    assert.equal(probe.settledAt(500), 5000)
  })

  it('waits for the page to stay unchanged for the quiet time after it last changed', () => {
    const { clock, probe, change } = loadProbe()
    clock.now = 1000
    change()
    clock.now = 1400
    assert.equal(probe.settledAt(500), undefined)
    clock.now = 1500
    assert.equal(probe.settledAt(500), 1000)
  })

  it('hears a change of an attribute or a text deep in the page, as a redraw that only patches bars makes', () => {
    for (const type of ['attributes', 'characterData'] as const) {
      const { clock, probe, change } = loadProbe()
      clock.now = 2000
      change(type)
      clock.now = 2400
      assert.equal(probe.settledAt(500), undefined, type)
      clock.now = 2500
      assert.equal(probe.settledAt(500), 2000, type)
    }
  })

  it('stamps the first column summary at the change that draws it, and keeps that stamp', () => {
    const { clock, probe, drawn, change } = loadProbe()
    clock.now = 300
    change()
    assert.equal(probe.firstSummary, undefined)
    clock.now = 900
    drawn.summary = true
    change()
    assert.equal(probe.firstSummary, 900)
    clock.now = 1200
    change()
    assert.equal(probe.firstSummary, 900)
  })

  it('says DuckDB\'s worker stopped, once it has', () => {
    const { probe, worker } = loadProbe()
    worker().emit('error', { message: 'Out of memory' })
    assert.equal(probe.settledAt(500), 'DuckDB\'s worker stopped: Out of memory')
  })

  it('reads what went wrong off the panel: its alert, or a column summary\'s failure', () => {
    assert.equal(loadProbe().probe.error(), undefined)
    assert.equal(loadProbe({ alert: ' Could not read the file ', texts: [] }).probe.error(), 'error: Could not read the file')
    assert.equal(loadProbe({ texts: ['Genomes', 'Not filtered: Binder Error'] }).probe.error(), 'error: Not filtered: Binder Error')
  })

  it('waits for the panel while the page loads, and says it is missing once the page has loaded', () => {
    assert.equal(loadProbe(undefined, 'interactive').probe.error(), undefined)
    assert.equal(loadProbe(undefined, 'complete').probe.error(), 'error: the page loaded without the summary table')
    assert.equal(loadProbe({ texts: ['Genomes'] }, 'complete').probe.error(), undefined)
  })
})

describe('runOnce', () => {
  type Browser = Parameters<typeof runOnce>[0]['browser']
  const url = 'http://localhost:3000/test/summary-table?file=genomes.tsv'
  const timeoutMs = 200
  /** How long, in page time, the page stays still after it changes: far over the quiet time a step waits for. */
  const STILL = 10_000

  interface Scenario {
    /** The status the page answers its load with; outside 2xx, it is an error page. */
    status?: number
    statusText?: string
    /** How many requests the probe sees the page post DuckDB as it loads. */
    loadQueries?: number
    /** How many requests a brush posts DuckDB; with none, the brush misses and nothing changes. */
    brushQueries?: number
    /** How many requests a pick posts DuckDB; with none, the pick misses and nothing changes. */
    pickQueries?: number
    /** How many requests scrolling the rows to their last column posts DuckDB: the summaries coming into view catch up. */
    scrollQueries?: number
    /** How long after the scroll, in ms of wall time, the summaries hear of it, as an `IntersectionObserver` is told a frame or more later. */
    scrollHeardAfter?: number
    /** Whether the scroll brings no summary into view: the page neither queries nor changes. */
    scrollIgnored?: boolean
    /** How many requests the search leaves in flight for good, if any: it freezes. */
    stuckSearch?: number
    /** Whether the page's main thread is blocked: it answers no `evaluate`. */
    blocked?: boolean
    /** Whether the tab crashes when the pick is made. */
    crashOnPick?: boolean
  }

  /**
   * A browser that opens one page of the summary table, its probe scripted
   * rather than installed. The page's clock moves only as the page works,
   * and the page stays still for `STILL` after each change, so each wait for
   * it to settle ends on its first poll. `evaluate` runs what it is handed
   * from its source, in the page's own context, as Playwright does: a
   * function the page runs can use none of this module's names.
   */
  function fakeBrowser({ status = 200, statusText = 'OK', loadQueries = 6, brushQueries = 2, pickQueries = 2, scrollQueries = 3, scrollHeardAfter = 0, scrollIgnored = false, stuckSearch = 0, blocked = false, crashOnPick = false }: Scenario = {}) {
    const ok = status >= 200 && status < 300
    const clock = { now: 0 }
    const inPage = vm.createContext({ performance: { now: () => clock.now } })
    inPage.window = inPage
    /** The request Clear filters posts, in flight until the redraw. */
    const CLEARING = -1
    let clearing = false
    let onCrash: (() => void) | undefined
    const probe: Probe = {
      pending: new Set(),
      posted: 0,
      lastActivity: 0,
      armed: false,
      error: () => ok ? undefined : 'error: the page loaded without the summary table',
      settledAt: (quiet) => {
        // Clearing the filters redraws the page only for whoever waits for it.
        if (clearing) {
          clearing = false
          probe.pending.delete(CLEARING)
          clock.now += 200
          probe.lastActivity = clock.now
          clock.now += STILL
        }
        return settledAt({ error: probe.error(), pending: probe.pending.size, lastActivity: probe.lastActivity, now: clock.now, quiet })
      },
    }
    /** The page posts DuckDB `queries` requests now, and is redrawn `ms` later. */
    function work(queries: number, ms: number) {
      if (queries > 0) {
        probe.posted += queries
        if (probe.armed && probe.firstPost === undefined)
          probe.firstPost = clock.now
      }
      clock.now += ms
      probe.lastActivity = clock.now
      clock.now += STILL
    }

    const histogram = { x: 100, y: 200, width: 400, height: 80 }
    const inHistogram = ({ x, y }: { x: number, y: number }) =>
      x >= histogram.x && x <= histogram.x + histogram.width && y >= histogram.y && y <= histogram.y + histogram.height
    const pointer = { x: 0, y: 0 }
    let pressedAt: { x: number, y: number } | undefined
    let hovered = false
    let filtered = false
    let probed = false
    /** What the page was showing when the pick and the search were made. */
    interface State { filtered: boolean, clearing: boolean }
    const seen = { searched: undefined as string | undefined, closed: false, atPick: undefined as State | undefined, atScroll: undefined as State | undefined, atSearch: undefined as State | undefined }

    function element(selector: string) {
      if (selector.includes('figure[data-summary="histogram"]')) {
        return {
          count: async () => 1,
          scrollIntoViewIfNeeded: async () => {},
          boundingBox: async () => ({ ...histogram }),
        }
      }
      if (selector.includes('figure[data-summary="categories"]')) {
        return {
          count: async () => 1,
          getAttribute: async (name: string) => name === 'data-value' ? 'CAS_Class1' : null,
          focus: async () => {},
          press: async (key: string) => {
            seen.atPick = { filtered, clearing }
            if (crashOnPick) {
              onCrash?.()
              throw new Error('Target crashed')
            }
            if (key === 'Enter' && pickQueries > 0) {
              filtered = true
              work(pickQueries, 450)
            }
          },
        }
      }
      if (selector === 'thead th') {
        return {
          count: async () => 4,
          // The last header cell: scrolled into view, the summaries it passes catch up.
          scrollIntoViewIfNeeded: async () => {
            seen.atScroll = { filtered, clearing }
            if (scrollIgnored)
              return
            if (scrollHeardAfter)
              setTimeout(() => work(scrollQueries, 500), scrollHeardAfter)
            else
              work(scrollQueries, 500)
          },
        }
      }
      throw new Error(`the page has no ${selector}`)
    }

    const page = {
      addInitScript: async ({ content }: { content: string }) => {
        probed = content.length > 0
      },
      on: (event: string, handler: () => void) => {
        if (event === 'crash')
          onCrash = handler
      },
      goto: async () => {
        // An init script runs before any of the page's own, error page or not.
        if (probed)
          inPage.__benchmark = probe
        if (ok) {
          probe.firstSummary = 900
          work(loadQueries, 1800)
        }
        return { ok: () => ok, status: () => status, statusText: () => statusText }
      },
      evaluate: async (check: (arg: unknown) => unknown, arg?: unknown) => blocked
        ? new Promise<never>(() => {})
        : (vm.runInContext(`(${check.toString()})`, inPage) as (arg: unknown) => unknown)(arg),
      locator: (selector: string) => ({ first: () => element(selector), last: () => element(selector) }),
      getByRole: (role: string, { name }: { name: string }) => {
        if (role === 'button' && name === 'Clear filters') {
          return {
            count: async () => 1,
            isEnabled: async () => filtered,
            click: async () => {
              if (filtered) {
                filtered = false
                clearing = true
                probe.posted++
                probe.pending.add(CLEARING)
              }
            },
          }
        }
        if (role === 'textbox' && name === 'Search the rows') {
          return {
            count: async () => 1,
            isDisabled: async () => false,
            fill: async (text: string) => {
              seen.searched = text
              seen.atSearch = { filtered, clearing }
              // The search box's pause for typing.
              clock.now += 250
              if (stuckSearch > 0) {
                probe.posted += stuckSearch
                if (probe.armed && probe.firstPost === undefined)
                  probe.firstPost = clock.now
                for (let id = 1; id <= stuckSearch; id++)
                  probe.pending.add(id)
                probe.lastActivity = clock.now
                return
              }
              work(1, 700)
            },
          }
        }
        throw new Error(`the page has no ${role} named ${name}`)
      },
      mouse: {
        move: async (x: number, y: number) => {
          Object.assign(pointer, { x, y })
          // Mosaic pre-aggregates for a brush once the pointer first enters the histogram.
          if (!pressedAt && !hovered && inHistogram(pointer)) {
            hovered = true
            work(1, 300)
          }
        },
        down: async () => {
          pressedAt = { ...pointer }
        },
        up: async () => {
          const from = pressedAt
          pressedAt = undefined
          if (from && inHistogram(from) && pointer.x !== from.x && brushQueries > 0) {
            filtered = true
            work(brushQueries, 640)
          }
        },
      },
    }
    const browser = {
      newContext: async () => ({
        newPage: async () => page,
        close: async () => {
          seen.closed = true
        },
      }),
    }
    return { browser: browser as unknown as Browser, seen }
  }

  it('times each step, each from its own start, and searches the value it picked', async () => {
    const { browser, seen } = fakeBrowser()
    assert.deepEqual(await runOnce({ browser, url, timeoutMs }), {
      firstSummary: { ms: 900, queries: 6 },
      ready: { ms: 1800, queries: 0 },
      brushReady: { ms: 300, queries: 1 },
      brush: { ms: 640, queries: 2 },
      // Not the query clearing the brush sends before it.
      pick: { ms: 450, queries: 2 },
      scrollAfterPick: { ms: 500, queries: 3 },
      search: { ms: 700, queries: 1 },
    })
    assert.equal(seen.searched, 'CAS_Class1')
    // The scroll with the pick still set.
    assert.deepEqual(seen.atScroll, { filtered: true, clearing: false })
    // Each from a page with no filter set, its redraw done.
    assert.deepEqual(seen.atPick, { filtered: false, clearing: false })
    assert.deepEqual(seen.atSearch, { filtered: false, clearing: false })
    assert.ok(seen.closed)
  })

  it('times the catch-up after the scroll though the summaries hear of it later', async () => {
    const { browser } = fakeBrowser({ scrollHeardAfter: 150 })
    const outcomes = await runOnce({ browser, url, timeoutMs: 2000 })
    assert.deepEqual(outcomes.scrollAfterPick, { ms: 500, queries: 3 })
  })

  it('times a scroll that redraws with no query', async () => {
    const { browser } = fakeBrowser({ scrollQueries: 0 })
    const outcomes = await runOnce({ browser, url, timeoutMs })
    assert.deepEqual(outcomes.scrollAfterPick, { ms: 500, queries: 0 })
  })

  // R3 on !312: a wait for activity that never comes would hang here; the
  // test fails at its own limit instead.
  it('times a scroll nothing reacts to as no time and no query, once the quiet time has passed', { timeout: 5000 }, async () => {
    const { browser } = fakeBrowser({ scrollIgnored: true })
    const outcomes = await runOnce({ browser, url, timeoutMs })
    assert.deepEqual(outcomes.scrollAfterPick, { ms: 0, queries: 0 })
    assert.deepEqual(outcomes.search, { ms: 700, queries: 1 })
  })

  // A broken timeout would hang here: the test fails at its own limit instead.
  it('reports a step still busy at the timeout as frozen, saying what is in flight', { timeout: 5000 }, async () => {
    const { browser } = fakeBrowser({ stuckSearch: 3 })
    const outcomes = await runOnce({ browser, url, timeoutMs })
    assert.deepEqual(outcomes.search, { failed: 'froze: still busy after 0 s, with 3 DuckDB requests in flight, the last activity 0.0 s before' })
    assert.deepEqual(outcomes.pick, { ms: 450, queries: 2 })
  })

  // A broken timeout would hang here: the test fails at its own limit instead.
  it('fails at the timeout when the page answers nothing, rather than wait for it for good', { timeout: 5000 }, async () => {
    const { browser, seen } = fakeBrowser({ blocked: true })
    const outcomes = await runOnce({ browser, url, timeoutMs })
    assert.deepEqual(outcomes.firstSummary, { failed: 'froze: no column summary after 0 s' })
    assert.deepEqual(outcomes.search, { failed: 'not run: firstSummary froze: no column summary after 0 s' })
    assert.ok(seen.closed)
  })

  it('says the tab crashed when it did, and runs no step after', async () => {
    const { browser } = fakeBrowser({ crashOnPick: true })
    const outcomes = await runOnce({ browser, url, timeoutMs })
    assert.deepEqual(outcomes.pick, { failed: 'tab crashed' })
    assert.deepEqual(outcomes.search, { failed: 'not run: pick tab crashed' })
  })

  it('fails the first step when the page answers an error status, and runs no other', async () => {
    const { browser, seen } = fakeBrowser({ status: 500, statusText: 'Internal Server Error' })
    const stopped = { failed: 'not run: firstSummary the page answered 500 Internal Server Error' }
    assert.deepEqual(await runOnce({ browser, url, timeoutMs }), {
      firstSummary: { failed: 'the page answered 500 Internal Server Error' },
      ready: stopped,
      brushReady: stopped,
      brush: stopped,
      pick: stopped,
      scrollAfterPick: stopped,
      search: stopped,
    })
    assert.ok(seen.closed)
  })

  it('fails the table ready when the probe saw no DuckDB query, which would time the DOM alone', async () => {
    const { browser } = fakeBrowser({ loadQueries: 0 })
    const stopped = { failed: 'not run: ready the probe saw no DuckDB query' }
    assert.deepEqual(await runOnce({ browser, url, timeoutMs }), {
      firstSummary: { ms: 900, queries: 0 },
      ready: { failed: 'the probe saw no DuckDB query' },
      brushReady: stopped,
      brush: stopped,
      pick: stopped,
      scrollAfterPick: stopped,
      search: stopped,
    })
  })

  it('fails the brush when it sent DuckDB no query, rather than time a redraw that never came', async () => {
    const { browser } = fakeBrowser({ brushQueries: 0 })
    const stopped = { failed: 'not run: brush the brush sent no query' }
    assert.deepEqual(await runOnce({ browser, url, timeoutMs }), {
      firstSummary: { ms: 900, queries: 6 },
      ready: { ms: 1800, queries: 0 },
      brushReady: { ms: 300, queries: 1 },
      brush: { failed: 'the brush sent no query' },
      pick: stopped,
      scrollAfterPick: stopped,
      search: stopped,
    })
  })

  it('fails the pick when it sent DuckDB no query, rather than time a redraw that never came', async () => {
    const { browser } = fakeBrowser({ pickQueries: 0 })
    assert.deepEqual(await runOnce({ browser, url, timeoutMs }), {
      firstSummary: { ms: 900, queries: 6 },
      ready: { ms: 1800, queries: 0 },
      brushReady: { ms: 300, queries: 1 },
      brush: { ms: 640, queries: 2 },
      pick: { failed: 'the pick sent no query' },
      scrollAfterPick: { failed: 'not run: pick the pick sent no query' },
      search: { failed: 'not run: pick the pick sent no query' },
    })
  })
})
