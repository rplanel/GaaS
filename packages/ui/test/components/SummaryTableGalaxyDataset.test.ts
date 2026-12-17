import type { VueWrapper } from '@vue/test-utils'
import type { DatasetRow } from 'nuxt-galaxy'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { mockNuxtImport, mountSuspended } from '@nuxt/test-utils/runtime'
import { log } from 'evlog/client'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import SummaryTable from '../../app/components/summary-table/SummaryTable.vue'
import { usePageEngine } from '../../app/composables/usePageEngine'
import { galaxyDatasetSource, isGalaxyTableDataset } from '../../app/utils/galaxyDatasetSource'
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
    const warn = vi.spyOn(log, 'warn')
    const w = await mountDataset(dataset('hits.tabular', {
      column_types: ['int', 'float', 'str'],
      column_names: ['hits', 'score', 'accession'],
    }))
    await untilLoaded(w, '3 rows')

    expect(titles(w)).toEqual(['hits', 'score', 'accession'])
    // A column of numbers carries a histogram in its header; one of
    // categories, a segmented bar.
    await vi.waitFor(() => expect(w.findAll('thead th').map(th => th.find('figure').attributes('data-summary'))).toEqual(['histogram', 'histogram', 'categories']), { timeout: 15_000 })
    // Numbers are read as numbers (0012 is 12, NA is empty); categories keep
    // their text as written (007 stays 007).
    expect(bodyRows(w)).toEqual([
      ['12', '2.5', '007'],
      ['3', '', 'WP_1'],
      ['40', '0.125', ''],
    ])
    expect(downloads).toEqual([signedUrl('owner/0b5e/hits.tabular')])
    // Galaxy's names and types fit the file: nothing is wrong to report.
    expect(warn).not.toHaveBeenCalledWith(expect.objectContaining({ action: 'summary_table:metadata_mismatch' }))
    warn.mockRestore()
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

  // Galaxy types a tabular dataset's columns from the lines after the first,
  // which it takes for a header, and records no column names
  // (`Tabular.set_meta`, 26.1): text in the first line's number columns is
  // what is left of the header row (#355).
  it('titles a tabular dataset from its first line when that line is text in the columns Galaxy typed as numbers', async () => {
    const w = await mountDataset(dataset('header_first.tabular', { column_types: ['str', 'int', 'float'], column_names: [] }))
    await untilLoaded(w, '3 rows')

    expect(titles(w)).toEqual(['system', 'genes', 'score'])
    expect(bodyRows(w)).toEqual([['Gabija', '2', '0.911'], ['Zorya', '4', ''], ['Thoeris', '3', '0.0015']])
    const described = await usePageEngine().coordinator.query(
      `SELECT column_name, data_type FROM information_schema.columns WHERE column_name IN ('system', 'genes', 'score') ORDER BY ordinal_position`,
    )
    expect(described.toArray().map(row => [row.column_name, row.data_type])).toEqual([
      ['system', 'VARCHAR'],
      ['genes', 'BIGINT'],
      ['score', 'DOUBLE'],
    ])
  })

  it('keeps the first line of a tabular dataset of text columns alone as a row', async () => {
    const w = await mountDataset(dataset('header_first_text.tabular', { column_types: ['str', 'str'], column_names: [] }))
    await untilLoaded(w, '3 rows')

    expect(titles(w)).toEqual(['c1', 'c2'])
    expect(bodyRows(w)[0]).toEqual(['system', 'type'])
  })

  // A bed or interval file has no header row: its first line is a row, or a
  // `track` line that is none of the columns' titles.
  it.each(['bed', 'interval'])('keeps the first line of a %s dataset as a row', async (extension) => {
    const w = await mountDataset(dataset('header_first.tabular', { extension, column_types: ['str', 'int', 'float'], column_names: [] }))
    await untilLoaded(w, '4 rows')

    expect(titles(w)).toEqual(['c1', 'c2', 'c3'])
    expect(bodyRows(w)[0]).toEqual(['system', '', ''])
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

  // A whole number is stored as one, not as a decimal that rounds (R8).
  it('stores a column Galaxy typed int as whole numbers, and float as decimals', async () => {
    const w = await mountDataset(dataset('hits.tabular', {
      column_types: ['int', 'float', 'str'],
      column_names: ['hits', 'score', 'accession'],
    }))
    await untilLoaded(w, '3 rows')

    const described = await usePageEngine().coordinator.query(
      `SELECT column_name, data_type FROM information_schema.columns WHERE column_name IN ('hits', 'score', 'accession') ORDER BY ordinal_position`,
    )
    expect(described.toArray().map(row => [row.column_name, row.data_type])).toEqual([
      ['hits', 'BIGINT'],
      ['score', 'DOUBLE'],
      ['accession', 'VARCHAR'],
    ])
  })

  // R30: Galaxy counts the header row's fields too.
  it('keeps the columns of a csv header row wider than every row', async () => {
    const w = await mountDataset(dataset('header_wider.csv', { extension: 'csv', column_names: ['id', 'name', 'score'] }))
    await untilLoaded(w, '2 rows')
    expect(titles(w)).toEqual(['id', 'name', 'score'])
    expect(bodyRows(w)).toEqual([['1', 'a', ''], ['2', 'b', '']])
  })

  // R10
  it('tells repeated titles apart, with rows or without', async () => {
    const w = await mountDataset(dataset('hits.tabular', { column_names: ['id', 'score', 'score'] }))
    await untilLoaded(w, '3 rows')
    expect(titles(w)).toEqual(['id', 'score', 'score_2'])
    w.unmount()

    const empty = await mountDataset(dataset('no_results.csv', { extension: 'csv', column_names: ['', 'genome', 'genome', 'set_id'] }))
    await vi.waitFor(() => expect(empty.text()).toContain('0 rows'), { timeout: 15_000 })
    expect(titles(empty)).toEqual(['c1', 'genome', 'genome_2', 'set_id'])
  })

  // R16
  it('types the columns of a dataset with no rows as Galaxy did', async () => {
    const w = await mountDataset(dataset('no_results.csv', {
      extension: 'csv',
      column_names: ['', 'genome', 'r16_systems', 'r16_set'],
      column_types: ['int', 'str', 'int', 'float'],
    }))
    await vi.waitFor(() => expect(w.text()).toContain('0 rows'), { timeout: 15_000 })

    const described = await usePageEngine().coordinator.query(
      `SELECT column_name, data_type FROM information_schema.columns WHERE column_name IN ('r16_systems', 'r16_set') ORDER BY ordinal_position`,
    )
    expect(described.toArray().map(row => [row.column_name, row.data_type])).toEqual([
      ['r16_systems', 'BIGINT'],
      ['r16_set', 'DOUBLE'],
    ])
  })

  // R17: DuckDB's column names ignore case.
  it('tells apart titles that differ only in case, with rows or without', async () => {
    const w = await mountDataset(dataset('hits.tabular', { column_names: ['Name', 'name', 'x'] }))
    await untilLoaded(w, '3 rows')
    expect(titles(w)).toEqual(['Name', 'name_2', 'x'])
    w.unmount()

    const empty = await mountDataset(dataset('no_results.csv', { extension: 'csv', column_names: ['', 'Genome', 'genome', 'set_id'] }))
    await vi.waitFor(() => expect(empty.text()).toContain('0 rows'), { timeout: 15_000 })
    expect(titles(empty)).toEqual(['c1', 'Genome', 'genome_2', 'set_id'])
  })

  // R12
  it('loads the table again when only the dataset\'s layout changes', async () => {
    const row = dataset('systems_bare.tabular')
    const w = await mountDataset(row)
    await untilLoaded(w, '2 rows')
    expect(titles(w)).toEqual(['c1', 'c2'])

    await w.setProps({ source: galaxyDatasetSource(dataset('systems_bare.tabular', { column_names: ['system', 'length'] })) })

    await vi.waitFor(() => expect(titles(w)).toEqual(['system', 'length']), { timeout: 15_000 })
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

  // #295: Galaxy typed the columns off the file's second line, a comment, so
  // it gave one type for four columns. Its names are not used anyway.
  it('types a tsv dataset\'s columns from their cells when Galaxy\'s types do not fit them, and logs it', async () => {
    const warn = vi.spyOn(log, 'warn')
    const w = await mountDataset(dataset('rejected_candidates.tsv', {
      extension: 'tsv',
      column_names: ['# macsyfinder 2.0'],
      column_types: ['str'],
    }))
    await untilLoaded(w, '3 rows')

    await vi.waitFor(() => expect(w.findAll('thead th').map(th => th.find('figure').attributes('data-summary'))).toEqual(['categories', 'categories', 'histogram', 'categories']), { timeout: 15_000 })
    const mismatches = warn.mock.calls.map(([event]) => event).filter(event => (event as { action?: string }).action === 'summary_table:metadata_mismatch')
    expect(mismatches).toEqual([expect.objectContaining({
      bucket: 'analysis_files',
      path: 'owner/0b5e/rejected_candidates.tsv',
      field: 'types',
      given: 1,
      read: 4,
    })])
    warn.mockRestore()
  })

  // R26: the file's only `#` line is a note of one field, and the header row
  // has more.
  it('titles a tsv dataset from its header row when its only # line has fewer fields', async () => {
    const w = await mountDataset(dataset('lone_note.tsv', { extension: 'tsv', column_names: ['# produced by tool x'] }))
    await untilLoaded(w, '2 rows')
    expect(titles(w)).toEqual(['gene', 'count'])
    expect(bodyRows(w)).toEqual([['A', '3'], ['B', '5']])
  })

  // R32: Windows line endings, a blank line among the comments included.
  it('reads a tsv dataset with CRLF line endings', async () => {
    const w = await mountDataset(dataset('crlf_blank.tsv', { extension: 'tsv', column_names: ['# macsyfinder 2.0'] }))
    await untilLoaded(w, '2 rows')
    expect(titles(w)).toEqual(['candidate_id', 'replicon'])
    expect(bodyRows(w)).toEqual([['X', 'R'], ['Y', 'S']])
  })

  // R18: a `#` header line after another `#` line, as in VCF-like and
  // snpEff outputs. Galaxy read its names off the first `#` line.
  it('titles a tsv dataset from its last # line of several fields, past other # lines', async () => {
    const source = await mountDataset(dataset('source_then_header.tsv', { extension: 'tsv', column_names: ['##source=x'] }))
    await untilLoaded(source, '2 rows')
    expect(titles(source)).toEqual(['chrom', 'start', 'end'])
    expect(bodyRows(source)).toEqual([['chr1', '1', '2'], ['chr2', '3', '4']])
    source.unmount()

    const note = await mountDataset(dataset('note_then_header.tsv', { extension: 'tsv', column_names: ['# The following table is formatted as tab separated values.'] }))
    await untilLoaded(note, '2 rows')
    expect(titles(note)).toEqual(['GeneName', 'GeneId', 'variants'])
    expect(bodyRows(note)).toEqual([['A', 'g1', '3'], ['B', 'g2', '5']])
  })

  // R28: a `#` line of more than one field is the header row however many
  // fields the rows have. Taking the first row for the header row instead
  // drops it, and titles the columns with its cells.
  it('titles a tsv dataset from its # header line when the rows have one more field, and keeps every row', async () => {
    const w = await mountDataset(dataset('trailing_tab.tsv', { extension: 'tsv', column_names: ['#chrom', 'start', 'end'] }))
    await untilLoaded(w, '2 rows')
    expect(titles(w)).toEqual(['chrom', 'start', 'end', 'c4'])
    expect(bodyRows(w)).toEqual([['chr1', '1', '2', ''], ['chr2', '3', '4', '']])
  })

  // R28: the rows are padded to the header row's width, and a column past
  // its last field is titled by position.
  it('titles a tsv dataset from a # header line wider than its rows, and keeps every row', async () => {
    const trailing = await mountDataset(dataset('header_trailing_tab.tsv', { extension: 'tsv', column_names: ['#chrom', 'start', 'end', ''] }))
    await untilLoaded(trailing, '2 rows')
    expect(titles(trailing)).toEqual(['chrom', 'start', 'end', 'c4'])
    expect(bodyRows(trailing)).toEqual([['chr1', '1', '2', ''], ['chr2', '3', '4', '']])
    trailing.unmount()

    const wide = await mountDataset(dataset('wide_header.tsv', { extension: 'tsv', column_names: ['#a', 'b', 'c'] }))
    await untilLoaded(wide, '2 rows')
    expect(titles(wide)).toEqual(['a', 'b', 'c'])
    expect(bodyRows(wide)).toEqual([['1', '2', ''], ['3', '4', '']])
  })

  // R28: past other `#` lines too.
  it('titles a tsv dataset from its last # line when the rows have one more field, past other # lines', async () => {
    const w = await mountDataset(dataset('source_then_trailing_tab.tsv', { extension: 'tsv', column_names: ['##source=x'] }))
    await untilLoaded(w, '2 rows')
    expect(titles(w)).toEqual(['chrom', 'start', 'end', 'c4'])
    expect(bodyRows(w)).toEqual([['chr1', '1', '2', ''], ['chr2', '3', '4', '']])
  })

  // R22: a csv's `#` header line is its header row, as a tsv's is: taking
  // the first line that is not a comment instead drops a row.
  it('titles a csv dataset from its # header line, and keeps every row', async () => {
    const chrom = await mountDataset(dataset('hash_header.csv', { extension: 'csv', column_names: ['#chrom', 'start', 'end'] }))
    await untilLoaded(chrom, '2 rows')
    expect(titles(chrom)).toEqual(['chrom', 'start', 'end'])
    expect(bodyRows(chrom)).toEqual([['chr1', '1', '2'], ['chr2', '3', '4']])
    chrom.unmount()

    const oneRow = await mountDataset(dataset('hash_header_one_row.csv', { extension: 'csv', column_names: ['#id', 'score'], column_types: ['int', 'float'] }))
    await untilLoaded(oneRow, '1 row')
    expect(titles(oneRow)).toEqual(['id', 'score'])
    expect(bodyRows(oneRow)).toEqual([['1', '2.5']])
  })

  // R22, R28: a csv comment holding a comma is taken for the header row,
  // which then shows as a row: wrong, but no line is lost.
  it('shows every csv line that is not a comment when its last # line holds a comma', async () => {
    const after = await mountDataset(dataset('csv_comma_note_after.csv', { extension: 'csv', column_names: ['# produced by tool x'] }))
    await untilLoaded(after, '3 rows')
    expect(bodyRows(after)).toEqual([['gene', 'count'], ['A', '3'], ['B', '5']])
    after.unmount()

    const lone = await mountDataset(dataset('csv_comma_note_lone.csv', { extension: 'csv', column_names: ['# run date', '2026-12-01'] }))
    await untilLoaded(lone, '3 rows')
    expect(bodyRows(lone)).toEqual([['gene', 'count'], ['A', '3'], ['B', '5']])
  })

  it('titles a one-column tsv dataset from its first line when it is its only # line', async () => {
    const wrapper = await mountDataset(dataset('hash_one_column.tsv', { extension: 'tsv', column_names: ['#gene'] }))
    // `bodyRows` passes over a row of one cell: read the cells themselves.
    await vi.waitFor(() => {
      expect(wrapper.text()).toContain('2 rows')
      expect(wrapper.findAll('tbody tr[data-selectable] td').map(td => td.text())).toEqual(['A', 'B'])
    }, { timeout: 15_000 })
    expect(titles(wrapper)).toEqual(['gene'])
  })

  // The last `#` line has one field, as the first row does, but Galaxy read
  // its names off the first `#` line: the header row is the first line that
  // is not a comment (R14).
  it('titles a one-column tsv dataset from its first line that is not a comment, past several # lines', async () => {
    const w = await mountDataset(dataset('one_column.tsv', {
      extension: 'tsv',
      column_names: ['# macsyfinder 2.0'],
      column_types: ['str'],
    }))
    // `bodyRows` passes over a row of one cell: read the cells themselves.
    await vi.waitFor(() => {
      expect(w.text()).toContain('2 rows')
      expect(w.findAll('tbody tr[data-selectable] td').map(td => td.text())).toEqual(['X', 'Y'])
    }, { timeout: 15_000 })
    expect(titles(w)).toEqual(['candidate_id'])
  })

  it('keeps a # that does not start a line, and drops a # line after the first row', async () => {
    const w = await mountDataset(dataset('systems_hash.tabular', { column_types: ['str', 'int'] }))
    await untilLoaded(w, '2 rows')

    expect(bodyRows(w)).toEqual([['Gabija', '12'], ['Druantia #2', '3']])
    // A # line after the first row titles nothing (R9).
    expect(titles(w)).toEqual(['c1', 'c2'])
  })

  // R28: with no header row, a `#` line names the columns by the rule that
  // picks a header row: one of more than one field however many fields the
  // rows have, one of one field only rows of one field.
  it('titles the columns from the last # line of more than one field, however many fields the rows have', async () => {
    const w = await mountDataset(dataset('trailing_tab.tsv', { extension: 'tabular', column_names: [] }))
    await untilLoaded(w, '2 rows')

    expect(titles(w)).toEqual(['chrom', 'start', 'end', 'c4'])
    expect(bodyRows(w)).toEqual([['chr1', '1', '2', ''], ['chr2', '3', '4', '']])
  })

  it('titles no column of rows of more than one field from a # line of one field', async () => {
    const w = await mountDataset(dataset('rejected_candidates.tsv', { extension: 'tabular', column_names: [] }))
    await untilLoaded(w, '4 rows')
    expect(titles(w)).toEqual(['c1', 'c2', 'c3', 'c4'])
    w.unmount()

    // The file's first and only `#` line, of one field.
    const lone = await mountDataset(dataset('lone_note.tsv', { extension: 'tabular', column_names: [] }))
    await untilLoaded(lone, '3 rows')
    expect(titles(lone)).toEqual(['c1', 'c2'])
  })

  // R24: with no row and no header row, Galaxy's names set the width.
  it('keeps every column Galaxy named for a tabular dataset of comments alone', async () => {
    const w = await mountDataset(dataset('blastn_no_hits.tabular', { extension: 'tabular', column_names: ['qseqid', 'sseqid', 'pident'] }))
    await vi.waitFor(() => expect(w.text()).toContain('0 rows'), { timeout: 15_000 })
    expect(titles(w)).toEqual(['qseqid', 'sseqid', 'pident'])
    expect(bodyRows(w)).toEqual([])
  })

  // R27: a file of a `#` header line alone keeps the titles it gives.
  it('titles a dataset of a # header line alone from that line, with no rows', async () => {
    const tsv = await mountDataset(dataset('hash_header_only.tsv', { extension: 'tsv', column_names: ['#chrom', 'start', 'end'] }))
    await vi.waitFor(() => expect(tsv.text()).toContain('0 rows'), { timeout: 15_000 })
    expect(titles(tsv)).toEqual(['chrom', 'start', 'end'])
    tsv.unmount()

    const csv = await mountDataset(dataset('hash_header_only.csv', { extension: 'csv', column_names: ['#id', 'score'], column_types: ['int', 'float'] }))
    await vi.waitFor(() => expect(csv.text()).toContain('0 rows'), { timeout: 15_000 })
    expect(titles(csv)).toEqual(['id', 'score'])
    csv.unmount()

    const tabular = await mountDataset(dataset('hash_header_only.tabular', { extension: 'tabular', column_names: [] }))
    await vi.waitFor(() => expect(tabular.text()).toContain('0 rows'), { timeout: 15_000 })
    expect(titles(tabular)).toEqual(['system', 'length'])
  })

  // R29: a lone `#` line names the columns only when it is the file's first
  // line.
  it('titles no column from a lone # line of one field after a blank line', async () => {
    const w = await mountDataset(dataset('blank_then_note.tabular', { extension: 'tabular', column_names: [] }))
    await vi.waitFor(() => {
      expect(w.text()).toContain('2 rows')
      expect(w.findAll('tbody tr[data-selectable] td').map(td => td.text())).toEqual(['WP_1', 'WP_2'])
    }, { timeout: 15_000 })
    expect(titles(w)).toEqual(['c1'])
  })

  // R31: read off DuckDB, since a wrapper's text is trimmed.
  it('takes the spaces off a # header line\'s fields', async () => {
    const w = await mountDataset(dataset('space_hash.tsv', { extension: 'tsv', column_names: ['# r31_chrom', 'r31_start', 'r31_end'] }))
    await untilLoaded(w, '2 rows')

    const described = await usePageEngine().coordinator.query(
      `SELECT column_name FROM information_schema.columns WHERE column_name LIKE '%r31_%' ORDER BY ordinal_position`,
    )
    expect(described.toArray().map(row => row.column_name)).toEqual(['r31_chrom', 'r31_start', 'r31_end'])
  })

  it('shows a dataset of comments alone as a table with no rows', async () => {
    const w = await mountDataset(dataset('no_systems.tsv', { extension: 'tsv', column_names: ['# macsyfinder 2.0'], column_types: ['str'] }))

    await vi.waitFor(() => expect(w.text()).toContain('0 rows'), { timeout: 15_000 })
    expect(bodyRows(w)).toEqual([])
    expect(w.text()).not.toContain('SatelliteFinder')
    // R23: its last `#` line, one field after other `#` lines, is a note.
    expect(titles(w)).toEqual(['c1'])
  })

  // R23: a `#` line of one field after other `#` lines is a note, which
  // titles no column, as it is no header row.
  it('titles no column from a # note of one field after other # lines', async () => {
    const w = await mountDataset(dataset('blastn_note.tabular', { column_names: [] }))
    // `bodyRows` passes over a row of one cell: read the cells themselves.
    await vi.waitFor(() => {
      expect(w.text()).toContain('2 rows')
      expect(w.findAll('tbody tr[data-selectable] td').map(td => td.text())).toEqual(['WP_1', 'WP_2'])
    }, { timeout: 15_000 })
    expect(titles(w)).toEqual(['c1'])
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

// Galaxy reads `tabular`, `bed`, `interval`, … by splitting each line at its
// tabs (`Tabular.set_meta`), and `csv` and `tsv` with Python's `csv` module,
// which honours quotes (`BaseCSV.set_meta`, 26.1).
describe('how a line is read', { timeout: 30_000 }, () => {
  it('reads a " in a tabular dataset as text, and splits the line at every tab', async () => {
    const w = await mountDataset(dataset('quote_tab.tabular'))
    await untilLoaded(w, '2 rows')

    // Read with quotes, the second line would be two cells, `Zorya\t7` and `y`.
    expect(bodyRows(w)).toEqual([['Gabija', '12', ''], ['"Zorya', '7"', 'y']])
  })

  it('reads a quoted cell of a tsv dataset whole, tab included', async () => {
    const w = await mountDataset(dataset('quote_tab.tsv', { extension: 'tsv', column_names: ['id', 'note'], column_types: ['int', 'str'] }))
    await untilLoaded(w, '2 rows')

    expect(bodyRows(w)).toEqual([['1', 'tab\there'], ['2', 'plain']])
  })

  it('keeps a first row with fewer fields than the next, padded with empty cells', async () => {
    const w = await mountDataset(dataset('ragged_first.tabular'))
    await untilLoaded(w, '3 rows')

    expect(titles(w)).toEqual(['c1', 'c2'])
    expect(bodyRows(w)).toEqual([['Gabija', ''], ['Zorya', '7'], ['Druantia', '3']])
  })

  it('gives the table as many columns as the widest row, and pads the shorter rows', async () => {
    const w = await mountDataset(dataset('ragged.tabular', { column_types: ['str', 'int'] }))
    await untilLoaded(w, '3 rows')

    expect(titles(w)).toEqual(['c1', 'c2', 'c3'])
    expect(bodyRows(w)).toEqual([['Gabija', '12', ''], ['Zorya', '7', 'partial'], ['Druantia', '', '']])
  })

  // Galaxy took the names off the `#` line, which is the header line: it has
  // as many fields as the rows.
  it('titles a tsv dataset from a # header line Galaxy named the columns from, and keeps every row', async () => {
    const w = await mountDataset(dataset('chrom.tsv', {
      extension: 'tsv',
      column_names: ['#chrom', 'start', 'end'],
      column_types: ['str', 'int', 'int'],
    }))
    await untilLoaded(w, '2 rows')

    expect(titles(w)).toEqual(['chrom', 'start', 'end'])
    expect(bodyRows(w)).toEqual([['chr1', '10', '20'], ['chr2', '30', '40']])
  })

  // R13: Python's `csv` module, which Galaxy reads csv with, reads the open
  // quote to the end of the file: one row.
  it('never shows a csv dataset whose quote stays open as an empty table', async () => {
    const w = await mountDataset(dataset('unterminated.csv', { extension: 'csv', column_names: ['id', 'note'] }))

    await vi.waitFor(() => expect(w.text()).toMatch(/1 row|could not be loaded/), { timeout: 15_000 })
    expect(w.text()).not.toContain('0 rows')
  })

  // R15
  it('ends a csv dataset\'s header row where its quoted cell ends, line break included', async () => {
    const w = await mountDataset(dataset('header_break.csv', { extension: 'csv', column_names: ['long\nname', 'x'] }))
    await untilLoaded(w, '1 row')

    expect(bodyRows(w)).toEqual([['1', '2']])
    expect(titles(w)[1]).toBe('x')
  })

  // R20
  it('ends a csv dataset\'s header row where a later quoted cell ends', async () => {
    const w = await mountDataset(dataset('header_break_later.csv', { extension: 'csv', column_names: ['x', 'long\nname'] }))
    await untilLoaded(w, '1 row')

    expect(bodyRows(w)).toEqual([['1', '2']])
    expect(titles(w)[0]).toBe('x')
  })

  it('keeps a csv row whose first cell starts with #', async () => {
    const w = await mountDataset(dataset('hash_row.csv', { extension: 'csv', column_names: ['id', 'system'] }))
    await untilLoaded(w, '2 rows')

    expect(bodyRows(w)).toEqual([['1', 'Wadjet'], ['#2', 'Druantia']])
  })

  it('keeps a quoted csv cell whole across its line breaks, blank and # lines included', async () => {
    const w = await mountDataset(dataset('multiline.csv', { extension: 'csv', column_names: ['id', 'note'], column_types: ['int', 'str'] }))
    await untilLoaded(w, '2 rows')

    expect(bodyRows(w)).toEqual([['1', 'first\n\n#not a comment'], ['2', 'plain']])
  })
})

describe('which datasets are tables', () => {
  it('takes Galaxy\'s tab-separated formats, csv and parquet', () => {
    for (const extension of ['tabular', 'tsv', 'csv', 'parquet', 'bed', 'interval'])
      expect(isGalaxyTableDataset(dataset('x', { extension }))).toBe(true)
    for (const extension of ['fasta', 'txt', 'html', undefined])
      expect(isGalaxyTableDataset(dataset('x', { extension }))).toBe(false)
  })

  it('titles a tabular dataset with Galaxy\'s names, a leading # taken off', () => {
    const { layout } = galaxyDatasetSource(dataset('regions.bed', { extension: 'bed', column_names: ['#chrom', 'start'] }))
    expect(layout).toMatchObject({ reading: 'split', titles: ['chrom', 'start'] })
    expect(layout?.headerRow).toBeUndefined()
  })

  it('looks for a header row in a tabular dataset Galaxy named no column of, and in no other', () => {
    const headerRowOf = (metadata: Parameters<typeof dataset>[1]) => galaxyDatasetSource(dataset('x', metadata)).layout?.headerRow
    expect(headerRowOf({ extension: 'tabular', column_names: [] })).toBe('detect')
    expect(headerRowOf({ extension: 'tabular' })).toBe('detect')
    expect(headerRowOf({ extension: 'tabular', column_names: ['system', 'genes'] })).toBeUndefined()
    expect(headerRowOf({ extension: 'bed', column_names: [] })).toBeUndefined()
    expect(headerRowOf({ extension: 'interval', column_names: [] })).toBeUndefined()
  })

  it('refuses to read a dataset of any other format as a table', () => {
    expect(() => galaxyDatasetSource(dataset('genome.fasta', { extension: 'fasta' })))
      .toThrow('Dataset genome.fasta is fasta, which a summary table cannot read')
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
    // Nothing is loaded after the refusal either: the file is signed once,
    // for its download link, and never fetched (R19).
    await new Promise(resolve => setTimeout(resolve, 1000))
    expect(storageCalls).toEqual(['info analysis_files/owner/0b5e/hits.tabular', 'sign analysis_files/owner/0b5e/hits.tabular'])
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

  // R11
  it('takes the size a source gives over the one Storage reports', async () => {
    wrapper = await mountSuspended(SummaryTable, {
      props: { source: { ...galaxyDatasetSource(dataset('hits.tabular')), size: 150_000_000 } },
    })

    await vi.waitFor(() => expect(wrapper!.text()).toContain('too large to explore in the browser'))
    expect(wrapper.text()).toContain('150 MB')
    expect(storageCalls.filter(call => call.startsWith('info'))).toEqual([])
    expect(downloads).toEqual([])
  })

  // R25: with no size, the ceiling cannot be checked, so nothing is loaded.
  it('fails, and fetches nothing, when Storage cannot tell the size', async () => {
    const w = await mountDataset(dataset('no_info.tabular'))

    await vi.waitFor(() => expect(w.text()).toContain('Object not found'), { timeout: 15_000 })
    expect(w.find('button').text()).toContain('Retry')
    await new Promise(resolve => setTimeout(resolve, 1000))
    expect(storageCalls).toEqual(['info analysis_files/owner/0b5e/no_info.tabular'])
    expect(downloads).toEqual([])
  })

  it('sets no ceiling on a Parquet dataset', async () => {
    sizes.set('systems.parquet', 150_000_000)
    const w = await mountDataset(dataset('systems.parquet', { extension: 'parquet' }))
    await untilLoaded(w, '250 rows')

    expect(storageCalls).not.toContain('info analysis_files/owner/0b5e/systems.parquet')
  })
})

// #295: Galaxy's names and types are checked against the columns read. The
// analysis 543 case, where its types do not fit, is under `comment lines`.
describe('galaxy column metadata checked against the file', { timeout: 30_000 }, () => {
  const summaries = (w: VueWrapper) => w.findAll('thead th').map(th => th.find('figure').attributes('data-summary'))
  const mismatchesLogged = (warn: { mock: { calls: unknown[][] } }) => warn.mock.calls
    .map(([event]) => event)
    .filter(event => (event as { action?: string }).action === 'summary_table:metadata_mismatch')

  // Galaxy sends `[]` for a tabular dataset with no types or names set: that
  // is no metadata, not metadata for no column.
  it('reads every column as text and logs nothing when Galaxy sends no types or names', async () => {
    const warn = vi.spyOn(log, 'warn')
    const w = await mountDataset(dataset('systems_bare.tabular', { column_types: [], column_names: [] }))
    await untilLoaded(w, '2 rows')

    expect(titles(w)).toEqual(['c1', 'c2'])
    await vi.waitFor(() => expect(summaries(w)).toEqual(['categories', 'categories']), { timeout: 15_000 })
    expect(mismatchesLogged(warn)).toEqual([])
    warn.mockRestore()
  })

  // Types that are wrong about the file cannot say its first line is a
  // header row (#355): the line is a row, and the columns are typed from
  // their cells.
  it('keeps a tabular dataset\'s first line as a row when Galaxy\'s types do not fit its columns, and logs it', async () => {
    const warn = vi.spyOn(log, 'warn')
    // Restored on failure too, or the next test reads this one's warnings.
    try {
      const w = await mountDataset(dataset('header_first.tabular', { column_types: ['str', 'int'], column_names: [] }))
      await untilLoaded(w, '4 rows')

      expect(titles(w)).toEqual(['c1', 'c2', 'c3'])
      expect(bodyRows(w)[0]).toEqual(['system', 'genes', 'score'])
      expect(mismatchesLogged(warn)).toEqual([expect.objectContaining({ field: 'types', given: 2, read: 3 })])
    }
    finally {
      warn.mockRestore()
    }
  })

  it('titles no column from Galaxy\'s names when they do not fit the columns, keeps its types, and logs it', async () => {
    const warn = vi.spyOn(log, 'warn')
    const w = await mountDataset(dataset('systems_bare.tabular', { column_types: ['str', 'int'], column_names: ['system'] }))
    await untilLoaded(w, '2 rows')

    expect(titles(w)).toEqual(['c1', 'c2'])
    await vi.waitFor(() => expect(summaries(w)).toEqual(['categories', 'histogram']), { timeout: 15_000 })
    expect(mismatchesLogged(warn)).toEqual([expect.objectContaining({
      bucket: 'analysis_files',
      path: 'owner/0b5e/systems_bare.tabular',
      field: 'titles',
      given: 1,
      read: 2,
    })])
    warn.mockRestore()
  })
})
