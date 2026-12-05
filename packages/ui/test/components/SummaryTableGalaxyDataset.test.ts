import type { VueWrapper } from '@vue/test-utils'
import type { DatasetRow } from 'nuxt-galaxy'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { mockNuxtImport, mountSuspended } from '@nuxt/test-utils/runtime'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import SummaryTable from '../../app/components/summary-table/SummaryTable.vue'
import { usePageEngine } from '../../app/composables/usePageEngine'
import { galaxyDatasetSource } from '../../app/utils/galaxyDatasetSource'
import { createNodeDuckDB } from '../nodeDuckDB'

/**
 * A summary table over a Galaxy dataset of the analysis (#284), mounted the
 * way a results view mounts it: the dataset row goes through
 * `galaxyDatasetSource`, the table reads the file in a real DuckDB
 * (`test/nodeDuckDB.ts`). Storage is the only thing faked.
 */

const STORAGE = 'http://storage.test/object/sign/analysis_files'
const fixtures = join(dirname(fileURLToPath(import.meta.url)), '../fixtures/summaryTable')

function fixture(name: string) {
  return join(fixtures, name)
}

function signedUrl(path: string) {
  return `${STORAGE}/${path}?token=t`
}

/** The size Storage reports for each object; a fixture's own size by default. */
const sizes = new Map<string, number>()
/** Every request the fake Storage answered, as `<operation> <path>`. */
const storageCalls: string[] = []

mockNuxtImport('useSupabaseClient', () => () => ({
  storage: {
    from: (bucket: string) => ({
      createSignedUrl: async (path: string, _expiresIn: number, options?: { download?: boolean }) => {
        storageCalls.push(`sign ${bucket}/${path}`)
        const url = signedUrl(path)
        return { data: { signedUrl: options?.download ? `${url}&download=` : url }, error: null }
      },
      info: async (path: string) => {
        storageCalls.push(`info ${bucket}/${path}`)
        const name = path.split('/').pop()!
        const size = sizes.get(name) ?? (existsSync(fixture(name)) ? readFileSync(fixture(name)).byteLength : undefined)
        if (size === undefined)
          return { data: null, error: new Error('Object not found') }
        return { data: { size, name: path }, error: null }
      },
    }),
  },
}))

/** Downloads of the fixtures: a tabular dataset is fetched whole. */
const downloads: string[] = []
/** How many of the next downloads fail with a 503. */
let failingDownloads = 0
const realFetch = globalThis.fetch
vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
  if (!url.startsWith(STORAGE))
    return realFetch(input, init)
  downloads.push(url)
  if (failingDownloads > 0) {
    failingDownloads--
    return new Response(null, { status: 503, statusText: 'Service Unavailable' })
  }
  const name = new URL(url).pathname.split('/').pop()!
  if (!existsSync(fixture(name)))
    return new Response(null, { status: 404, statusText: 'Not Found' })
  return new Response(readFileSync(fixture(name)))
})

// A virtualised table draws no row in a viewport 0 px high (see
// `SummaryTable.test.ts`).
vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
  if (this.dataset.slot === 'root')
    return 650
  if (this.dataset.slot === 'tr')
    return 65
  return 0
})

beforeAll(async () => {
  usePageEngine({
    duckdb: await createNodeDuckDB({
      [signedUrl('owner/0b5e/systems.parquet')]: fixture('systems.parquet'),
    }),
  })
}, 30_000)

let wrapper: VueWrapper | undefined

afterEach(() => {
  wrapper?.unmount()
  wrapper = undefined
  storageCalls.length = 0
  downloads.length = 0
  sizes.clear()
  failingDownloads = 0
})

/** A dataset row as the sync writes it, stored under `name`. */
function dataset(name: string, metadata: { extension?: string, column_types?: string[], column_names?: string[] } = {}): DatasetRow {
  return {
    id: 42,
    owner_id: 'owner',
    history_id: 1,
    storage_object_id: 'object',
    storage_path: `owner/0b5e/${name}`,
    created_at: '2026-12-04T00:00:00Z',
    uuid: 'uuid',
    dataset_name: name,
    galaxy_metadata: { extension: 'tabular', ...metadata },
    annotation: null,
    galaxy_id: 'f2db41e1fa331b3e',
    state: 'ok',
  } as DatasetRow
}

async function mountDataset(row: DatasetRow, props: { ceiling?: number } = {}) {
  wrapper = await mountSuspended(SummaryTable, {
    props: { source: galaxyDatasetSource(row), ...props },
  })
  return wrapper
}

function titles(w: VueWrapper) {
  return w.findAll('thead th').map(th => th.find('span').text())
}

