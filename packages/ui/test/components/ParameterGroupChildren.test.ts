/**
 * The one place the parameter loop lives, which #115 pulled out of the four
 * components that wrote it: the children of a parameter group, each through
 * the component map, each guarded by the model holding a value under its
 * name.
 *
 * What the four sites keep is their own — the step's model lookup, the
 * conditional's case selection, the section's bag, the repeat's arity — and
 * what each site's tests pin. What this pins is what they share, and one
 * thing the loop must never do: write into the bag it was handed. Two tests
 * hold that. The frozen bag is #115's acceptance criterion, and an edit
 * must still reach the level above from a bag the component cannot write
 * into; and an unfrozen copy, measured against the recording after an edit,
 * catches a write the freeze cannot see — one made after the emit throws on
 * a frozen bag, and Vue's error handler swallows the error (R1).
 *
 * Recorded payloads throughout, for the reason `BooleanToolParameter.test.ts`
 * gives: what a widget is handed is not typechecked, so a hand-written
 * fixture can only carry shapes somebody already thought of. The group is
 * `integron_finder`'s `attc_settings` section, whose offered inputs reach
 * their widgets through the map the way a step panel's do.
 */

import type { GalaxySectionToolParameter, WorkflowConditionalParametersValue, WorkflowParameterValue } from 'blendtype'
import { isParameterGroupValue } from '#imports'
import { mountSuspended } from '@nuxt/test-utils/runtime'
import { describe, expect, it } from 'vitest'
import { toValue } from 'vue'
import { FIXTURES, loadFixture, toolOfStep } from '../../../nuxt-galaxy/test/characterisation/fixtures'
import BooleanToolParameter from '../../app/components/galaxy/BooleanToolParameter.vue'
import IntegerToolParameter from '../../app/components/galaxy/IntegerToolParameter.vue'
import ParameterGroupChildren from '../../app/components/galaxy/ParameterGroupChildren.vue'
import { useGalaxyToolInputComponent } from '../../app/composables/galaxy/useGalaxyToolInputComponent'

const nested = loadFixture(FIXTURES.conditionalRepeatRuntime)

/**
 * The recorded `attc_settings` section, its dataset input pruned — which is
 * what the production filter hands the section that renders it, and so what
 * this component is really given.
 */
function attcSection(): GalaxySectionToolParameter {
  const [settings] = offeredToolInputs(toolOfStep(nested, '1').inputs).filter(input => input.name === 'settings')
  if (settings === undefined || settings.type !== 'section') {
    throw new Error('integron_finder declares no offered settings section')
  }
  const [attc] = settings.inputs.filter(input => input.name === 'attc_settings')
  if (attc === undefined || attc.type !== 'section') {
    throw new Error('the settings section declares no attc_settings')
  }
  return attc
}

/** What the revision saved under `attc_settings`, exactly as recorded. */
function savedAttc(): WorkflowConditionalParametersValue {
  const saved = nested.live.steps['1']?.tool_inputs?.settings
  const attc = isParameterGroupValue(saved) ? saved.attc_settings : undefined
  if (!isParameterGroupValue(attc)) {
    throw new TypeError('step 1 saved no attc_settings bag')
  }
  return attc
}

/** Which widget renders each parameter, through the production composable, as every site builds it. */
function attcComponents() {
  return toValue(useGalaxyToolInputComponent(attcSection().inputs).inputComponentsObject)
}

async function mountChildren(modelValue: WorkflowParameterValue, rowClass?: string) {
  return mountSuspended(ParameterGroupChildren, {
    props: {
      inputs: attcSection().inputs,
      modelValue,
      parametersInputsComponent: attcComponents(),
      variant: 'form',
      rowClass,
    },
  })
}

describe('the recording this is about', () => {
  it('keeps five offered parameters and a saved value for each', () => {
    // The premise, pinned so a re-recording that flattens the tool leaves the
    // tests below vacuous rather than passing.
    expect(attcSection().inputs.map(input => input.name).sort())
      .toEqual(['calin_threshold', 'dist_thresh', 'keep_palindromes', 'max_attc_size', 'min_attc_size'])
    expect(Object.keys(savedAttc()).sort())
      .toEqual(['calin_threshold', 'covar_matrix', 'dist_thresh', 'keep_palindromes', 'max_attc_size', 'min_attc_size'])
  })
})

