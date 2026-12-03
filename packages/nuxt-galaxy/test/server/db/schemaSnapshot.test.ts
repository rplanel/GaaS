import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { getTableName, is } from 'drizzle-orm'
import { getTableConfig, getViewConfig, PgTable, PgView } from 'drizzle-orm/pg-core'
import { describe, expect, it } from 'vitest'

/**
 * The tables and views the drizzle schema declares, and its foreign keys'
 * delete actions, against the last snapshot `drizzle-kit generate` wrote
 * (#77, R2 of the !235 review; the delete actions since #268).
 *
 * A migration is drizzle-generated from the schema, so the latest snapshot
 * is the schema's own shape at the last generation: the two must name the
 * same tables and views. When they drift — a snapshot that still carries a
 * table the schema dropped, or a table declared in the schema after the
 * last generation — the next `drizzle-kit generate` writes a stray migration
 * a fresh database will then refuse or silently diverge on, and nothing
 * else fails. `drizzle-kit check` does not catch it: it validates the
 * snapshot chain, not schema↔snapshot agreement (measured against !235's
 * M2: it answers "Everything's fine" with a table put back into the
 * snapshot).
 *
 * CI-readable without a database, the same split as `routineRevokes`: what
 * runs against a live database (`drizzle-kit generate`, `supabase:generate:types`)
 * stays the authority wherever one answers.
 */

const MIGRATIONS = fileURLToPath(new URL('../../../src/runtime/server/db/migrations', import.meta.url))

// The same globs `drizzle.config.ts` reads, so what this compares is what
// drizzle-kit generates from. `**` reaches any subfolder a table module may
// move into (R6 of the !235 review). `eager` imports each module once; a
// schema file holds pure declarations, so nothing runs.
const declaredModules = {
  ...import.meta.glob('../../../src/runtime/server/db/schema/galaxy/**/*.ts', { eager: true }),
  ...import.meta.glob('../../../src/runtime/server/db/schema/galaxyRbac/**/*.ts', { eager: true }),
}

/** The `schema.name` of every exported value of the kind drizzle declares it as. */
function declared(kind: 'table' | 'view'): Set<string> {
  const names = new Set<string>()
  for (const module of Object.values(declaredModules)) {
    for (const value of Object.values(module as Record<string, unknown>)) {
      const isKind = kind === 'table' ? is(value, PgTable) : is(value, PgView)
      if (!isKind) {
        continue
      }
      const schema = kind === 'table'
        ? getTableConfig(value as PgTable).schema
        : getViewConfig(value as PgView).schema
      names.add(`${schema}.${getTableName(value as PgTable)}`)
    }
  }
  return names
}

/**
 * Each foreign key the schema declares, as `schema.table(columns)`, with its
 * delete action as the snapshot spells it: drizzle leaves an unset action
 * `undefined` and writes it `NO ACTION`.
 */
function declaredDeleteActions(): Map<string, string> {
  const actions = new Map<string, string>()
  for (const module of Object.values(declaredModules)) {
    for (const value of Object.values(module as Record<string, unknown>)) {
      if (!is(value, PgTable)) {
        continue
      }
      const config = getTableConfig(value)
      for (const foreignKey of config.foreignKeys) {
        const columns = foreignKey.reference().columns.map(column => column.name).join(',')
        actions.set(`${config.schema}.${config.name}(${columns})`, (foreignKey.onDelete ?? 'no action').toUpperCase())
      }
    }
  }
  return actions
}

interface Entity {
  name: string
  entityType: string
  schema?: string
  table?: string
  columns?: string[]
  onDelete?: string
}

/** The entities of the latest snapshot in the `galaxy` and `galaxy_rbac` schemas. */
function latestSnapshot(): Entity[] {
  const folders = readdirSync(MIGRATIONS)
    .filter(name => existsSync(join(MIGRATIONS, name, 'snapshot.json')))
    .sort((a, b) => a.localeCompare(b))
  const latest = folders.at(-1)
  if (latest === undefined) {
    throw new Error('no migration snapshot to read')
  }
  const snapshot = JSON.parse(readFileSync(join(MIGRATIONS, latest, 'snapshot.json'), 'utf8')) as { ddl: Entity[] }
  return snapshot.ddl.filter(entity => entity.schema === 'galaxy' || entity.schema === 'galaxy_rbac')
}

/** The `tables` and `views` the latest snapshot carries, as `schema.name`. */
function snapshotKinds(kinds: readonly string[]): Set<string> {
  return new Set(latestSnapshot()
    .filter(entity => kinds.includes(entity.entityType))
    .map(entity => `${entity.schema}.${entity.name}`))
}

describe('the drizzle schema and the latest migration snapshot', () => {
  it('declare the same tables', () => {
    const declaredTables = declared('table')
    expect([...declaredTables].sort()).toEqual([...snapshotKinds(['tables'])].sort())
  })

  it('declare the same views', () => {
    const declaredViews = declared('view')
    expect([...declaredViews].sort()).toEqual([...snapshotKinds(['views'])].sort())
  })

  // A schema that loses a cascade the snapshot holds makes the next
  // generation, for any change, write a migration that drops it (#268, R1
  // of the !273 review).
  it('give every foreign key the same delete action', () => {
    const snapshotActions = new Map(latestSnapshot()
      .filter(entity => entity.entityType === 'fks')
      .map(entity => [`${entity.schema}.${entity.table}(${entity.columns!.join(',')})`, entity.onDelete!]))
    expect(Object.fromEntries([...declaredDeleteActions()].sort())).toEqual(Object.fromEntries([...snapshotActions].sort()))
  })
})