function bodyRows(w: VueWrapper) {
  return w.findAll('tbody tr')
    .map(tr => tr.findAll('td').map(td => td.text()))
    .filter(cells => cells.length > 1)
}

async function untilLoaded(w: VueWrapper, rowCount: string) {
  await vi.waitFor(() => {
    expect(w.text()).toContain(rowCount)
    expect(bodyRows(w).length).toBeGreaterThan(0)
  }, { timeout: 15_000 })
}

describe('summary table over a Galaxy dataset', { timeout: 30_000 }, () => {
  it('reads columns of numbers and categories, titled by Galaxy\'s column names', async () => {
    const w = await mountDataset(dataset('hits.tabular', {
      column_types: ['int', 'float', 'str'],
      column_names: ['hits', 'score', 'accession'],
    }))
    await untilLoaded(w, '3 rows')

    expect(titles(w)).toEqual(['hits', 'score', 'accession'])
    // A column of numbers carries a histogram in its header; one of
    // categories does not.
    await vi.waitFor(() => expect(w.findAll('thead th').map(th => th.find('figure').exists())).toEqual([true, true, false]), { timeout: 15_000 })
    // Numbers are read as numbers (0012 is 12, NA is empty); categories keep
    // their text as written (007 stays 007).
    expect(bodyRows(w)).toEqual([
      ['12', '2.5', '007'],
      ['3', '', 'WP_1'],
      ['40', '0.125', ''],
    ])
    expect(downloads).toEqual([signedUrl('owner/0b5e/hits.tabular')])
  })

  it('titles the columns from the file\'s # header line, which is not a row', async () => {
    const w = await mountDataset(dataset('systems_header.tabular', { column_types: ['str', 'int'], column_names: [] }))
    await untilLoaded(w, '2 rows')

    expect(titles(w)).toEqual(['system', 'length'])
    expect(bodyRows(w)).toEqual([['Gabija', '12'], ['Zorya', '7']])
  })

  it('titles the columns c1, c2, … with neither column names nor a header line', async () => {
    const w = await mountDataset(dataset('systems_bare.tabular'))
    await untilLoaded(w, '2 rows')

    expect(titles(w)).toEqual(['c1', 'c2'])
    expect(bodyRows(w)).toEqual([['Gabija', '12'], ['Zorya', '7']])
  })

  it('skips the # header line when Galaxy names the columns', async () => {
    const w = await mountDataset(dataset('systems_header.tabular', { column_names: ['name', 'size'] }))
    await untilLoaded(w, '2 rows')

    expect(titles(w)).toEqual(['name', 'size'])
    expect(bodyRows(w)[0]).toEqual(['Gabija', '12'])
  })

  // Galaxy's csv and tsv datatypes take their column names from a first line
  // with no `#`, and record that line as a comment (`BaseCSV.set_meta`, 26.1).
  it('skips a csv dataset\'s header row, which Galaxy named the columns from', async () => {
    const w = await mountDataset(dataset('others.csv', {
      extension: 'csv',
      column_types: ['int', 'str', 'float', 'str'],
      column_names: ['id', 'system', 'score', 'complete'],
    }))
    await untilLoaded(w, '3 rows')

    expect(titles(w)).toEqual(['id', 'system', 'score', 'complete'])
    expect(bodyRows(w)[0]).toEqual(['1', 'Wadjet', '1.5', 'true'])
  })

  it('reads a csv dataset Galaxy found no header in from its first line', async () => {
    const w = await mountDataset(dataset('others.csv', { extension: 'csv', column_names: [] }))
    await untilLoaded(w, '4 rows')

    expect(titles(w)).toEqual(['c1', 'c2', 'c3', 'c4'])
    expect(bodyRows(w)[0]).toEqual(['id', 'system', 'score', 'complete'])
  })
})

