import assert from 'node:assert/strict'
import path from 'node:path'
import { describe, it } from 'node:test'
import { chromiumPath } from './chromium.mts'

const cache = path.join(path.sep, 'home', 'someone', '.cache', 'ms-playwright')
const expected = path.join(cache, 'chromium-1228', 'chrome-linux64', 'chrome')

/** A cache holding `files`, each a path. */
function machine(files: string[]) {
  return {
    exists: (file: string) => files.includes(file),
    list: (dir: string) => {
      const inside = files.filter(file => file.startsWith(dir + path.sep))
      if (inside.length === 0)
        throw Object.assign(new Error(`ENOENT: no such file or directory, scandir '${dir}'`), { code: 'ENOENT' })
      return [...new Set(inside.map(file => file.slice(dir.length + 1).split(path.sep)[0]!))]
    },
  }
}

describe('chromiumPath', () => {
  it('launches the Chromium --chromium names, whatever is installed', () => {
    assert.equal(chromiumPath({ given: '/opt/chrome', expected, ...machine([]) }), '/opt/chrome')
  })

  it('launches the Chromium playwright-core expects when it is installed', () => {
    const newer = path.join(cache, 'chromium-1300', 'chrome-linux64', 'chrome')
    assert.equal(chromiumPath({ given: undefined, expected, ...machine([expected, newer]) }), expected)
  })

  it('falls back to the newest build in the same cache, laid out as the expected one', () => {
    const older = path.join(cache, 'chromium-1243', 'chrome-linux64', 'chrome')
    const newer = path.join(cache, 'chromium-1248', 'chrome-linux64', 'chrome')
    const shell = path.join(cache, 'chromium_headless_shell-1250', 'chrome-linux64', 'chrome')
    assert.equal(chromiumPath({ given: undefined, expected, ...machine([older, newer, shell]) }), newer)
  })

  it('follows the expected layout of another platform', () => {
    const mac = path.join(path.sep, 'Users', 'someone', 'Library', 'Caches', 'ms-playwright')
    const macExpected = path.join(mac, 'chromium-1228', 'chrome-mac-arm64', 'Chromium.app', 'Contents', 'MacOS', 'Chromium')
    const installed = path.join(mac, 'chromium-1248', 'chrome-mac-arm64', 'Chromium.app', 'Contents', 'MacOS', 'Chromium')
    assert.equal(chromiumPath({ given: undefined, expected: macExpected, ...machine([installed]) }), installed)
  })

  it('skips a build whose browser is not where the layout says', () => {
    const broken = path.join(cache, 'chromium-1300', 'chrome-linux', 'chrome')
    const good = path.join(cache, 'chromium-1248', 'chrome-linux64', 'chrome')
    assert.equal(chromiumPath({ given: undefined, expected, ...machine([broken, good]) }), good)
  })

  it('says how to install one when the cache folder does not exist', () => {
    assert.throws(
      () => chromiumPath({ given: undefined, expected, ...machine([]) }),
      /No Chromium in .*ms-playwright: install one with `pnpm --filter @gaas\/ui exec playwright-core install chromium`, or pass --chromium/,
    )
  })
})
