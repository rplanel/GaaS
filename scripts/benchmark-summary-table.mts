/**
 * Benchmark the summary table on the defensefinder wiki's tables (#289), the
 * largest real tables named so far, in Chromium: per file, the time to the
 * first column summary and to a ready table, the redraw after a brush and
 * after a pick, and a search's time. The results go on #278 and #274, with no
 * thresholds; a step that fails or freezes is reported as such.
 *
 * Run it from the repository root, after `pnpm install`, `pnpm build` and
 * `pnpm dev:prepare`:
 *
 *     pnpm benchmark:summary-table [options]
 *
 * It does, in turn:
 *
 * 1. Downloads the three tables from `mdm-lab/defensefinder-website/wiki` at
 *    `main` on gitlab.pasteur.fr (public, two in LFS) into the data
 *    directory, unless they are there already. They are never committed:
 *    GaaS holds no licence to redistribute them (ADR 0007).
 * 2. Builds the root playground (`nuxt build`), unless `--no-build`.
 * 3. Serves the tables from a stand-in for Supabase Storage
 *    (`benchmark-summary-table/fakeSupabase.mts`), not through the local
 *    Supabase, whose limit is 50 MB a file. The built playground runs
 *    against it with its sign-in redirect off, so no session is needed.
 * 4. Opens `/test/summary-table` on each file `--runs` times, each in a new
 *    page with a new DuckDB, and times each step
 *    (`benchmark-summary-table/browser.mts`, `report.mts` says what each
 *    measures).
 * 5. Prints the report in Markdown, and writes it with the raw runs as JSON
 *    to the results directory.
 *
 * It does not run in CI, and needs no Supabase and no Galaxy.
 *
 * Options:
 *   --runs <n>         Runs per file. Defaults to 3.
 *   --files <names>    Comma-separated file names, to run only those.
 *   --timeout <s>      How long one step may take before it is reported
 *                      frozen. Defaults to 180.
 *   --data <dir>       Where the tables are kept. Defaults to
 *                      ~/.cache/gaas/summary-table-benchmark.
 *   --results <dir>    Where the report goes. Defaults to <data>/results.
 *   --chromium <path>  The Chromium to drive. Defaults to the newest
 *                      ~/.cache/ms-playwright/chromium-*.
 *   --headed           Show the browser.
 *   --no-build         Run the playground as last built.
 *
 * Node 24 strips the types itself: only erasable TypeScript syntax.
 */

import type { ReadableStream as NodeReadableStream } from 'node:stream/web'
import type { FileResult, Setting } from './benchmark-summary-table/report.mts'
import { execFileSync, spawn } from 'node:child_process'
import { createWriteStream, existsSync, readdirSync, statSync } from 'node:fs'
import { mkdir, rename, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { createServer } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { parseArgs } from 'node:util'
import { runOnce } from './benchmark-summary-table/browser.mts'
import { startFakeSupabase } from './benchmark-summary-table/fakeSupabase.mts'
import { reportMarkdown } from './benchmark-summary-table/report.mts'

const ROOT = path.join(import.meta.dirname, '..')

/** The defensefinder wiki's tables, by their path in its repository. */
const TABLES = [
  'public/umap_data_table.parquet',
  'data/refseq_res.csv',
  'data/refseq-esm.parquet',
]

const REPOSITORY = 'https://gitlab.pasteur.fr/api/v4/projects/mdm-lab%2Fdefensefinder-website%2Fwiki/repository/files'

/** The bucket the stand-in Storage holds them in. */
const BUCKET = 'benchmark'

const { values: options } = parseArgs({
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

const runs = Number(options.runs)
const timeoutMs = Number(options.timeout) * 1000
if (!Number.isInteger(runs) || runs < 1 || !(timeoutMs > 0))
  throw new Error('--runs takes a whole number from 1, --timeout a number of seconds')
const wanted = options.files?.split(',').map(name => name.trim())
const tables = TABLES.filter(table => !wanted || wanted.includes(path.basename(table)))
if (tables.length === 0)
  throw new Error(`--files names none of ${TABLES.map(table => path.basename(table)).join(', ')}`)

function say(line: string) {
  process.stderr.write(`${line}\n`)
}

/** Download each table the data directory does not hold yet. */
async function fetchTables(dir: string) {
  await mkdir(dir, { recursive: true })
  for (const table of tables) {
    const file = path.join(dir, path.basename(table))
    if (existsSync(file))
      continue
    say(`Downloading ${table}…`)
    const response = await fetch(`${REPOSITORY}/${encodeURIComponent(table)}/raw?ref=main&lfs=true`)
    if (!response.ok || !response.body)
      throw new Error(`Downloading ${table} failed: ${response.status} ${response.statusText}`)
    // Written aside, then renamed: an interrupted download is no table.
    await pipeline(Readable.fromWeb(response.body as NodeReadableStream<Uint8Array>), createWriteStream(`${file}.part`))
    await rename(`${file}.part`, file)
  }
}

/** Run `command` from the repository root, inheriting the output, and wait for it. */
function run(command: string, args: string[], env: NodeJS.ProcessEnv) {
  return new Promise<void>((resolve, reject) => {
    const child = spawn(command, args, { cwd: ROOT, env, stdio: ['ignore', process.stderr, process.stderr] })
    child.on('error', reject)
    child.on('exit', code => code === 0 ? resolve() : reject(new Error(`${command} ${args.join(' ')} exited ${code}`)))
  })
}

/** A free local port. */
function freePort() {
  return new Promise<number>((resolve, reject) => {
    const server = createServer()
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      server.close(() => typeof address === 'object' && address ? resolve(address.port) : reject(new Error('no port')))
    })
  })
}

/** The playground's environment: Supabase is the stand-in, and the summary-table page needs no session. */
function playgroundEnv(supabaseUrl: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    SUPABASE_URL: supabaseUrl,
    SUPABASE_KEY: 'benchmark',
    NUXT_PUBLIC_SUPABASE_URL: supabaseUrl,
    NUXT_PUBLIC_SUPABASE_KEY: 'benchmark',
    // The sign-in redirect is set up at build time, but its exclusions are read
    // at run time: this replaces them with the one page the benchmark opens.
    NUXT_PUBLIC_SUPABASE_REDIRECT_OPTIONS_EXCLUDE: '["/test/summary-table"]',
    // Nothing listens on port 1: the server's database calls fail at once.
    GALAXY_DRIZZLE_DATABASE_URL: 'postgresql://postgres:postgres@127.0.0.1:1/postgres',
  }
}

