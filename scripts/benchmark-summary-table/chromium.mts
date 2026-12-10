/**
 * Which Chromium the benchmark launches. playwright-core expects one build
 * (`chromium.executablePath()`), which `playwright-core install chromium`
 * installs; a machine often holds a newer or older one in the same cache
 * folder instead, which works as well.
 */
import path from 'node:path'

/** The folder of one Chromium build in Playwright's cache, `chromium-<revision>`. */
const BUILD = /^chromium-(\d+)$/

export interface ChromiumOptions {
  /** The path `--chromium` gave, if any. */
  given: string | undefined
  /** The path playwright-core expects (`chromium.executablePath()`). */
  expected: string
  exists: (file: string) => boolean
  /** The entries of a folder; it may throw when the folder does not exist. */
  list: (dir: string) => string[]
}

/**
 * The Chromium to launch: `given`; else the one playwright-core expects, if it
 * is installed; else the newest build in the same cache folder, laid out as the
 * expected one is (so the platform's layout and `PLAYWRIGHT_BROWSERS_PATH`
 * follow). Throws how to install one when there is none.
 */
export function chromiumPath({ given, expected, exists, list }: ChromiumOptions): string {
  if (given)
    return given
  if (exists(expected))
    return expected
  const parts = expected.split(path.sep)
  const build = parts.findLastIndex(part => BUILD.test(part))
  const cache = build > 0 ? parts.slice(0, build).join(path.sep) : path.dirname(expected)
  const inside = parts.slice(build + 1)
  let entries: string[] = []
  try {
    entries = list(cache)
  }
  catch {}
  const newest = entries
    .filter(entry => BUILD.test(entry))
    .sort((a, b) => Number(BUILD.exec(b)![1]) - Number(BUILD.exec(a)![1]))
    .map(entry => path.join(cache, entry, ...inside))
    .find(exists)
  if (build > 0 && newest)
    return newest
  throw new Error(`No Chromium in ${cache}: install one with \`pnpm --filter @gaas/ui exec playwright-core install chromium\`, or pass --chromium`)
}
