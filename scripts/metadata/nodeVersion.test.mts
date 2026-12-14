/**
 * The Node versions GaaS states, against the range Nuxt declares in its
 * `engines.node`. `.node-version` had fallen below Nuxt's floor and
 * `codemeta.json` still said "Node.js 20+", and every check stayed green
 * (!323 R6). The installation page asked for Node 18 (#321), and putting that
 * back in it or in the root README passed every check too (!323 R13).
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
 * The range a prerequisite line states in words, as the root README and the
 * installation page write it: "22.22.3 or a later 22.x" is `^22.22.3`,
 * "26 or later" is `>=26.0.0`. The words around those clauses may change,
 * and "Nuxt 4.6" is skipped, but any other number left on the line throws,
 * so "18.0 or later (20.x recommended)" or "22.22.3+" fails rather than
 * passing half read.
 */
function rangeInWords(line: string): string {
  const version = String.raw`(\d+(?:\.\d+){0,2})`
  const rest = line.replace(/\bNuxt \d+(?:\.\d+)*/g, '')
  const clause = new RegExp(String.raw`\b${version} or (?:a later (\d+)\.x|later)\b`, 'g')
  const comparators: string[] = []
  for (const [, floor, major] of rest.matchAll(clause)) {
    if (major !== undefined && major !== floor!.split('.')[0])
      throw new Error(`cannot read "${floor} or a later ${major}.x": the later versions must share ${floor}'s major`)
    comparators.push(`${major === undefined ? '>=' : '^'}${floor}`)
  }
  const unread = rest.replace(clause, '').match(/\d+(?:\.[\dx]+)*\+?/g)
  if (unread)
    throw new Error(`cannot read ${unread.map(text => `"${text}"`).join(', ')}: write each version as "a.b.c or a later a.x" or "a or later"`)
  if (comparators.length === 0)
    throw new Error('no version on the line')
  return comparators.join(' || ')
}

/** The one list item naming Node.js under a document's Prerequisites heading. */
function nodePrerequisite(path: string): string {
  const text = read(path)
  const heading = /^#+\s+Prerequisites\s*$/m.exec(text)
  assert.ok(heading, `a Prerequisites heading in ${path}`)
  const after = text.slice(heading.index + heading[0].length)
  const next = after.search(/^#+\s/m)
  const section = next === -1 ? after : after.slice(0, next)
  const lines = section.split('\n').filter(line => /^\s*[-*]\s/.test(line) && /\bNode\.js\b/.test(line))
  assert.equal(lines.length, 1, `one Node.js item under ${path}'s Prerequisites: ${JSON.stringify(lines)}`)
  return lines[0]!.trim()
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

  it('reads a range in words', () => {
    assert.equal(
      normalised(rangeInWords('- **Node.js** 22.22.3 or a later 22.x, 24.15 or a later 24.x, or 26 or later (the range Nuxt 4.6 requires)')),
      '^22.22.3 || ^24.15.0 || >=26.0.0',
    )
    assert.equal(normalised(rangeInWords('Node.js 20 or later, as you like it')), '>=20.0.0')
  })

  it('refuses words it cannot read', () => {
    assert.throws(() => rangeInWords('Node.js 18.0 or later (20.x recommended)'), /cannot read "20.x"/)
    assert.throws(() => rangeInWords('Node.js 22.22.3+ or 24.15+'), /cannot read "22.22.3\+", "24.15\+"/)
    assert.throws(() => rangeInWords('Node.js 22.22.3 or a later 24.x'), /share 22.22.3's major/)
    assert.throws(() => rangeInWords('Node.js, the range Nuxt 4.6 requires'), /no version/)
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

  for (const path of ['README.md', 'docs/content/1.get-started/2.installation.md']) {
    it(`${path}'s Node prerequisite states the same range`, () => {
      const line = nodePrerequisite(path)
      let stated: string
      try {
        stated = normalised(rangeInWords(line))
      }
      catch (error) {
        assert.fail(`${path} says "${line}", not Nuxt's engines.node ${nuxtEngines}: ${(error as Error).message}`)
      }
      assert.equal(stated, normalised(nuxtEngines), `${path} says "${line}", not Nuxt's engines.node ${nuxtEngines}`)
    })
  }
})
