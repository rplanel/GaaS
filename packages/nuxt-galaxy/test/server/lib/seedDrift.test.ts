import { readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { is } from 'drizzle-orm'
import { getTableConfig, PgDialect, PgTable } from 'drizzle-orm/pg-core'
import { describe, expect, it, vi } from 'vitest'

const mockLog = vi.hoisted(() => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
}))

vi.mock('evlog', () => ({
  log: mockLog,
  getEnvironment: vi.fn(() => ({ service: 'nuxt-galaxy' })),
}))

vi.mock('postgres', () => ({
  default: vi.fn(() => ({
    end: vi.fn(),
  })),
}))

const { validateSeedConfig } = await import('../../../src/runtime/server/lib/seed')

/**
 * The chain the #174 review left ungoverned: the policies check permissions
 * nobody seeds, and the docs copy the seed by hand (#178). Each copy drifts
 * on its own, so one test reads all three and fails naming what moved:
 * the permission, the role, or the page that copied the seed.
 *
 * No database: the policies are read from the drizzle schema — every `.ts`
 * file under `src/runtime/server/db/schema/`, as the issue's probe did, not
 * only the two directories `drizzle.config.ts` names, so `auth/` and
 * `storage/` policies are read too — by rendering every policy's `using`
 * and `withCheck` and collecting the arguments of
 * `galaxy_rbac.authorize('…')`, exactly as the generated SQL carries them.
 * An `authorize(…)` call this test cannot parse fails it, so a new spelling
 * of the call never passes silently.
 *
 * Limits, accepted (#178):
 *
 * - The drizzle schema does not hold every live policy. The missing one,
 *   storage.objects' "Users can view analysis files linked to their
 *   datasets", exists only in migration `20260722205417_...`. It calls no
 *   `authorize()`, so the check holds; a policy that does call `authorize()`
 *   and lives only in a hand-written migration would escape it. #173 made
 *   the same trade: it reads SQL text, not the database.
 * - Prose that names permissions (the RBAC page's list and table, the db
 *   README) is not checked: matching sentences is brittle.
 * - The RBAC page's Customizing variant gives `admin` two permissions on
 *   purpose (the #174 review agreed), so it is validated against the seed
 *   schema but never compared with the example seed.
 */

