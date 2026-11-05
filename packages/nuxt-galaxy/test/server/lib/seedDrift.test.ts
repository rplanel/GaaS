import type { SeedConfig } from '../../../src/runtime/server/lib/seed'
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
 * No database: the policies are read from the drizzle schema — the files
 * `drizzle.config.ts` reads, every `.ts` file under
 * `src/runtime/server/db/schema/galaxy/` and
 * `src/runtime/server/db/schema/galaxyRbac/` — by rendering every
 * policy's `using` and `withCheck` and collecting the arguments of
 * `galaxy_rbac.authorize('…')`, exactly as the generated SQL carries them.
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
        for (const match of sql.matchAll(/galaxy_rbac\.authorize\((?:'([^']*)'|\$(\d+))\)/g)) {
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
      }
    }
  }

  return checked
}

/** Every exported `PgTable` in the schema files `drizzle.config.ts` reads. */
async function schemaTables(): Promise<PgTable[]> {
  const root = fileURLToPath(new URL('../../../src/runtime/server/db/schema', import.meta.url))
  const tables = new Map<string, PgTable>()

  for (const dir of ['galaxy', 'galaxyRbac']) {
    for (const file of readdirSync(`${root}/${dir}`, { recursive: true })) {
      if (!String(file).endsWith('.ts')) {
        continue
      }
      const module = await import(pathToFileURL(`${root}/${dir}/${file}`).href)
      for (const value of Object.values(module)) {
        if (is(value, PgTable)) {
          const { name, schema } = getTableConfig(value)
          tables.set(`${schema}.${name}`, value)
        }
      }
    }
  }

  return [...tables.values()]
}

/** The example seed's instances, users and rolePermissions, header keys aside. */
function readExampleSeed(): SeedConfig {
  return validateSeedConfig(stripHeaderKeys(JSON.parse(readFileSync(
    fileURLToPath(new URL('../../../src/runtime/server/db/seed.example.json', import.meta.url)),
    'utf8',
  ))))
}

/** `$schema`, `title` and `description` are ignored: the copies carry different ones. */
function stripHeaderKeys(seed: Record<string, unknown>) {
  const { $schema, title, description, ...rest } = seed
  return rest
}

/** Every ```json [seed.json]``` block of a docs page, parsed. */
function readSeedBlocks(page: string) {
  const markdown = readFileSync(fileURLToPath(new URL(`../../../../../docs/content/3.packages/2.nuxt-galaxy/${page}`, import.meta.url)), 'utf8')
  return [...markdown.matchAll(/```json \[seed\.json\]\n([\s\S]*?)```/g)]
    // A capture that matched nothing parses the empty string and fails,
    // rather than skipping a block no reader can see.
    .map(match => JSON.parse(match[1] ?? ''))
}

describe('the example seed and the docs copies match the policies', () => {
  const seed = readExampleSeed()

  it('gives admin exactly the permissions the policies check, and no other role an entry', async () => {
    const checked = await policiesCheckedPermissions()

    for (const { roleName } of seed.rolePermissions) {
      expect(roleName, 'the example seed gives a role other than admin an entry').toBe('admin')
    }

    const seeded = new Set<string>(seed.rolePermissions.find(rp => rp.roleName === 'admin')?.permissions ?? [])
    const drift = [
      ...[...seeded].filter(p => !checked.has(p)).map(p => `${p} is seeded but no policy checks it`),
      ...[...checked].filter(p => !seeded.has(p)).map(p => `${p} is checked by a policy but not seeded`),
    ]
    expect(drift, 'the example seed and the policies have drifted apart').toEqual([])
  })

  it('copies the example seed on the CLI tools and Database pages', () => {
    for (const page of ['7.cli-tools.md', '4.database.md']) {
      const blocks = readSeedBlocks(page)
      expect(blocks.length, `${page} shows no [seed.json] block`).toBeGreaterThan(0)

      for (const block of blocks) {
        expect(
          stripHeaderKeys(block),
          `${page}'s [seed.json] block has drifted from seed.example.json`,
        ).toEqual(seed)
      }
    }
  })

  it('shows seed blocks that all pass validateSeedConfig, the RBAC page\'s Customizing variant included', () => {
    for (const page of ['7.cli-tools.md', '4.database.md', '5.rbac.md']) {
      for (const block of readSeedBlocks(page)) {
        expect(() => validateSeedConfig(block), `${page}'s [seed.json] block fails the seed schema`).not.toThrow()
      }
    }
  })
})
