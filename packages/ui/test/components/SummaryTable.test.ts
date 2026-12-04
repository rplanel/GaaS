import type { VueWrapper } from '@vue/test-utils'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { mockNuxtImport, mountSuspended } from '@nuxt/test-utils/runtime'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { nextTick } from 'vue'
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

mockNuxtImport('useSupabaseClient', () => () => ({
  storage: {
    from: (bucket: string) => ({
      createSignedUrl: async (path: string) => {
        signed.push(`${bucket}/${path}`)
        await signingHeld
        return { data: { signedUrl: signedUrl(path) }, error: null }
      },
    }),
  },
}))

/** Downloads of the fixtures: a CSV or TSV source is fetched whole. */
const downloads: string[] = []
const realFetch = globalThis.fetch
vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
  if (!url.startsWith(STORAGE))
    return realFetch(input, init)
  downloads.push(url)
  const name = new URL(url).pathname.split('/').pop()!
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
  })
  usePageEngine({ duckdb })
}, 30_000)

let wrapper: VueWrapper | undefined

afterEach(() => {
  wrapper?.unmount()
  wrapper = undefined
  signed.length = 0
  downloads.length = 0
})

async function mountTable(path: string) {
  wrapper = await mountSuspended(SummaryTable, {
    props: { source: { bucket: 'analysis_files', path } },
  })
  return wrapper
}

/** The text of every cell of the rendered body rows. */
function bodyRows(w: VueWrapper) {
  return w.findAll('tbody tr')
    .map(tr => tr.findAll('td').map(td => td.text()))
    .filter(cells => cells.length > 1)
}

async function untilLoaded(w: VueWrapper) {
  await vi.waitFor(() => {
    expect(w.text()).toContain('250 rows')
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
