import { describe, expect, it } from 'vitest'
import { readMigrations } from './routineRevokes'

/**
 * A table the drizzle schema no longer declares, pinned dropped by the
 * migrations' SQL text (R1 of the !235 review).
 *
 * The database suites prove the drop wherever a database answers, but CI has
 * none: there the drop is visible only in the migration itself, and a
 * migration that loses its `DROP` — an edit, a regeneration — would keep
 * `galaxy.workflows_to_tags` on every fresh database while every suite
 * stayed green. This reads the text, the same split as
 * `routineRevokes.test.ts`, which reads routine revokes for CI while
 * `apiRoles.test.ts` stays the authority wherever a database runs.
 *
 * The last migration that names the table, in the order drizzle applies
 * them, must be its drop: a migration after it that created the table again
 * would be that last one instead, and not a drop.
 */
describe('a table the drizzle schema no longer declares', () => {
  // The `schema.table` a migration's SQL names, in the quotes it names it in.
  const DROPPED = ['galaxy.workflows_to_tags'] as const

  it.each(DROPPED)('is dropped by the last migration that names %s', (table) => {
    // A migration's SQL names the table with its schema and its name quoted
    // apart, as `"galaxy"."workflows_to_tags"`.
    const [schema, name] = table.split('.')
    const quoted = `"${schema}"."${name}"`
    const naming = readMigrations().filter(m => m.sql.toLowerCase().includes(quoted))
    expect(naming.length).toBeGreaterThan(0)

    const last = naming.at(-1)!
    expect(last.sql.toLowerCase()).toContain(`drop table ${quoted}`)
  })
})
