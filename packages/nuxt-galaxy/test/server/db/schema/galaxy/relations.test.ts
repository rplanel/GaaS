import { describe, expect, it } from 'vitest'
import { relations } from '../../../../../src/runtime/server/db/relations'

/**
 * The relations the schema declares for `tags` and `workflows`, pinned on
 * the built `relations` object (#77, R4 of the !235 review).
 *
 * Nothing runs a relational query against it yet — `useDrizzle()` builds
 * `drizzle({ client })` with no relations — so a relation going missing, or
 * a dropped table's link staying behind, breaks no behaviour and no other
 * test. The database suites assert what the database holds, not what this
 * object says about it. `galaxy.tags` itself stays (#77): dataset tags still
 * reach it through the analysis input and output rows, so its relations are
 * exactly the two dataset tag paths, and `workflows` is exactly its user and
 * its analyses — `workflows_to_tags` is gone (#77) and with it the
 * `workflowTags` link.
 */
describe('the relations the schema declares', () => {
  it('keeps the dataset tag paths on tags, and only them', () => {
    expect(Object.keys(relations.tags!.relations)).toEqual(['datasets', 'analysisOutputs'])
  })

  it('keeps the user and analyses of a version, and no link to a dropped table', () => {
    expect(Object.keys(relations.workflows!.relations)).toEqual(['user', 'analyses'])
  })
})
