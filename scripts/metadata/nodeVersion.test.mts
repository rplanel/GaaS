/**
 * The Node versions GaaS states, against the range Nuxt declares in its
 * `engines.node`. `.node-version` had fallen below Nuxt's floor and
 * `codemeta.json` still said "Node.js 20+", and every check stayed green
 * (!323 R6).
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { describe, it } from 'node:test'

const ROOT = join(import.meta.dirname, '..', '..')

function read(path: string): string {
  return readFileSync(join(ROOT, path), 'utf8')
}

type Version = [number, number, number]

/** One comparator of a range: `^a.b.c` or `>=a.b.c`. */
interface Comparator {
  operator: '^' | '>='
  version: Version
}

/**
 * The shape Nuxt writes, `^a.b.c || ^x.y.z || >=n.0.0`, with missing minor
 * and patch read as 0. Any other comparator throws, so a range this test
 * cannot read fails it rather than passing unread.
 */
function parseRange(range: string): Comparator[] {
  return range.split('||').map((part) => {
    const match = /^(\^|>=)(\d+)(?:\.(\d+))?(?:\.(\d+))?$/.exec(part.trim())
    if (!match)
      throw new Error(`cannot read "${part.trim()}" in the range "${range}": only ^a.b.c and >=a.b.c`)
    return {
      operator: match[1] as Comparator['operator'],
      version: [Number(match[2]), Number(match[3] ?? 0), Number(match[4] ?? 0)],
    }
  })
}

function parseVersion(version: string): Version {
  const match = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(version.trim())
  assert.ok(match, `"${version.trim()}" is a full version, major.minor.patch`)
  return [Number(match[1]), Number(match[2]), Number(match[3])]
}

function compare(a: Version, b: Version): number {
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2]
}

function satisfies(version: string, range: string): boolean {
  const own = parseVersion(version)
  return parseRange(range).some(({ operator, version: floor }) => {
    if (compare(own, floor) < 0)
      return false
    if (operator === '>=')
      return true
    // ^0.b.c stays within 0.b, ^a.b.c (a > 0) within a
    return floor[0] === 0 ? own[0] === 0 && own[1] === floor[1] : own[0] === floor[0]
  })
}

/** A range written with full versions, so `>=26` and `>=26.0.0` compare equal. */
function normalised(range: string): string {
  return parseRange(range).map(({ operator, version }) => `${operator}${version.join('.')}`).join(' || ')
}

/**
 * Nuxt's `engines.node`, as installed for every workspace project that
 * depends on Nuxt. They share one catalog entry, so they must agree.
 */
const nuxtEngines: string = (() => {
  const workspace = read('pnpm-workspace.yaml')
  const list = workspace.split(/^packages:\n/m)[1]?.split(/^\S/m)[0] ?? ''
  const ranges = new Set<string>()
  for (const [, dir] of list.matchAll(/^\s+-\s+(\S+)\s*$/gm)) {
    const manifest = JSON.parse(read(join(dir!, 'package.json')))
    const declares = ['dependencies', 'devDependencies', 'peerDependencies'].some(field => manifest[field]?.nuxt)
    if (!declares)
      continue
    const nuxt = createRequire(join(ROOT, dir!, 'package.json'))('nuxt/package.json')
    ranges.add(nuxt.engines.node)
  }
  assert.equal(ranges.size, 1, `one engines.node across the workspace's Nuxt installs: ${[...ranges].join(', ')}`)
  return [...ranges][0]!
})()

describe('the range reader', () => {
  it('reads Nuxt\'s shape', () => {
    const range = '^22.22.3 || ^24.15.0 || >=26.0.0'
    assert.equal(satisfies('24.18.0', range), true)
    assert.equal(satisfies('24.12.0', range), false)
    assert.equal(satisfies('22.22.3', range), true)
    assert.equal(satisfies('23.0.0', range), false)
    assert.equal(satisfies('26.0.0', range), true)
    assert.equal(satisfies('20.19.0', range), false)
  })

  it('refuses a comparator it cannot read', () => {
    assert.throws(() => parseRange('20.x'), /cannot read/)
    assert.throws(() => parseRange('>=20 <23'), /cannot read/)
  })
})

describe(`the Node versions GaaS states are within Nuxt's ${nuxtEngines}`, () => {
  it('.node-version', () => {
    const version = read('.node-version').trim()
    assert.ok(satisfies(version, nuxtEngines), `.node-version ${version} is outside Nuxt's engines.node ${nuxtEngines}`)
  })

  it('codemeta.json\'s Node requirement states the same range', () => {
    const requirements: string[] = JSON.parse(read('codemeta.json')).softwareRequirements
    const node = requirements.filter(requirement => requirement.startsWith('Node.js '))
    assert.equal(node.length, 1, `one "Node.js <range>" in codemeta.json's softwareRequirements: ${JSON.stringify(requirements)}`)
    const stated = node[0]!.slice('Node.js '.length)
    let normalisedStated: string
    try {
      normalisedStated = normalised(stated)
    }
    catch (error) {
      assert.fail(`codemeta.json says "${node[0]}", not Nuxt's engines.node ${nuxtEngines}: ${(error as Error).message}`)
    }
    assert.equal(normalisedStated, normalised(nuxtEngines), `codemeta.json says "${node[0]}", not Nuxt's engines.node ${nuxtEngines}`)
  })
})