describe('what a group renders', () => {
  it('offers a widget only to a parameter the model holds a value under the name of', async () => {
    // #167's rule, which was four copies of this loop's and is this
    // component's alone now. The bag is hand-shortened rather than
    // hand-written: what the recording saved under `min_attc_size` is
    // deleted, the one shape no recording holds — a group whose bag names
    // fewer parameters than the tool declares inside it.
    const handed = { ...savedAttc() }
    delete handed.min_attc_size
    const wrapper = await mountChildren(handed)

    expect(wrapper.findAllComponents(IntegerToolParameter).map(input => input.props('name')).sort())
      .toEqual(['calin_threshold', 'dist_thresh', 'max_attc_size'])
    expect(wrapper.findAllComponents(BooleanToolParameter).map(input => input.props('name')))
      .toEqual(['keep_palindromes'])
  })

  it('hands a widget the value saved under its name, not the tool default', async () => {
    // `dist_thresh` is saved as the **string** `"4000"` — every integer
    // parameter is, since `IntegerToolParameter` inherits
    // `ToolParameter.to_json`, which is `unicodify(value)` (#112).
    const wrapper = await mountChildren(savedAttc())
    const distThresh = wrapper.findAllComponents(IntegerToolParameter)
      .find(input => input.props('name') === 'dist_thresh')
    expect(distThresh?.props('modelValue')).toBe('4000')
  })

  it('renders nothing rather than throwing when the saved value is not a bag', async () => {
    // Hand-written: no recording saves one, and Galaxy does not write `null`
    // for a section. A step whose saved state is not readable renders no
    // widgets rather than failing the whole panel.
    const wrapper = await mountChildren(null)
    expect(wrapper.findAllComponents(IntegerToolParameter)).toHaveLength(0)
  })

  it('carries the row spacing its site hands it, beside the border every group shares', async () => {
    // R2. Each site's only visual stake in this component is the spacing it
    // hands over: the step's panel and the conditional's case pad wider
    // than a section's or a repeat's box. A dropped or misspelt `row-class`
    // loses it with nothing else failing, so the rows are read back here.
    // The rows are told from any widget's own markup by the border class
    // every group's rows share and a widget never carries.
    const wrapper = await mountChildren(savedAttc(), 'px-2 py-3')

    const rows = wrapper.findAll('div').filter(row => row.classes('last:border-none'))
    expect(rows).toHaveLength(5)
    for (const row of rows) {
      expect(row.classes('border-b')).toBe(true)
      expect(row.classes('w-full')).toBe(true)
      expect(row.classes('px-2')).toBe(true)
      expect(row.classes('py-3')).toBe(true)
    }
  })
})

describe('what a group writes back', () => {
  it('emits an edit as a new bag, from a bag it cannot write into', async () => {
    // #115's acceptance criterion, as its words say: a **frozen** bag in, the
    // emitted value read out. Every level above hears of an edit only through
    // the emit, and a level that copies its value would drop one written in
    // place. The companion test below reads the other half, because the
    // freeze alone cannot: a write the component makes after the emit throws
    // here, Vue's error handler swallows the error, and a frozen bag cannot
    // change — so this test alone would pass it (R1).
    const handed = Object.freeze({ ...savedAttc() })
    const wrapper = await mountChildren(handed)
    const target = wrapper.findAllComponents(BooleanToolParameter)
      .find(input => input.props('name') === 'keep_palindromes')
    expect(target).toBeDefined()

    await target!.get('[role="switch"]').trigger('click')

    const emitted = wrapper.emitted('update:modelValue')
    expect(emitted).toHaveLength(1)
    // `'true'` rather than `true`: the widget submits the 22.05 state
    // spelling, which `string_as_bool` reads on both releases (#111). The
    // rest of the bag, the runtime marker included, rides along untouched.
    expect(emitted![0]).toEqual([{ ...savedAttc(), keep_palindromes: 'true' }])
  })

  it('leaves the bag it was handed alone', async () => {
    // R1's companion, the half the freeze cannot read: an unfrozen copy,
    // measured against the recording after an edit, as
    // `SectionToolParameter.test.ts` reads it. A component that writes into
    // the bag it was handed — before the emit, which the frozen test above
    // catches by throwing, or after it, which only this catches — has the
    // edit in the copy.
    const handed = { ...savedAttc() }
    const wrapper = await mountChildren(handed)
    const target = wrapper.findAllComponents(BooleanToolParameter)
      .find(input => input.props('name') === 'keep_palindromes')
    expect(target).toBeDefined()

    await target!.get('[role="switch"]').trigger('click')

    expect(wrapper.emitted('update:modelValue')).toHaveLength(1)
    expect(handed).toEqual(savedAttc())
  })
})