// Galaxy counts every line starting with `#`, and every blank line, as a
// comment (`Tabular.set_meta`, 26.1). The fixtures are cut down from the
// MacSyFinder outputs of an analysis.
describe('comment lines', { timeout: 30_000 }, () => {
  it('loads no comment or blank line as a row, wherever it is', async () => {
    const w = await mountDataset(dataset('rejected_candidates.tsv', { extension: 'tabular', column_names: [], column_types: [] }))
    await untilLoaded(w, '4 rows')

    expect(bodyRows(w).map(row => row[0])).toEqual(['candidate_id', 'UserReplicon_cfPICI_1', 'UserReplicon_cfPICI_1', 'UserReplicon_cfPICI_2'])
  })

  // Galaxy reads a csv or tsv dataset's column names from its first line,
  // here a comment: the header row is the first line that is not one.
  it('titles a tsv dataset from its first line that is not a comment, not from Galaxy\'s names read off a comment', async () => {
    const w = await mountDataset(dataset('rejected_candidates.tsv', {
      extension: 'tsv',
      column_names: ['# macsyfinder 2.0'],
      column_types: ['str'],
    }))
    await untilLoaded(w, '3 rows')

    expect(titles(w)).toEqual(['candidate_id', 'replicon', 'hit_pos', 'reasons'])
    expect(bodyRows(w)[0]).toEqual(['UserReplicon_cfPICI_1', 'UserReplicon', '248', 'quorum not reached: 1'])
  })

  it('keeps a # that does not start a line, and drops a # line after the first row', async () => {
    const w = await mountDataset(dataset('systems_hash.tabular', { column_types: ['str', 'int'] }))
    await untilLoaded(w, '2 rows')

    expect(bodyRows(w)).toEqual([['Gabija', '12'], ['Druantia #2', '3']])
  })

  it('titles the columns from the last # line only when it has as many fields as the rows', async () => {
    const w = await mountDataset(dataset('rejected_candidates.tsv', { extension: 'tabular', column_names: [] }))
    await untilLoaded(w, '4 rows')

    expect(titles(w)).toEqual(['c1', 'c2', 'c3', 'c4'])
  })

  it('shows a dataset of comments alone as a table with no rows', async () => {
    const w = await mountDataset(dataset('no_systems.tsv', { extension: 'tsv', column_names: ['# macsyfinder 2.0'], column_types: ['str'] }))

    await vi.waitFor(() => expect(w.text()).toContain('0 rows'), { timeout: 15_000 })
    expect(bodyRows(w)).toEqual([])
    expect(w.text()).not.toContain('SatelliteFinder')
  })

  it('keeps every title of a csv dataset with a header row and no rows', async () => {
    const w = await mountDataset(dataset('no_results.csv', {
      extension: 'csv',
      column_names: ['', 'genome', 'macsyfinder_system_id', 'set_id'],
      column_types: [],
    }))

    await vi.waitFor(() => expect(w.text()).toContain('0 rows'), { timeout: 15_000 })
    expect(titles(w)).toEqual(['c1', 'genome', 'macsyfinder_system_id', 'set_id'])
  })
})

describe('a failed load', { timeout: 30_000 }, () => {
  it('says what failed, and loads the table on retry', async () => {
    failingDownloads = 1
    const w = await mountDataset(dataset('hits.tabular'))

    await vi.waitFor(() => expect(w.text()).toContain('The table could not be loaded'))
    expect(w.text()).toContain('Download failed: 503 Service Unavailable')
    const retry = w.findAll('button').find(button => button.text() === 'Retry')
    expect(retry).toBeDefined()
    await retry!.trigger('click')

    await untilLoaded(w, '3 rows')
    expect(w.text()).not.toContain('could not be loaded')
    expect(downloads).toHaveLength(2)
  })
})

describe('the CSV/TSV ceiling', { timeout: 30_000 }, () => {
  it('refuses a dataset above 100 MB with its size and a download link, and fetches nothing', async () => {
    sizes.set('hits.tabular', 150_000_000)
    const w = await mountDataset(dataset('hits.tabular'))

    await vi.waitFor(() => expect(w.text()).toContain('too large to explore in the browser'))
    expect(w.text()).toContain('150 MB')
    expect(w.text()).toContain('100 MB')
    const link = w.find('a[href]')
    expect(link.text()).toContain('Download')
    expect(link.attributes('href')).toBe(`${signedUrl('owner/0b5e/hits.tabular')}&download=`)
    expect(downloads).toEqual([])
    expect(w.find('table').exists()).toBe(false)
  })

  it('loads a dataset at the ceiling', async () => {
    sizes.set('hits.tabular', 100_000_000)
    const w = await mountDataset(dataset('hits.tabular'))
    await untilLoaded(w, '3 rows')
  })

  it('takes a ceiling set on the table, lower or higher than 100 MB', async () => {
    const small = await mountDataset(dataset('hits.tabular'), { ceiling: 10 })
    await vi.waitFor(() => expect(small.text()).toContain('too large to explore in the browser'))
    expect(small.text()).toContain('10 B')
    expect(downloads).toEqual([])
    small.unmount()

    sizes.set('hits.tabular', 150_000_000)
    const large = await mountDataset(dataset('hits.tabular'), { ceiling: 200_000_000 })
    await untilLoaded(large, '3 rows')
  })

  it('sets no ceiling on a Parquet dataset', async () => {
    sizes.set('systems.parquet', 150_000_000)
    const w = await mountDataset(dataset('systems.parquet', { extension: 'parquet' }))
    await untilLoaded(w, '250 rows')

    expect(storageCalls).not.toContain('info analysis_files/owner/0b5e/systems.parquet')
  })
})