/** Start the built playground on `port`, and wait until it answers. */
async function startPlayground(port: number, env: NodeJS.ProcessEnv) {
  const server = spawn(process.execPath, [path.join(ROOT, 'playground/.output/server/index.mjs')], {
    cwd: ROOT,
    env: { ...env, PORT: String(port), HOST: '127.0.0.1', NITRO_HOST: '127.0.0.1', NITRO_PORT: String(port) },
    stdio: ['ignore', 'ignore', 'pipe'],
  })
  let errors = ''
  server.stderr.on('data', (chunk: Uint8Array) => {
    errors = (errors + new TextDecoder().decode(chunk)).slice(-4000)
  })
  const url = `http://127.0.0.1:${port}`
  const deadline = Date.now() + 60_000
  while (Date.now() < deadline) {
    if (server.exitCode !== null)
      throw new Error(`The playground exited ${server.exitCode}:\n${errors}`)
    const answered = await fetch(`${url}/test/summary-table`).then(response => response.ok, () => false)
    if (answered)
      return { url, stop: () => server.kill() }
    await new Promise(resolve => setTimeout(resolve, 250))
  }
  server.kill()
  throw new Error(`The playground did not answer within 60 s:\n${errors}`)
}

/** The newest Chromium Playwright installed. */
function defaultChromium() {
  const cache = path.join(os.homedir(), '.cache', 'ms-playwright')
  const newest = readdirSync(cache)
    .filter(dir => /^chromium-\d+$/.test(dir))
    .sort((a, b) => Number(b.split('-')[1]) - Number(a.split('-')[1]))[0]
  if (!newest)
    throw new Error(`No Chromium in ${cache}: install one with \`pnpm --filter @gaas/ui exec playwright-core install chromium\`, or pass --chromium`)
  return path.join(cache, newest, 'chrome-linux64', 'chrome')
}

function machine() {
  const cpus = os.cpus()
  return `${os.type()} ${os.release()}, ${cpus.length} × ${cpus[0]?.model.trim() ?? 'unknown CPU'}, ${(os.totalmem() / 1e9).toFixed(1)} GB`
}

async function main() {
  const dataDir = path.resolve(options.data)
  const resultsDir = path.resolve(options.results ?? path.join(dataDir, 'results'))
  await fetchTables(dataDir)
  const files = Object.fromEntries(tables.map(table => [path.basename(table), path.join(dataDir, path.basename(table))]))

  /** What was started, stopped in reverse order whatever happens. */
  const stops: (() => unknown)[] = []
  try {
    const supabase = await startFakeSupabase({ bucket: BUCKET, files })
    stops.push(() => supabase.close())
    const env = playgroundEnv(supabase.url)
    if (!options['no-build']) {
      say('Building the playground…')
      await run('pnpm', ['--filter', 'gaas-playground', 'build'], env)
    }
    const playground = await startPlayground(await freePort(), env)
    stops.push(playground.stop)

    // playwright-core is @gaas/ui's devDependency, not the root's.
    const { chromium } = createRequire(path.join(ROOT, 'packages/ui/package.json'))('playwright-core') as typeof import('playwright-core')
    const browser = await chromium.launch({ executablePath: options.chromium ?? defaultChromium(), headless: !options.headed })
    stops.push(() => browser.close())

    const results: FileResult[] = []
    for (const [file, local] of Object.entries(files)) {
      const result: FileResult = { file, bytes: statSync(local).size, runs: [] }
      results.push(result)
      const url = `${playground.url}/test/summary-table?bucket=${BUCKET}&path=${encodeURIComponent(file)}`
      for (let n = 1; n <= runs; n++) {
        const outcomes = await runOnce({ browser, url, timeoutMs })
        result.runs.push(outcomes)
        say(`${file}, run ${n} of ${runs}: ${JSON.stringify(outcomes)}`)
      }
    }
    const setting: Setting = {
      date: new Date().toISOString().slice(0, 10),
      commit: execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim(),
      machine: machine(),
      browser: `Chromium ${browser.version()}, ${options.headed ? 'headed' : 'headless'}`,
      runs,
    }
    const report = reportMarkdown(setting, results)
    await mkdir(resultsDir, { recursive: true })
    const stamp = new Date().toISOString().replaceAll(':', '-').slice(0, 19)
    await writeFile(path.join(resultsDir, `${stamp}.md`), report)
    await writeFile(path.join(resultsDir, `${stamp}.json`), `${JSON.stringify({ setting, results }, null, 2)}\n`)
    process.stdout.write(report)
    say(`Written to ${resultsDir}/${stamp}.{md,json}`)
  }
  finally {
    for (const stop of stops.reverse())
      await Promise.resolve(stop()).catch(() => {})
  }
}

await main()
