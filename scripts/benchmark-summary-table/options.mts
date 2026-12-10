/**
 * The benchmark's options (#289), which `benchmark-summary-table.mts`
 * documents, parsed apart from the run so a test can reach them.
 */
import os from 'node:os'
import path from 'node:path'
import { parseArgs } from 'node:util'

/** The defensefinder wiki's tables, by their path in its repository. */
export const TABLES = [
  'public/umap_data_table.parquet',
  'data/refseq_res.csv',
  'data/refseq-esm.parquet',
]

export interface Options {
  /** Runs per file. */
  runs: number
  /** How long one step may take before it is reported frozen, in ms. */
  timeoutMs: number
  /** The tables to run, by their path in the wiki's repository, in `TABLES`' order. */
  tables: string[]
  /** Where the tables are kept, resolved. */
  dataDir: string
  /** Where the report goes, resolved. */
  resultsDir: string
  /** The Chromium to drive, if not the newest Playwright installed. */
  chromium: string | undefined
  /** Whether to show the browser. */
  headed: boolean
  /** Whether to run the playground as last built. */
  noBuild: boolean
}

/**
 * The options `args`, the command line after the script, sets, and the
 * defaults for the others. Throws on an option it cannot take.
 */
export function parseOptions(args: string[]): Options {
  const { values } = parseArgs({
    args,
    options: {
      'runs': { type: 'string', default: '3' },
      'files': { type: 'string' },
      'timeout': { type: 'string', default: '180' },
      'data': { type: 'string', default: path.join(os.homedir(), '.cache', 'gaas', 'summary-table-benchmark') },
      'results': { type: 'string' },
      'chromium': { type: 'string' },
      'headed': { type: 'boolean', default: false },
      'no-build': { type: 'boolean', default: false },
    },
  })

  const runs = Number(values.runs)
  const timeoutMs = Number(values.timeout) * 1000
  if (!Number.isInteger(runs) || runs < 1 || !(timeoutMs > 0))
    throw new Error('--runs takes a whole number from 1, --timeout a number of seconds')
  const wanted = values.files?.split(',').map(name => name.trim())
  const tables = TABLES.filter(table => !wanted || wanted.includes(path.basename(table)))
  if (tables.length === 0)
    throw new Error(`--files names none of ${TABLES.map(table => path.basename(table)).join(', ')}`)
  const dataDir = path.resolve(values.data)
  return {
    runs,
    timeoutMs,
    tables,
    dataDir,
    resultsDir: path.resolve(values.results ?? path.join(dataDir, 'results')),
    chromium: values.chromium,
    headed: values.headed,
    noBuild: values['no-build'],
  }
}
