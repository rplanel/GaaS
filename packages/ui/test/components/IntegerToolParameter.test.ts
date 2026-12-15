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
 * Galaxy reads back through `int(value)`. The box takes only a decimal
 * integer's spelling — the one `int(value)` accepts — so the unset
 * spellings and anything else read as empty, in the box and in the badge,
 * and an empty box blurred on a spelling that already reads as empty
 * writes nothing back, so the saved spelling stays what it was — which
 * closes #232, where the 22.05 spelling showed and submitted a `0` nobody
 * saved, and #241, where the blur invented an absence instead (#241's
 * design note: a blur on the empty box is a write only when the reader
 * put a number in it). That rule is widened to any blur that changes
 * nothing, and the box is handed none of the tool's bounds, so a saved
 * value out of range is neither clamped nor rewritten and the range is
 * said under the box instead (#244, #252).
 */

import type { MockInstance } from 'vitest'
import { mountSuspended } from '@nuxt/test-utils/runtime'
import { describe, expect, it, vi } from 'vitest'
import { declaredParameter, FIXTURES, loadFixture, savedValue, toolOfStep } from '../../../nuxt-galaxy/test/characterisation/fixtures'
import IntegerToolParameter from '../../app/components/galaxy/IntegerToolParameter.vue'

const ccqtl = loadFixture(FIXTURES.ccqtlToday)

/** The `Invalid prop` warnings Vue printed through a spied `console.warn`. */
function propWarnings(warn: MockInstance<typeof console.warn>) {
  return warn.mock.calls.map(call => String(call[0])).filter(message => message.includes('Invalid prop'))
}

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
  it('shows the number of the saved string in its box', async () => {
    const wrapper = await mountSuspended(IntegerToolParameter, {
      props: { ...nPerm, modelValue: savedNPerm(), variant: 'form' },
    })
    // The widget itself reads the saved `'5'` into the number its box
    // holds — `UInputNumber` declares `modelValue: number | null`, so the
    // string never reaches the box as it stands. What the box holds is
    // this widget's presentation, not what a saved integer means (ADR
    // 0009): the second UI's plain box shows the string as typed.
    expect(wrapper.get('input').element.value).toBe('5')
  })

  it('shows the saved string in the read-only variant too', async () => {
    const wrapper = await mountSuspended(IntegerToolParameter, {
      props: { ...nPerm, modelValue: savedNPerm(), variant: 'display' },
    })
    // The badge is the `span` Nuxt UI slots the value into (`data-slot="base"`),
    // and it shows the read value, not the raw saved one.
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

  it('shows an empty box for the 22.05 spelling too, and blurring invents nothing', async () => {
    // Hand-written, as above. At 22.05 the same `None` is written `''`
    // (`SimpleTextToolParameter.to_json`, `basic.py:335-341`). Handed to
    // the box as it stands it read as `0` — `isNaN('')` is `false`,
    // because `Number('')` is `0` — and blurring submitted the tool's
    // declared minimum for it (#232). The box now reads both spellings as
    // empty, and blurring that empty box writes nothing back: reka-ui's
    // `applyInputValue` runs on blur (`NumberFieldRoot.js:173-175`) and
    // hands `undefined` for empty text, and the setter emits it only when
    // the saved spelling is one the read could show — so the saved `''`
    // stays what it was and the submission still carries it (#241, the
    // design note's Option A). Galaxy then refuses it loudly for a
    // non-optional number, naming the parameter — what `CONTEXT.md`'s
    // *Absent value* asks, and what silently leaving it out broke.
    const wrapper = await mountSuspended(IntegerToolParameter, {
      props: { ...nPerm, modelValue: '', variant: 'form' },
    })
    expect(wrapper.get('input').element.value).toBe('')

    await wrapper.get('input').trigger('blur')
    expect(wrapper.emitted('update:modelValue')).toBeUndefined()
  })

  it('writes nothing for a blur on any spelling the read treats as empty', async () => {
    // Each spelling here reads as empty in the box, so the saved value is
    // what a submission carries whether or not the box was touched. The
    // `null` is the 26.1 spelling of an integer nothing was saved for, and
    // `1_000`, `abc` and `5.5` are hand-written spellings the read leaves
    // empty — the measurement on #241 watched each of the first three go
    // from a submission carrying the saved spelling to `{}` after a tab
    // through the box. The `RuntimeValue` marker reads as empty the same
    // way, so an untouched blur on a connection-fed parameter does not
    // drop the marker and cut the connection's feed (#234's probe; the
    // broader question of offering a widget there stays in that ticket).
    for (const saved of [null, '1_000', 'abc', '5.5', { __class__: 'RuntimeValue' }] as const) {
      const wrapper = await mountSuspended(IntegerToolParameter, {
        props: { ...nPerm, modelValue: saved, variant: 'form' },
      })
      expect(wrapper.get('input').element.value).toBe('')

      await wrapper.get('input').trigger('blur')
      expect(wrapper.emitted('update:modelValue')).toBeUndefined()
    }
  })

  it('shows an empty box for a string that is no decimal integer\'s spelling', async () => {
    // Hand-written: Galaxy's `unicodify` writes none of these for an
    // integer, but the saved-value type admits them, and `Number(' ')` is
    // `0` — the whitespace string would put the invented `0` of #232 back
    // in the box. `abc` parses to no number at all, and `5.5`, `1e3` and
    // `0x10` parse to numbers Galaxy refuses: `to_python` is `int(value)`,
    // which takes only a decimal integer's spelling. Each reads as empty.
    for (const saved of [' ', 'abc', '5.5', '1e3', '0x10']) {
      const wrapper = await mountSuspended(IntegerToolParameter, {
        props: { ...nPerm, modelValue: saved, variant: 'form' },
      })
      expect(wrapper.get('input').element.value).toBe('')
    }
  })

  it('sets aside the whitespace around a spelling, as int(value) does', async () => {
    // `int(' 7 ')` is `7`: Python sets aside surrounding whitespace, so the
    // box does too, and the `7` under it shows.
    const wrapper = await mountSuspended(IntegerToolParameter, {
      props: { ...nPerm, modelValue: ' 7 ', variant: 'form' },
    })
    expect(wrapper.get('input').element.value).toBe('7')
  })

  it('shows an empty badge for the unset spellings in the read-only variant', async () => {
    // Hand-written, as above. The badge shows the read value, so the unset
    // spellings show nothing there, not `null` spelled out and not the
    // empty string as a value Galaxy could refuse.
    for (const saved of ['', null] as (string | null)[]) {
      const wrapper = await mountSuspended(IntegerToolParameter, {
        props: { ...nPerm, modelValue: saved, variant: 'display' },
      })
      expect(wrapper.get('span[data-slot="base"]').text()).toBe('')
    }
  })

  it('shows an empty badge for a spelling that is no decimal integer\'s', async () => {
    // Hand-written, as above. The badge shows the read value, not the raw
    // saved one: `abc` would show as `NaN` and `5.5` as `5.5` if the box
    // translation were skipped for them, and Galaxy refuses both.
    for (const saved of ['abc', '5.5']) {
      const wrapper = await mountSuspended(IntegerToolParameter, {
        props: { ...nPerm, modelValue: saved, variant: 'display' },
      })
      expect(wrapper.get('span[data-slot="base"]').text()).toBe('')
    }
  })

  it('follows a new label and help rather than the ones it opened with', async () => {
    // A widget reused with new props must not show the old tool's help
    // under the new tool's label: the graph's detail panel is not keyed by
    // step, so its rows are keyed by parameter name, and two steps whose
    // tools share a parameter's name reuse one widget instance. The label
    // was destructured once until #342 and the hint was computed once from
    // plain props, so both froze — `useGalaxyHint` takes `MaybeRef` for
    // exactly this, and the call site now hands it refs. The joined hint
    // is what distinguishes a live one: `n_perm` declares `--n_perm` and
    // no help, so the frozen hint would show alone, without the
    // `': second help'` the new one joins onto it.
    const wrapper = await mountSuspended(IntegerToolParameter, {
      props: { ...nPerm, modelValue: savedNPerm(), variant: 'form' },
    })
    expect(wrapper.text()).toContain('Number of permutations')

    await wrapper.setProps({ label: 'second label', help: 'second help' })
    expect(wrapper.text()).toContain('second label')
    expect(wrapper.text()).toContain('--n_perm: second help')
    expect(wrapper.text()).not.toContain('Number of permutations')
  })

  it('follows a new variant rather than the one it opened with', async () => {
    // The same reuse, on the variant: a one-time destructure would leave
    // the box where the badge belongs, because the `v-if`s read the
    // destructured copy. #342's "props read reactively".
    const wrapper = await mountSuspended(IntegerToolParameter, {
      props: { ...nPerm, modelValue: savedNPerm(), variant: 'form' },
    })
    expect(wrapper.get('input').element.value).toBe('5')

    await wrapper.setProps({ variant: 'display' })
    expect(wrapper.get('span[data-slot="base"]').text()).toBe('5')
    expect(wrapper.find('input').exists()).toBe(false)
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

    // And `Step.vue`'s `v-model` hands that number straight back, so the
    // box runs on the read's number branch from then on — it must keep
    // showing the edit, not empty.
    await wrapper.setProps({ modelValue: 6 })
    expect(box.element.value).toBe('6')
  })

  it('emits undefined for an emptied box, which the encoder leaves out', async () => {
    // `parameterRules.ts` says this is the rule `@gaas/ui`'s emptied box
    // follows (#187): `UInputNumber` passes on what reka-ui writes for a
    // box that holds no number, and the encoder leaves the parameter out
    // so Galaxy substitutes the tool's own default. The saved `'5'` reads
    // in the box, so this blur is a chosen deletion — the one blur that
    // still writes `undefined`, since the saved spelling is one the read
    // could show (#241's design note). This is the deletion path's
    // positive control against the untouched blur above emitting nothing.
    const wrapper = await mountSuspended(IntegerToolParameter, {
      props: { ...nPerm, modelValue: savedNPerm(), variant: 'form' },
    })

    const box = wrapper.get('input')
    await box.setValue('')
    await box.trigger('blur')

    expect(wrapper.emitted('update:modelValue')?.at(-1)).toEqual([undefined])
  })

  it('writes the number typed into the box of a spelling that reads as empty', async () => {
    // R1 of !247's first review, from its mutation M3: with the guard also
    // swallowing numbers, no test failed, because the only typing test
    // mounts on a saved `'5'`. Typing into the box of a saved `''` or
    // `null` — the main way a reader fills in an integer nothing was
    // saved for — must reach the saved state.
    for (const saved of ['', null] as (string | null)[]) {
      const wrapper = await mountSuspended(IntegerToolParameter, {
        props: { ...nPerm, modelValue: saved, variant: 'form' },
      })

      const box = wrapper.get('input')
      await box.setValue('6')
      await box.trigger('blur')

      expect(wrapper.emitted('update:modelValue')).toEqual([[6]])
    }
  })

  it('emits undefined for a box emptied after an edit the saved state took over', async () => {
    // R2 of !247's first review, from its mutations M6 and M8: the guard
    // could have read the value saved at mount, or treated a saved number
    // as empty, and this deletion would have been swallowed — the box
    // showing empty while the submission carried the edit. The guard must
    // read the current `modelValue`: once `Step.vue`'s v-model hands the
    // edit back, the saved value is the number `6`, which the read could
    // show, so emptying the box is a chosen deletion.
    const wrapper = await mountSuspended(IntegerToolParameter, {
      props: { ...nPerm, modelValue: '', variant: 'form' },
    })

    const box = wrapper.get('input')
    await box.setValue('6')
    await box.trigger('blur')
    await wrapper.setProps({ modelValue: 6 })

    await box.setValue('')
    await box.trigger('blur')

    expect(wrapper.emitted('update:modelValue')?.at(-1)).toEqual([undefined])
  })
})

describe('what an integer widget does with the tool\'s declared range', () => {
  // `n_perm` declares `min: 2, max: 20000`. reka-ui clamps whatever its box
  // holds into the bounds it is handed, on every blur (`applyInputValue` →
  // `clampInputValue`, `NumberFieldRoot.js:173-175` at reka-ui 2.10.1), so
  // a saved `'-1'` tabbed through submitted `2`, a value nobody chose
  // (#244). Galaxy never clamps a submitted value: it refuses one out of
  // range, naming the parameter (`InRangeValidator`, run through
  // `check_param` at invocation on both releases). So the box is handed no
  // bounds, a blur writes only what the reader changed, and what lies out
  // of range is said under the box instead (#244's design note, Option 3).

  it('keeps a saved value below the minimum through an untouched blur', async () => {
    // Hand-written: the recordings save `n_perm` as `'5'`. A saved value
    // outside the declared range comes from hand-written state, or from a
    // tool revision that narrowed its range after the workflow was saved.
    const wrapper = await mountSuspended(IntegerToolParameter, {
      props: { ...nPerm, modelValue: '-1', variant: 'form' },
    })
    const box = wrapper.get('input')
    expect(box.element.value).toBe('-1')

    await box.trigger('blur')
    expect(wrapper.emitted('update:modelValue')).toBeUndefined()
    expect(box.element.value).toBe('-1')
  })

  it('keeps each saved value #252 measured being clamped through an untouched blur', async () => {
    // The table of #252, measured by !247's review: each of these went back
    // as `2`, and the last as `20000`, after a tab through the box.
    for (const saved of ['1', '0', 1, '-3', '12345678901234567890']) {
      const wrapper = await mountSuspended(IntegerToolParameter, {
        props: { ...nPerm, modelValue: saved, variant: 'form' },
      })
      await wrapper.get('input').trigger('blur')
      expect(wrapper.emitted('update:modelValue'), `saved ${JSON.stringify(saved)}`).toBeUndefined()
    }
  })

  it('writes nothing for an untouched blur on a value in range either', async () => {
    // The same rule as #241's, widened from an empty box to any blur that
    // changes nothing: the box reads `'5'` as `5`, the blur hands `5` back,
    // and nothing is written, so the saved spelling stays the string it was.
    const wrapper = await mountSuspended(IntegerToolParameter, {
      props: { ...nPerm, modelValue: savedNPerm(), variant: 'form' },
    })
    await wrapper.get('input').trigger('blur')
    expect(wrapper.emitted('update:modelValue')).toBeUndefined()
  })

  it('emits a typed value outside the range as typed, for Galaxy to refuse', async () => {
    const wrapper = await mountSuspended(IntegerToolParameter, {
      props: { ...nPerm, modelValue: savedNPerm(), variant: 'form' },
    })
    const box = wrapper.get('input')

    await box.setValue('1')
    await box.trigger('blur')
    expect(wrapper.emitted('update:modelValue')?.at(-1)).toEqual([1])

    await box.setValue('20001')
    await box.trigger('blur')
    expect(wrapper.emitted('update:modelValue')?.at(-1)).toEqual([20001])
  })

  it('says under the box when the value lies outside the range', async () => {
    const wrapper = await mountSuspended(IntegerToolParameter, {
      props: { ...nPerm, modelValue: '-1', variant: 'form' },
    })
    expect(wrapper.get('[data-slot="error"]').text()).toBe('Must be between 2 and 20000')

    // A typed value out of range comes back through `Step.vue`'s `v-model`
    // as a number, and is said the same way.
    await wrapper.setProps({ modelValue: 20001 })
    expect(wrapper.get('[data-slot="error"]').text()).toBe('Must be between 2 and 20000')
  })

  it('follows the value after mount: says the range once it leaves it, and stops once it is back', async () => {
    // Mounted in range, so the message can only come from the value handed
    // back after an edit, not from the one saved at mount (!249, R2).
    const wrapper = await mountSuspended(IntegerToolParameter, {
      props: { ...nPerm, modelValue: savedNPerm(), variant: 'form' },
    })
    expect(wrapper.find('[data-slot="error"]').exists()).toBe(false)

    await wrapper.setProps({ modelValue: 1 })
    expect(wrapper.get('[data-slot="error"]').text()).toBe('Must be between 2 and 20000')

    await wrapper.setProps({ modelValue: 7 })
    expect(wrapper.find('[data-slot="error"]').exists()).toBe(false)
  })

  it('says nothing under the box for a value in range or an empty box', async () => {
    // The positive control above shows where the message would be. An empty
    // box is #241's case, not a value out of range, and the bounds
    // themselves are in range.
    for (const saved of ['5', '2', '20000', '', null]) {
      const wrapper = await mountSuspended(IntegerToolParameter, {
        props: { ...nPerm, modelValue: saved, variant: 'form' },
      })
      expect(wrapper.find('[data-slot="error"]').exists()).toBe(false)
    }
  })

  it('names only the bound a tool declares', async () => {
    // `conditional-repeat-runtime`'s `dist_thresh` declares `min: 0` and no
    // maximum (`max: null`).
    const distThresh = declaredParameter(loadFixture(FIXTURES.conditionalRepeatRuntime), '1', 'dist_thresh', 'integer')
    expect([distThresh.min, distThresh.max]).toEqual([0, null])

    // Galaxy sends `null` for the bound the tool's XML leaves out, so the
    // props generated from blendtype's type must take it: Vue checks a
    // prop's runtime type on mount and warns `Expected Number … got Null`
    // (#253).
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const wrapper = await mountSuspended(IntegerToolParameter, {
        props: { ...distThresh, modelValue: '-1', variant: 'form' },
      })
      expect(wrapper.get('[data-slot="error"]').text()).toBe('Must be at least 0')
      expect(propWarnings(warn)).toEqual([])
    }
    finally {
      warn.mockRestore()
    }
  })

  it.each([
    { declared: 'only a maximum', bounds: { min: null }, saved: '20001', message: 'Must be at most 20000' },
    { declared: 'only a maximum', bounds: { min: null }, saved: '-1', message: undefined },
    { declared: 'no bound', bounds: { min: null, max: null }, saved: '-1', message: undefined },
  ])('takes a tool declaring $declared without a prop warning, and says $message for $saved', async ({ bounds, saved, message }) => {
    // No recording has a `null` minimum (only `dist_thresh`'s maximum is
    // one), so `n_perm` stands in with its bounds dropped (#253, !267 R1).
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const wrapper = await mountSuspended(IntegerToolParameter, {
        props: { ...nPerm, ...bounds, modelValue: saved, variant: 'form' },
      })
      const error = wrapper.find('[data-slot="error"]')
      expect(error.exists() ? error.text() : undefined).toBe(message)
      expect(propWarnings(warn)).toEqual([])
    }
    finally {
      warn.mockRestore()
    }
  })

  it('takes a tool declaring no value without a prop warning', async () => {
    // Galaxy sends `value: null` for a number parameter with nothing to
    // send (#273). No recording has an integer that declares none (ClipKIT's
    // `gaps` is a float), so `n_perm` stands in with its value dropped. The
    // props generated from blendtype's type must take it: Vue checks a
    // prop's runtime type on mount and warns `Expected String … got Null`
    // (!310 R2).
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      await mountSuspended(IntegerToolParameter, {
        props: { ...nPerm, value: null, modelValue: '', variant: 'form' },
      })
      expect(propWarnings(warn)).toEqual([])
    }
    finally {
      warn.mockRestore()
    }
  })

  it('hands the box no bounds, so reka-ui has nothing to clamp to', async () => {
    // reka-ui reflects its bounds as `aria-valuemin`/`aria-valuemax` on the
    // box (`NumberFieldInput.js:103-104`); with none handed, neither is set.
    const wrapper = await mountSuspended(IntegerToolParameter, {
      props: { ...nPerm, modelValue: savedNPerm(), variant: 'form' },
    })
    const box = wrapper.get('input')
    expect(box.attributes('aria-valuemin')).toBeUndefined()
    expect(box.attributes('aria-valuemax')).toBeUndefined()
  })
})
