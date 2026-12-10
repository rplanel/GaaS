import type { Probe } from './browser.mts'
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import vm from 'node:vm'
import { expectQuery, pageError, probeScript, settledAt, StepFailed, stepRunner } from './browser.mts'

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
    const element = panel && {
      querySelector: (selector: string) =>
        selector === '[data-slot="root"][data-orientation]' && panel.alert !== undefined ? { textContent: panel.alert } : null,
      texts: panel.texts,
    }
    const page = vm.createContext({
      Worker: FakeWorker,
      performance: { now: () => clock.now },
      MutationObserver: class { observe() {} },
      NodeFilter: { SHOW_TEXT: 4 },
      document: {
        readyState,
        getElementById: (id: string) => id === 'panel' ? element ?? null : null,
        querySelector: () => null,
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
