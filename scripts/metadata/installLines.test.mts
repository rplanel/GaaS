/**
 * Every install line of a published GaaS package, in the READMEs and the docs
 * site's pages, names the npm dist-tag its version publishes to. While the
 * packages are betas, npm's `latest` tag still points at old alpha builds, so
 * `pnpm add @gaas/ui` installs one of those (#321). Dropping `@beta` from the
 * root README's install line passed every check (!323 R7).
 *
 * blendtype's README install block is written by automd
 * (`<!-- automd:pm-install version="beta" -->`): change the tag there and
 * run `pnpm exec automd` in `packages/blendtype`.
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it } from 'node:test'

const ROOT = join(import.meta.dirname, '..', '..')

/** The tracked files a reader installs from. */
const FILES = execFileSync('git', [
  'ls-files',
  '--',
  'README.md',
  ':(glob)packages/*/README.md',
  'docs/README.md',
  'playground/README.md',
  ':(glob)docs/content/**/*.md',
], { cwd: ROOT, encoding: 'utf8' }).split('\n').filter(Boolean)

/** Each published package, with the dist-tag its version goes to. */
const PUBLISHED: Map<string, { version: string, tag: string | undefined }> = new Map(
  readdirSync(join(ROOT, 'packages'), { withFileTypes: true })
    .filter(entry => entry.isDirectory())
    .flatMap((entry) => {
      try {
        return [JSON.parse(readFileSync(join(ROOT, 'packages', entry.name, 'package.json'), 'utf8'))]
      }
      catch {
        return [] // gaas-cli is a Python project
      }
    })
    .filter(manifest => !manifest.private)
    .map(manifest => [manifest.name, { version: manifest.version, tag: distTag(manifest.version) }]),
)

/**
 * The dist-tag a version publishes to: the prerelease identifier
 * (`0.0.4-beta.9` → `beta`), or none for a stable version, which goes to
 * `latest`.
 */
function distTag(version: string): string | undefined {
  return /^\d+\.\d+\.\d+-([0-9A-Z-]+)/i.exec(version)?.[1]
}

/** The commands that install an npm package, followed by their arguments. */
const INSTALL = /\b(?:pnpm (?:add|install|i)|npm (?:install|i)|yarn add|bun (?:add|install|i)|deno (?:add|install)|npx nypm (?:add|install|i)|npx nuxi(?:@\S+)? module add|nuxi module add|nuxt module add)\b([^`;&|\n]*)/g

/** A package argument, split into its name and the spec after its `@` (deno's `npm:` prefix dropped). */
function splitSpec(argument: string): { name: string, spec: string | undefined } {
  argument = argument.replace(/^npm:/, '')
  const at = argument.indexOf('@', argument.startsWith('@') ? 1 : 0)
  return at === -1 ? { name: argument, spec: undefined } : { name: argument.slice(0, at), spec: argument.slice(at + 1) }
}

interface InstallLine {
  where: string
  name: string
  spec: string | undefined
}

const installLines: InstallLine[] = FILES.flatMap(file =>
  readFileSync(join(ROOT, file), 'utf8').split('\n').flatMap((line, index) =>
    [...line.matchAll(INSTALL)].flatMap(([, args]) =>
      args!.trim().split(/\s+/).filter(argument => argument && !argument.startsWith('-')).map(splitSpec).filter(({ name }) => PUBLISHED.has(name)).map(({ name, spec }) => ({ where: `${file}:${index + 1}`, name, spec })),
    ),
  ),
)

describe('install lines name the dist-tag of each published package', () => {
  it('finds the published packages and their install lines', () => {
    assert.deepEqual([...PUBLISHED.keys()].sort(), ['@gaas/ui', 'blendtype', 'nuxt-galaxy'])
    for (const name of PUBLISHED.keys())
      assert.ok(installLines.some(line => line.name === name), `an install line of ${name} in ${FILES.length} files`)
  })

  it('with the tag the package\'s version publishes to', () => {
    const wrong = installLines.flatMap(({ where, name, spec }) => {
      const { version, tag } = PUBLISHED.get(name)!
      if (tag !== undefined) {
        return spec === tag ? [] : [`${where}: ${name}${spec ? `@${spec}` : ''} should be ${name}@${tag} (version ${version})`]
      }
      // A stable version publishes to latest: no tag, `@latest`, or a version range
      return spec === undefined || spec === 'latest' || /^[\^~]?\d/.test(spec) ? [] : [`${where}: ${name}@${spec} should have no tag (version ${version})`]
    })
    assert.deepEqual(wrong, [])
  })
})
