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
 * would be that last one instead, and not a drop. A migration names a table
 * with the name in quotes or bare — the hand-written ones write both, as
 * `20260206124449_realtime` names `galaxy.analyses` without quotes — so both
 * spellings count (R5 of the !235 review).
 */

/**
 * The SQL spellings a migration may name the `schema.table` in: each
 * identifier in quotes, or bare and whole. A word boundary will not do for
 * the bare form beside a closing quote — `"workflows_to_tags";` has none
 * after the quote — so the bare name must simply not continue as an
 * identifier.
 */
function namesTable(schema: string, name: string) {
  const exact = (identifier: string) => String.raw`(?:"${identifier}"|${identifier}(?![\w$]))`
  return new RegExp(`${exact(schema)}\\s*\\.\\s*${exact(name)}`, 'i')
}

describe('a table the drizzle schema no longer declares', () => {
  // The `schema.table` a migration's SQL names, in either spelling.
  const DROPPED = ['galaxy.workflows_to_tags'] as const

  it.each(DROPPED)('is dropped by the last migration that names %s', (table) => {
    // Every entry of `DROPPED` names a schema and a table apart, so the
    // split always yields both.
    const [schema, name] = table.split('.') as [string, string]
    const naming = readMigrations().filter(m => namesTable(schema, name).test(m.sql))
    expect(naming.length).toBeGreaterThan(0)

    const last = naming.at(-1)!
    expect(last.sql).toMatch(new RegExp(String.raw`drop\s+table\s+${namesTable(schema, name).source}`, 'i'))
  })
})
