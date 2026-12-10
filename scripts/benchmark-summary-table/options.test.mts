import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import { describe, it } from 'node:test'
import { parseOptions } from './options.mts'

const BAD_NUMBER = { message: '--runs takes a whole number from 1, --timeout a number of seconds' }

describe('parseOptions', () => {
  it('runs every table 3 times, 180 s a step, kept in the cache, building the playground, by default', () => {
    const data = path.join(os.homedir(), '.cache', 'gaas', 'summary-table-benchmark')
    assert.deepEqual(parseOptions([]), {
      runs: 3,
      timeoutMs: 180_000,
      tables: ['public/umap_data_table.parquet', 'data/refseq_res.csv', 'data/refseq-esm.parquet'],
      dataDir: data,
      resultsDir: path.join(data, 'results'),
      chromium: undefined,
      headed: false,
      noBuild: false,
    })
  })

  it('runs only the tables --files names, by file name', () => {
    assert.deepEqual(parseOptions(['--files', 'refseq_res.csv']).tables, ['data/refseq_res.csv'])
    assert.deepEqual(
      parseOptions(['--files', 'refseq-esm.parquet, umap_data_table.parquet']).tables,
      ['public/umap_data_table.parquet', 'data/refseq-esm.parquet'],
    )
  })

  it('refuses --files when it names none of the tables', () => {
    assert.throws(
      () => parseOptions(['--files', 'refseq.csv,data/refseq_res.csv']),
      { message: '--files names none of umap_data_table.parquet, refseq_res.csv, refseq-esm.parquet' },
    )
  })

  it('takes --runs as a whole number from 1', () => {
    assert.equal(parseOptions(['--runs', '1']).runs, 1)
    for (const runs of ['0', '-2', '2.5', 'three', ''])
      assert.throws(() => parseOptions([`--runs=${runs}`]), BAD_NUMBER, `--runs=${runs}`)
  })

  it('takes --timeout as a positive number of seconds', () => {
    assert.equal(parseOptions(['--timeout', '2.5']).timeoutMs, 2500)
    for (const timeout of ['0', '-5', 'soon', ''])
      assert.throws(() => parseOptions([`--timeout=${timeout}`]), BAD_NUMBER, `--timeout=${timeout}`)
  })

  it('keeps the results under the data directory unless --results says where, both resolved', () => {
    assert.deepEqual(
      parseOptions(['--data', 'tables']),
      { ...parseOptions([]), dataDir: path.resolve('tables'), resultsDir: path.resolve('tables', 'results') },
    )
    assert.equal(parseOptions(['--data', 'tables', '--results', 'out']).resultsDir, path.resolve('out'))
  })

  it('takes --chromium, --headed and --no-build', () => {
    assert.deepEqual(
      parseOptions(['--chromium', '/opt/chrome/chrome', '--headed', '--no-build']),
      { ...parseOptions([]), chromium: '/opt/chrome/chrome', headed: true, noBuild: true },
    )
  })

  it('refuses an option it does not know', () => {
    assert.throws(() => parseOptions(['--run', '2']), { code: 'ERR_PARSE_ARGS_UNKNOWN_OPTION' })
  })
})