/** The permissions the policies check, read off the drizzle schema. */
async function policiesCheckedPermissions(): Promise<Set<string>> {
  const checked = new Set<string>()
  const dialect = new PgDialect()

  for (const table of await schemaTables()) {
    for (const policy of getTableConfig(table).policies) {
      for (const fragment of [policy.using, policy.withCheck]) {
        if (!fragment) {
          continue
        }
        // `authorize('…')` renders with its argument inline, as
        // `galaxy_rbac.authorize('workflows.insert')`; a fragment that
        // carried it as a parameter would render `authorize($1)` instead.
        const { sql, params } = dialect.sqlToQuery(fragment)
        const calls = sql.match(/galaxy_rbac\.authorize\(/g) ?? []
        const arguments_ = sql.matchAll(/galaxy_rbac\.authorize\((?:'([^']*)'(?:::[\w.]+)?|\$(\d+))\)/g)
        let parsed = 0
        for (const match of arguments_) {
          parsed++
          const inline = match[1]
          if (inline !== undefined) {
            checked.add(inline)
            continue
          }
          const param = match[2]
          if (param !== undefined) {
            checked.add(String(params[Number(param) - 1]))
          }
        }
        if (parsed < calls.length) {
          throw new Error(`a policy checks a permission through an authorize call this test cannot parse: ${sql}`)
        }
      }
    }
  }

  return checked
}

/** Every exported `PgTable` in the drizzle schema directory. */
async function schemaTables(): Promise<PgTable[]> {
  const root = fileURLToPath(new URL('../../../src/runtime/server/db/schema', import.meta.url))
  const tables = new Map<string, PgTable>()

  for (const file of readdirSync(root, { recursive: true })) {
    if (!String(file).endsWith('.ts')) {
      continue
    }
    const module = await import(pathToFileURL(`${root}/${file}`).href)
    for (const value of Object.values(module)) {
      if (is(value, PgTable)) {
        const { name, schema } = getTableConfig(value)
        tables.set(`${schema}.${name}`, value)
      }
    }
  }

  return [...tables.values()]
}

/**
 * The example seed as written, header keys aside: compared raw, because
 * `validateSeedConfig` strips keys the schema does not know, and the docs'
 * copies are compared as written too.
 */
function readExampleSeed(): Record<string, unknown> {
  return stripHeaderKeys(JSON.parse(readFileSync(
    fileURLToPath(new URL('../../../src/runtime/server/db/seed.example.json', import.meta.url)),
    'utf8',
  )))
}

/** `$schema`, `title` and `description` are ignored: the copies carry different ones. */
function stripHeaderKeys(seed: Record<string, unknown>) {
  const { $schema, title, description, ...rest } = seed
  return rest
}

/**
 * A docs code block may carry line highlighting after its label, as
 * `2.code-blocks.md` teaches: `[seed.json]{12-13}` is the same block as
 * `[seed.json]`.
 */
const seedBlockPattern = /```json \[seed\.json\][^\n]*\n([\s\S]*?)```/g

/** Every `[seed.json]` block of a markdown page, parsed. */
function readSeedBlocks(markdown: string) {
  return [...markdown.matchAll(seedBlockPattern)]
    // A capture that matched nothing parses the empty string and fails,
    // rather than skipping a block no reader can see.
    .map(match => JSON.parse(match[1] ?? ''))
}

function readDocsPage(page: string) {
  return readFileSync(fileURLToPath(new URL(`../../../../../docs/content/3.packages/2.nuxt-galaxy/${page}`, import.meta.url)), 'utf8')
}

describe('the example seed and the docs copies match the policies', () => {
  const rawSeed = readExampleSeed()
  const seed = validateSeedConfig(rawSeed)

  it('gives admin exactly the permissions the policies check, and no other role an entry', async () => {
    const checked = await policiesCheckedPermissions()

    for (const { roleName } of seed.rolePermissions) {
      expect(roleName, 'the example seed gives a role other than admin an entry').toBe('admin')
    }

    // Every admin entry, not just the first: the seed CLI inserts each one,
    // so a permission can hide in a second entry the first alone misses.
    const seeded = new Set<string>(seed.rolePermissions.filter(rp => rp.roleName === 'admin').flatMap(rp => rp.permissions))
    const drift = [
      ...[...seeded].filter(p => !checked.has(p)).map(p => `${p} is seeded but no policy checks it`),
      ...[...checked].filter(p => !seeded.has(p)).map(p => `${p} is checked by a policy but not seeded`),
    ]
    expect(drift, 'the example seed and the policies have drifted apart').toEqual([])
  })

  it('copies the example seed on the CLI tools and Database pages', () => {
    for (const page of ['7.cli-tools.md', '4.database.md']) {
      const blocks = readSeedBlocks(readDocsPage(page))
      expect(blocks.length, `${page} shows no [seed.json] block`).toBeGreaterThan(0)

      for (const block of blocks) {
        expect(
          stripHeaderKeys(block),
          `${page}'s [seed.json] block has drifted from seed.example.json`,
        ).toEqual(rawSeed)
      }
    }
  })

  it('shows seed blocks that all pass validateSeedConfig, the RBAC page\'s Customizing variant included', () => {
    expect(readSeedBlocks(readDocsPage('5.rbac.md')).length, '5.rbac.md shows no [seed.json] block').toBeGreaterThan(0)

    // Every `[seed.json]` block in the docs, on any page: a block moved to a
    // new page or added on one keeps nothing from validating it.
    const content = fileURLToPath(new URL('../../../../../docs/content', import.meta.url))
    const blocks: Array<[page: string, block: unknown]> = []
    for (const file of readdirSync(content, { recursive: true })) {
      if (!String(file).endsWith('.md')) {
        continue
      }
      for (const block of readSeedBlocks(readFileSync(`${content}/${file}`, 'utf8'))) {
        blocks.push([String(file), block])
      }
    }
    expect(blocks.length, 'the docs show no [seed.json] block at all').toBeGreaterThan(0)

    for (const [page, block] of blocks) {
      expect(() => validateSeedConfig(block), `${page}'s [seed.json] block fails the seed schema`).not.toThrow()
    }
  })
})
