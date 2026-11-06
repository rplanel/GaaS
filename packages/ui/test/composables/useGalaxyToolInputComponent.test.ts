/**
 * That the composable's own read of the widget map answers no component for
 * a `data_collection` parameter — the one member of the union nothing may
 * be mapped for (#114) — whatever builds the map.
 *
 * The test-d (`test/useGalaxyToolInputComponent.test-d.ts`) pins the keys
 * of what `galaxyToolInputComponents()` returns; the map the composable
 * actually reads is the ref built from it, and until !236 R8 nothing held
 * that half: spreading the function's return into a new object with a
 * `data_collection` entry added passed typecheck, lint and every ui test,
 * because nothing renders such an entry — `Step.vue` reads widgets only
 * for offered parameters, which a `data_collection` never is (#97).
 *
 * So this hands the composable the recorded parameter unfiltered — the way
 * `useGalaxyToolsInputComponents` hands over `tool.inputs`, through which
 * a `data_collection` does reach `componentFor` — and expects no component,
 * with a recorded `text` parameter as the positive control, so the absence
 * is the key set and not a broken map.
 *
 * Both of the composable's outputs are read, because only one of them
 * reaches the app: every real caller reads `inputComponentsObject`
 * (`useGalaxyToolsInputComponents`, `Conditional`, `RepeatToolParameter`,
 * `SectionToolParameter`), and until !236 R9 this test read the other one —
 * so a `data_collection` aliased to `data` in the record alone, beside the
 * list, passed everything.
 *
 * Both parameters are `__MERGE_COLLECTION__`'s, from the same recording as
 * the repeat and section tests: `input` is the `data_collection` nested in
 * its `inputs` repeat, and `suffix_pattern` the `text` nested in its
 * `advanced` section's conditional.
 */

import type { GalaxyToolParameters } from 'blendtype'
import { describe, expect, it } from 'vitest'
import { declaredParameter, FIXTURES, loadFixture } from '../../../nuxt-galaxy/test/characterisation/fixtures'
import { useGalaxyToolInputComponent } from '../../app/composables/galaxy/useGalaxyToolInputComponent'

const nested = loadFixture(FIXTURES.conditionalRepeatRuntime)

/**
 * The components the composable answers for one parameter, handed over
 * unfiltered, on both of its outputs: the list `inputComponents` and the
 * by-name record `inputComponentsObject`, which is the one the app reads.
 */
function componentsForParameter(parameter: GalaxyToolParameters): { fromList: unknown, fromRecord: unknown } {
  const { inputComponents, inputComponentsObject } = useGalaxyToolInputComponent([parameter])
  const fromList = inputComponents.value?.[0]
  const fromRecord = inputComponentsObject.value?.[parameter.name]
  if (fromList === undefined || fromRecord === undefined) {
    throw new TypeError('the composable answered no entry for a parameter it was handed')
  }
  return { fromList: fromList.component, fromRecord: fromRecord.component }
}

describe('useGalaxyToolInputComponent', () => {
  it('answers no component for a data_collection parameter, however it reaches the map (#114)', () => {
    const input = declaredParameter(nested, '3', 'input', 'data_collection')
    const { fromList, fromRecord } = componentsForParameter(input)
    expect(fromList).toBeUndefined()
    expect(fromRecord).toBeUndefined()
  })

  it('answers the text widget for a text parameter, so the absence above is the key set', () => {
    const suffixPattern = declaredParameter(nested, '3', 'suffix_pattern', 'text')
    const { fromList, fromRecord } = componentsForParameter(suffixPattern)
    expect(fromList).toBeDefined()
    expect(fromRecord).toBeDefined()
  })
})
