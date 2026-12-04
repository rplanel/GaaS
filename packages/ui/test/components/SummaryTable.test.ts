import type { VueWrapper } from '@vue/test-utils'
import type { SummaryTableFormat } from '../../app/types/summaryTable'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { mockNuxtImport, mountSuspended } from '@nuxt/test-utils/runtime'
import { log } from 'evlog/client'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { defineComponent, h, nextTick, ref } from 'vue'
import SummaryTable from '../../app/components/summary-table/SummaryTable.vue'
import { usePageEngine } from '../../app/composables/usePageEngine'
import { createNodeDuckDB } from '../nodeDuckDB'

/**
 * The summary table mounted the way a results view mounts it, over real
 * files in a real DuckDB (DuckDB-WASM's Node build, `test/nodeDuckDB.ts`).
 * Storage is the only thing faked: a signed URL points at a fixture.
 */

const STORAGE = 'http://storage.test/object/sign/analysis_files'

// Joined, not resolved with `new URL()`: under happy-dom that gives an
// http: URL.
const fixtures = join(dirname(fileURLToPath(import.meta.url)), '../fixtures/summaryTable')

function fixture(name: string) {
  return join(fixtures, name)
}

/** The URL the fake Storage signs for a path. */
function signedUrl(path: string) {
  return `${STORAGE}/${path}?token=t`
}

const signed: string[] = []
/** While set, signing waits for it: a test holds a source mid-load with it. */
let signingHeld: Promise<void> | undefined
/** While set, Storage refuses to sign, with this message. */
let signingRefusal: string | undefined

mockNuxtImport('useSupabaseClient', () => () => ({
  storage: {
    from: (bucket: string) => ({
      createSignedUrl: async (path: string) => {
        signed.push(`${bucket}/${path}`)
        await signingHeld
        if (signingRefusal)
          return { data: null, error: new Error(signingRefusal) }
        return { data: { signedUrl: signedUrl(path) }, error: null }
      },
    }),
  },
}))

/** Downloads of the fixtures: a CSV or TSV source is fetched whole. */
const downloads: string[] = []
/** While set, a download waits for it once started. */
let downloadHeld: Promise<void> | undefined
const realFetch = globalThis.fetch
vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
  if (!url.startsWith(STORAGE))
    return realFetch(input, init)
  downloads.push(url)
  await downloadHeld
  const name = new URL(url).pathname.split('/').pop()!
  if (!existsSync(fixture(name)))
    return new Response(null, { status: 404, statusText: 'Not Found' })
  return new Response(readFileSync(fixture(name)))
})

/**
 * happy-dom lays nothing out, and a virtualised table draws no row in a
 * viewport 0 px high. Give the table's scroll root and its rows the heights a
 * browser would: ten rows of 65 px (`UTable`'s estimate) are visible.
 */
const ROW_HEIGHT = 65
vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
  if (this.dataset.slot === 'root')
    return 10 * ROW_HEIGHT
  if (this.dataset.slot === 'tr')
    return ROW_HEIGHT
  return 0
})

beforeAll(async () => {
  // Parquet is registered by URL and read in place: the Node worker answers
  // the signed URL from the local file.
  const duckdb = await createNodeDuckDB({
    [signedUrl('systems.parquet')]: fixture('systems.parquet'),
    // A Galaxy dataset's path carries no format: the source declares it.
    [signedUrl('dataset_42.dat')]: fixture('systems.parquet'),
  })
  usePageEngine({ duckdb })
}, 30_000)

let wrapper: VueWrapper | undefined

afterEach(() => {
  wrapper?.unmount()
  wrapper = undefined
  signed.length = 0
  downloads.length = 0
  signingRefusal = undefined
})

async function mountTable(path: string, format?: SummaryTableFormat) {
  wrapper = await mountSuspended(SummaryTable, {
    props: { source: { bucket: 'analysis_files', path, format } },
  })
  return wrapper
}

/** The summary tables and views now in the page's DuckDB. */
async function loadedTables() {
  const result = await usePageEngine().coordinator.query(
    `SELECT table_name AS name, table_type AS type FROM information_schema.tables WHERE table_name LIKE 'summary_table_%'`,
  )
  return result.toArray().map(row => ({ name: String(row.name), type: String(row.type) }))
}

