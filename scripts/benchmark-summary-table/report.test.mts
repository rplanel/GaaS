import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { reportMarkdown, summarise } from './report.mts'

describe('reportMarkdown', () => {
  const setting = {
    date: '2026-12-09',
    commit: '69eb41bd73',
    machine: 'Linux 7.0.0, 16 × Intel Core i7 (2.3 GHz), 30.9 GB',
    browser: 'Chromium 149.0.7820.0, headless',
    runs: 2,
  }

  it('puts the setting first, then each step\'s cell per file, a step not timed in a run included', () => {
    const report = reportMarkdown(setting, [
      {
        file: 'umap_data_table.parquet',
        bytes: 10_916_287,
        runs: [
          { firstSummary: { ms: 900 }, brush: { ms: 120 } },
          { firstSummary: { ms: 1100 }, brush: { ms: 80 } },
        ],
      },
      {
        file: 'refseq_res.csv',
        bytes: 73_138_407,
        runs: [
          { firstSummary: { failed: 'tab crashed' } },
          { firstSummary: { failed: 'tab crashed' } },
        ],
      },
    ])
    const lines = report.split('\n')
    for (const fact of ['2026-12-09', '69eb41bd73', 'Linux 7.0.0, 16 × Intel Core i7 (2.3 GHz), 30.9 GB', 'Chromium 149.0.7820.0, headless', '2 runs'])
      assert.ok(lines.slice(0, lines.findIndex(line => line.startsWith('|'))).some(line => line.includes(fact)), `the setting says ${fact}`)
    assert.ok(lines.includes('| Step | umap_data_table.parquet (10.9 MB) | refseq_res.csv (73.1 MB) |'))
    assert.ok(lines.includes('| First column summary | 1.00 s (0.90–1.10 s) | failed in 2 of 2 runs: 2 tab crashed |'))
    assert.ok(lines.includes('| Redraw after a brush | 0.10 s (0.08–0.12 s) | not timed |'))
  })
})

describe('summarise', () => {
  it('gives the median of the runs, then their range', () => {
    assert.equal(summarise([{ ms: 3100 }, { ms: 1200 }, { ms: 2050 }]), '2.05 s (1.20–3.10 s)')
  })

  it('says how many runs failed and how, beside the median of the others', () => {
    assert.equal(
      summarise([{ ms: 1000 }, { failed: 'froze: no answer within 180 s' }, { ms: 3000 }]),
      '2.00 s (1.00–3.00 s) in 2 of 3 runs; 1 froze: no answer within 180 s',
    )
  })

  it('reports a step that failed in every run as failed, with each way it did', () => {
    assert.equal(
      summarise([{ failed: 'tab crashed' }, { failed: 'tab crashed' }, { failed: 'not run: the load froze' }]),
      'failed in 3 of 3 runs: 2 tab crashed; 1 not run: the load froze',
    )
  })

  it('keeps a failure DuckDB worded over several lines, with a pipe, in one table cell', () => {
    assert.equal(
      summarise([{ failed: 'error: No magic bytes\n\nLINE 1: SELECT a | b\n   ^^^' }]),
      'failed in 1 of 1 runs: 1 error: No magic bytes LINE 1: SELECT a \\| b ^^^',
    )
  })

  it('reports one timed run as its time alone', () => {
    assert.equal(summarise([{ ms: 640 }]), '0.64 s')
  })
})
