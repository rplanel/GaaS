/**
 * The benchmark's results, as posted on #278 and #274: per file and per
 * step, the median of the runs and their range, and every run that failed
 * or froze, said as such (#289). No thresholds.
 */

/**
 * How one step of one run ended: timed, with how many queries the page
 * posted DuckDB meanwhile when they could be counted, or failed with what
 * happened.
 */
export type Outcome = { ms: number, queries?: number } | { failed: string }

/** The steps of a run, in order, and what each one times. */
export const STEPS = [
  { key: 'firstSummary', title: 'First column summary', measures: 'from the start of the page load to the first column summary drawn' },
  { key: 'ready', title: 'Table ready', measures: 'from the start of the page load until every column summary and the rows are drawn and DuckDB is idle' },
  { key: 'brushReady', title: 'Hover before a brush', measures: 'from the pointer entering a histogram, which has Mosaic pre-aggregate for a brush, until DuckDB is idle' },
  { key: 'brush', title: 'Redraw after a brush', measures: 'from the pointer pressed on that histogram, dragged over 35% of its width and released, until every summary and the rows are redrawn and the range inputs show what the brush keeps' },
  { key: 'pick', title: 'Redraw after a pick', measures: 'from Enter pressed on the most frequent value of the first column of categories (a click, from the keyboard), filters cleared, until every summary and the rows are redrawn' },
  { key: 'scrollAfterPick', title: 'Scroll sideways after a pick', measures: 'from the rows scrolled to their last column, the pick still set, until every column summary that came into view is redrawn and DuckDB is idle' },
  { key: 'search', title: 'Search', measures: 'from the first query the search box sends (after its 250 ms pause for typing), filters cleared, until every summary and the rows are redrawn' },
] as const

export type StepKey = typeof STEPS[number]['key']

/** One file's runs: how each step ended in each. */
export interface FileResult {
  file: string
  bytes: number
  runs: Partial<Record<StepKey, Outcome>>[]
}

/** Where and how the benchmark ran. */
export interface Setting {
  date: string
  commit: string
  machine: string
  browser: string
  runs: number
}

/** The report in Markdown: the setting, then one row per step and one column per file. */
export function reportMarkdown(setting: Setting, files: FileResult[]): string {
  const header = `| Step | ${files.map(file => `${file.file} (${megabytes(file.bytes)})`).join(' | ')} |`
  const rows = STEPS.map(step => `| ${step.title} | ${files.map((file) => {
    const outcomes = file.runs.flatMap(run => run[step.key] ? [run[step.key]!] : [])
    return outcomes.length ? summarise(outcomes) : 'not timed'
  }).join(' | ')} |`)
  return [
    `Summary table benchmark, ${setting.date}, at ${setting.commit}.`,
    '',
    `- Machine: ${setting.machine}`,
    `- Browser: ${setting.browser}`,
    `- ${setting.runs} runs per file, each in a new page with a new DuckDB. A cell is the median, then the range.`,
    '- The files are served from the same machine, so no time is spent on a network: a Parquet file\'s range reads would take longer from Storage.',
    '',
    header,
    `|---|${files.map(() => '---|').join('')}`,
    ...rows,
    '',
    ...STEPS.map(step => `- **${step.title}**: ${step.measures}.`),
    '',
  ].join('\n')
}

function megabytes(bytes: number) {
  return `${(bytes / 1e6).toFixed(1)} MB`
}

/** The median of the timed runs of one step, then their range. */
export function summarise(outcomes: Outcome[]): string {
  const timed = outcomes.flatMap(outcome => 'ms' in outcome ? [outcome.ms] : []).sort((a, b) => a - b)
  const failures = new Map<string, number>()
  for (const outcome of outcomes) {
    if ('failed' in outcome)
      failures.set(outcome.failed, (failures.get(outcome.failed) ?? 0) + 1)
  }
  // On one line and with no bare pipe: it goes in a Markdown table's cell.
  const how = [...failures]
    .map(([failed, count]) => `${count} ${failed.replace(/\s+/g, ' ').replaceAll('|', '\\|')}`)
    .join('; ')
  if (timed.length === 0)
    return `failed in ${outcomes.length} of ${outcomes.length} runs: ${how}`
  const middle = Math.floor(timed.length / 2)
  const median = timed.length % 2 ? timed[middle]! : (timed[middle - 1]! + timed[middle]!) / 2
  const range = timed.length > 1 ? ` (${seconds(timed[0]!)}–${seconds(timed[timed.length - 1]!)} s)` : ''
  const time = `${seconds(median)} s${range}${queriesOf(outcomes)}`
  return failures.size ? `${time} in ${timed.length} of ${outcomes.length} runs; ${how}` : time
}

/**
 * The range of DuckDB queries the timed runs sent, after a comma; nothing
 * when a timed run's could not be counted.
 */
function queriesOf(outcomes: Outcome[]) {
  const counts: number[] = []
  for (const outcome of outcomes) {
    if (!('ms' in outcome))
      continue
    if (outcome.queries === undefined)
      return ''
    counts.push(outcome.queries)
  }
  const fewest = Math.min(...counts)
  const most = Math.max(...counts)
  return `, ${fewest === most ? fewest : `${fewest}–${most}`} ${most === 1 ? 'query' : 'queries'}`
}

function seconds(ms: number) {
  return (ms / 1000).toFixed(2)
}
