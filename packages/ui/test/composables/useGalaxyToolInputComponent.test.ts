/**
 * That the lookup from a parameter's type to its widget answers no component
 * for a `data_collection` parameter — the one member of the union nothing may
 * be mapped for (#114).
 *
 * The test-d (`test/useGalaxyToolInputComponent.test-d.ts`) pins the keys
 * of what `galaxyToolInputComponents()` returns; this pins the read, which
 * takes the full union — `data_collection` included — so the absent entry
 * answers `undefined` and a parameter of that type renders as nothing at
 * all. Until !236 R8 nothing held that half: a `data_collection` entry
 * aliased to the `data` widget in the map alone passed typecheck, lint and
 * every ui test, because nothing renders such an entry — a group renders
 * widgets only for offered parameters, which a `data_collection` never is
 * (#97).
 *
 * Both parameters are `__MERGE_COLLECTION__`'s, from the same recording as
 * the repeat and section tests: `input` is the `data_collection` nested in
 * its `inputs` repeat, and `suffix_pattern` the `text` nested in its
 * `advanced` section's conditional. They are handed whole, with the lookup
 * reading the recorded type off them, so the test stays on recorded payloads
 * rather than on hand-written strings.
 *
 * The recorded `text` parameter is the positive control, so the absence
 * above is the key set and not a broken map.
 */

import { describe, expect, it } from 'vitest'
import { declaredParameter, FIXTURES, loadFixture } from '../../../nuxt-galaxy/test/characterisation/fixtures'
import { galaxyToolInputComponent } from '../../app/composables/galaxy/useGalaxyToolInputComponent'

const nested = loadFixture(FIXTURES.conditionalRepeatRuntime)

describe('galaxyToolInputComponent', () => {
  it('answers no component for a data_collection parameter, however it reaches the lookup (#114)', () => {
    const input = declaredParameter(nested, '3', 'input', 'data_collection')
    expect(galaxyToolInputComponent(input.type)).toBeUndefined()
  })

  it('answers the text widget for a text parameter, so the absence above is the key set', () => {
    const suffixPattern = declaredParameter(nested, '3', 'suffix_pattern', 'text')
    expect(galaxyToolInputComponent(suffixPattern.type)).toBeDefined()
  })
})
