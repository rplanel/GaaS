/**
 * That `IntegerToolParameter` declares and renders the value the revision
 * saved for it, which is a string (#112): Galaxy persists an integer through
 * `unicodify`, on both releases, so a saved integer that has a value is a
 * string in `tool_inputs` and the widget is handed one today.
 *
 * Driven from `ccqtl-today`'s `n_perm` on step 4, a top-level integer saved
 * as `'5'` — top-level meaning `Step.vue` iterates it, so the widget renders
 * the recorded value against the Galaxy production runs. The unset spellings
 * (`''` at 22.05, `null` at 26.1) are hand-written: no recording has one
 * (the 2026-09-30 note on #112 measured where they differ).
 *
 * What the widget does with each spelling is asserted, not assumed
 * (#112's acceptance): the saved string shows in the box as `5` and in the
 * read-only badge, and the edit leaves as the number reka-ui parses, which
 * Galaxy reads back through `int(value)`. The unset spellings show an
 * empty box and, blurred, leave the parameter out — which closes #232,
 * where the 22.05 spelling showed and submitted a `0` nobody saved.
 */

import { mountSuspended } from '@nuxt/test-utils/runtime'
import { describe, expect, it } from 'vitest'
import { declaredParameter, FIXTURES, loadFixture, savedValue, toolOfStep } from '../../../nuxt-galaxy/test/characterisation/fixtures'
import IntegerToolParameter from '../../app/components/galaxy/IntegerToolParameter.vue'

const ccqtl = loadFixture(FIXTURES.ccqtlToday)

/** `ccqtl_permutations`'s `n_perm`, as step 4's tool declares it. */
const nPerm = declaredParameter(ccqtl, '4', 'n_perm', 'integer')

/** What step 4 saved for `n_perm`. */
function savedNPerm() {
  return savedValue(ccqtl, '4', 'n_perm')
}

describe('the recording this is about', () => {
  it('saves a top-level integer as the string of it', () => {
    expect(savedNPerm()).toBe('5')
    // Top level, so `Step.vue` iterates it and the widget renders it today,
    // against the Galaxy production runs (the premise of #112).
    expect(toolOfStep(ccqtl, '4').inputs.map(input => input.name)).toContain('n_perm')
  })
})

describe('what an integer widget puts on screen', () => {
  it('renders the saved string in its box without a coercion of its own', async () => {
    const wrapper = await mountSuspended(IntegerToolParameter, {
      props: { ...nPerm, modelValue: savedNPerm(), variant: 'form' },
    })
    // `UInputNumber` shows what reka-ui's `NumberField` formats of the value
    // it is handed, string or number alike: the box holds `5`, not `'5'`.
    expect(wrapper.get('input').element.value).toBe('5')
  })

  it('shows the saved string in the read-only variant too', async () => {
    const wrapper = await mountSuspended(IntegerToolParameter, {
      props: { ...nPerm, modelValue: savedNPerm(), variant: 'display' },
    })
    // The badge is the `span` Nuxt UI slots the value into (`data-slot="base"`).
    expect(wrapper.get('span[data-slot="base"]').text()).toBe('5')
  })

  it('shows an empty box for the 26.1 spelling of an integer nothing was saved for', async () => {
    // Hand-written: no recording has one. A `None` an integer never got is
    // written `null` at 26.1, where `unicodify(None)` is `None` — the
    // release difference the 2026-09-30 note on #112 measured.
    const wrapper = await mountSuspended(IntegerToolParameter, {
      props: { ...nPerm, modelValue: null, variant: 'form' },
    })
    expect(wrapper.get('input').element.value).toBe('')
  })

  it('shows an empty box for the 22.05 spelling too, and blurring invents no value', async () => {
    // Hand-written, as above. At 22.05 the same `None` is written `''`
    // (`SimpleTextToolParameter.to_json`, `basic.py:335-341`). Handed to
    // the box as it stands it read as `0` — `isNaN('')` is `false`,
    // because `Number('')` is `0` — and blurring submitted the tool's
    // declared minimum for it (#232). The box now reads both spellings as
    // empty, and blurring an empty box leaves the parameter out, so Galaxy
    // substitutes the tool's own default (`CONTEXT.md`, *Absent value*).
    const wrapper = await mountSuspended(IntegerToolParameter, {
      props: { ...nPerm, modelValue: '', variant: 'form' },
    })
    expect(wrapper.get('input').element.value).toBe('')

    await wrapper.get('input').trigger('blur')
    expect(wrapper.emitted('update:modelValue')?.at(-1)).toEqual([undefined])
  })

  it('shows an empty box for a string that is not the spelling of a number', async () => {
    // Hand-written: Galaxy's `unicodify` writes neither for an integer,
    // but the saved-value type admits them, and `Number(' ')` is `0` —
    // the whitespace string would put the invented `0` of #232 back in
    // the box. `abc` parses to no number at all.
    for (const saved of [' ', 'abc']) {
      const wrapper = await mountSuspended(IntegerToolParameter, {
        props: { ...nPerm, modelValue: saved, variant: 'form' },
      })
      expect(wrapper.get('input').element.value).toBe('')
    }
  })
})

describe('what an integer widget writes back', () => {
  it('emits the number typed, which Galaxy reads back through to_python', async () => {
    const wrapper = await mountSuspended(IntegerToolParameter, {
      props: { ...nPerm, modelValue: savedNPerm(), variant: 'form' },
    })

    // reka-ui applies the box on blur (and Enter), not on input
    // (`NumberFieldInput.js`: `onBlur` → `applyInputValue`), so the edit
    // leaves the box the way a reader's does.
    const box = wrapper.get('input')
    await box.setValue('6')
    await box.trigger('blur')

    // reka-ui's `NumberField` parses the box into a number, so what the
    // reader typed reaches the saved state as one. Galaxy accepts it the
    // same way it accepts the string it wrote: `to_python` is `int(value)`
    // (`basic.py:443` at 22.05, `:530` at 26.1).
    expect(wrapper.emitted('update:modelValue')?.at(-1)).toEqual([6])
  })

  it('emits undefined for an emptied box, which the encoder leaves out', async () => {
    // `parameterRules.ts` says this is the rule `@gaas/ui`'s emptied box
    // follows (#187): `UInputNumber` passes on what reka-ui writes for a
    // box that holds no number, and the encoder leaves the parameter out
    // so Galaxy substitutes the tool's own default.
    const wrapper = await mountSuspended(IntegerToolParameter, {
      props: { ...nPerm, modelValue: savedNPerm(), variant: 'form' },
    })

    const box = wrapper.get('input')
    await box.setValue('')
    await box.trigger('blur')

    expect(wrapper.emitted('update:modelValue')?.at(-1)).toEqual([undefined])
  })
})