/** The text of every cell of the rendered body rows. */
function bodyRows(w: VueWrapper) {
  return w.findAll('tbody tr')
    .map(tr => tr.findAll('td').map(td => td.text()))
    .filter(cells => cells.length > 1)
}

async function untilLoaded(w: VueWrapper, rowCount = '250 rows') {
  await vi.waitFor(() => {
    expect(w.text()).toContain(rowCount)
    expect(bodyRows(w).length).toBeGreaterThan(0)
  }, { timeout: 15_000 })
}

// Each test boots a table in a real DuckDB, which takes a few seconds.
describe('summaryTable', { timeout: 30_000 }, () => {
  it('shows a CSV file\'s row count and first rows', async () => {
    const w = await mountTable('systems.csv')
    await untilLoaded(w)

    expect(w.findAll('thead th').map(th => th.text())).toEqual(['id', 'system', 'score', 'complete'])
    expect(bodyRows(w).slice(0, 3)).toEqual([
      ['1', 'Gabija', '7.3', 'false'],
      ['2', 'Zorya', '14.6', 'false'],
      ['3', 'Lamassu', '21.9', 'true'],
    ])
    expect(signed).toEqual(['analysis_files/systems.csv'])
    expect(downloads).toEqual([signedUrl('systems.csv')])
  })
  it('splits a TSV file on tabs', async () => {
    const w = await mountTable('systems.tsv')
    await untilLoaded(w)

    expect(w.findAll('thead th').map(th => th.text())).toEqual(['id', 'system', 'score', 'complete'])
    expect(bodyRows(w)[0]).toEqual(['1', 'Gabija', '7.3', 'false'])
    expect(downloads).toEqual([signedUrl('systems.tsv')])
  })

  it('reads a Parquet file in place, without downloading it', async () => {
    const w = await mountTable('systems.parquet')
    await untilLoaded(w)

    expect(w.findAll('thead th').map(th => th.text())).toEqual(['id', 'system', 'score', 'complete'])
    expect(bodyRows(w).slice(0, 3)).toEqual([
      ['1', 'Gabija', '7.3', 'false'],
      ['2', 'Zorya', '14.6', 'false'],
      ['3', 'Lamassu', '21.9', 'true'],
    ])
    expect(signed).toEqual(['analysis_files/systems.parquet'])
    expect(downloads).toEqual([])
    // Attached as a view over the file, not copied into a table.
    expect((await loadedTables()).map(table => table.type)).toEqual(['VIEW'])
  })

  it('reads a source in the format it declares', async () => {
    const w = await mountTable('dataset_42.dat', 'parquet')
    await untilLoaded(w)

    expect(bodyRows(w)[0]).toEqual(['1', 'Gabija', '7.3', 'false'])
  })

  it('shows the new file when the source changes while the first still loads', async () => {
    let release!: () => void
    signingHeld = new Promise(resolve => (release = resolve))
    const w = await mountTable('systems.csv')
    await w.setProps({ source: { bucket: 'analysis_files', path: 'systems.parquet' } })
    signingHeld = undefined
    release()
    await untilLoaded(w)

    expect(w.text()).not.toContain('could not be loaded')
    expect(signed).toEqual(['analysis_files/systems.csv', 'analysis_files/systems.parquet'])
    // The CSV, overtaken once signed, is never downloaded.
    expect(downloads).toEqual([])
    expect(bodyRows(w)[0]).toEqual(['1', 'Gabija', '7.3', 'false'])
  })

  it('leaves a file overtaken mid-download unconnected', async () => {
    let release!: () => void
    downloadHeld = new Promise(resolve => (release = resolve))
    const w = await mountTable('systems.csv')
    await vi.waitFor(() => expect(downloads).toEqual([signedUrl('systems.csv')]))
    await w.setProps({ source: { bucket: 'analysis_files', path: 'others.csv' } })
    downloadHeld = undefined
    release()
    await untilLoaded(w, '3 rows')

    expect(bodyRows(w)[0]).toEqual(['1', 'Wadjet', '1.5', 'true'])
    // The rows and the count of the current file, nothing for the overtaken one.
    expect(usePageEngine().coordinator.clients.size).toBe(2)
  })

  it('shows the new file\'s rows when a loaded table changes source', async () => {
    const w = await mountTable('systems.csv')
    await untilLoaded(w)
    await w.setProps({ source: { bucket: 'analysis_files', path: 'others.csv' } })
    await untilLoaded(w, '3 rows')

    expect(bodyRows(w)).toEqual([
      ['1', 'Wadjet', '1.5', 'true'],
      ['2', 'Druantia', '2.5', 'false'],
      ['3', 'Shedu', '3.5', 'true'],
    ])
  })

  it('does not load again when its parent renders the same source afresh', async () => {
    const tick = ref(0)
    const Parent = defineComponent(() => () => h('div', [
      h('span', tick.value),
      h(SummaryTable, { source: { bucket: 'analysis_files', path: 'systems.csv' } }),
    ]))
    wrapper = await mountSuspended(Parent)
    await untilLoaded(wrapper)
    tick.value++
    await nextTick()
    await nextTick()

    expect(signed).toEqual(['analysis_files/systems.csv'])
    expect(downloads).toEqual([signedUrl('systems.csv')])
    expect(wrapper.text()).toContain('250 rows')
  })

  it('drops its table when it unmounts', async () => {
    const w = await mountTable('systems.csv')
    await untilLoaded(w)
    expect(await loadedTables()).toHaveLength(1)
    w.unmount()
    wrapper = undefined

    await vi.waitFor(async () => expect(await loadedTables()).toEqual([]))
  })

  it('says why when Storage refuses to sign, without the URL\'s token', async () => {
    const logged = vi.spyOn(log, 'error').mockImplementation(() => {})
    signingRefusal = 'Cannot reach http://storage.test/object/sign/x?token=secret-jwt'
    const w = await mountTable('systems.csv')

    await vi.waitFor(() => expect(w.text()).toContain('The table could not be loaded'))
    expect(w.text()).toContain('Cannot reach http://storage.test/object/sign/x?[redacted]')
    expect(w.text()).not.toContain('secret-jwt')
    expect(logged).toHaveBeenCalledOnce()
    expect(logged.mock.calls[0]![0]).toMatchObject({
      action: 'summary_table:load_failed',
      error: 'Cannot reach http://storage.test/object/sign/x?[redacted]',
    })
    logged.mockRestore()
  })

  it('shows the new file when an overtaken load fails', async () => {
    let release!: () => void
    downloadHeld = new Promise(resolve => (release = resolve))
    const w = await mountTable('missing.csv')
    await vi.waitFor(() => expect(downloads).toEqual([signedUrl('missing.csv')]))
    await w.setProps({ source: { bucket: 'analysis_files', path: 'others.csv' } })
    downloadHeld = undefined
    release()
    await untilLoaded(w, '3 rows')

    expect(w.text()).not.toContain('could not be loaded')
  })

  it('says why when the download fails', async () => {
    const w = await mountTable('missing.csv')

    await vi.waitFor(() => expect(w.text()).toContain('The table could not be loaded'))
    expect(w.text()).toContain('Download failed: 404 Not Found')
  })

  it('fetches further rows as the reader scrolls', async () => {
    const w = await mountTable('systems.csv')
    await untilLoaded(w)
    const ids = () => bodyRows(w).map(cells => Number(cells[0]))

    expect(ids()).toContain(1)
    expect(Math.max(...ids())).toBeLessThanOrEqual(100)

    // Scroll to the last rows of the first page: the second page follows.
    await scrollToRow(w, 95)
    await vi.waitFor(() => expect(ids()).toContain(105), { timeout: 10_000 })

    // And to the end of the second: the last 50 rows follow.
    await scrollToRow(w, 195)
    await vi.waitFor(() => expect(ids()).toContain(205), { timeout: 10_000 })
    await scrollToRow(w, 240)
    await vi.waitFor(() => expect(ids()).toContain(250), { timeout: 10_000 })
    expect(new Set(ids()).size).toBe(ids().length)
  })
})

/** Scroll the table's own scroll root so that row `index` (from 0) is at the top. */
async function scrollToRow(w: VueWrapper, index: number) {
  const root = w.find('[data-slot="root"]').element as HTMLElement
  root.scrollTop = index * ROW_HEIGHT
  root.dispatchEvent(new Event('scroll'))
  await nextTick()
}
