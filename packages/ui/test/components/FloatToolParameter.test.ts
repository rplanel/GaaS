import type { MockInstance } from 'vitest'
import { mountSuspended } from '@nuxt/test-utils/runtime'
import { describe, expect, it, vi } from 'vitest'
import { defineComponent, h } from 'vue'
import { declaredParameter, FIXTURES, loadFixture } from '../../../nuxt-galaxy/test/characterisation/fixtures'
import FloatToolParameter from '../../app/components/galaxy/FloatToolParameter.vue'

/** The `Invalid prop` warnings Vue printed through a spied `console.warn`. */
function propWarnings(warn: MockInstance<typeof console.warn>) {
  return warn.mock.calls.map(call => String(call[0])).filter(message => message.includes('Invalid prop'))
}

describe('floatToolParameter', () => {
  it('check props', async () => {
    const floatValue = '0.553'
    const min = 0
    const max = 1
    const component = await mountSuspended(FloatToolParameter, {

      props: {
        min,
        max,
        value: floatValue,
        area: false,
        variant: 'form',
        name: 'my-float-name-form',
        argument: '--test',
        hidden: false,
        refresh_on_change: false,
        optional: false,
        is_dynamic: false,
        modelValue: floatValue,
        label: 'input label',
        type: 'float',
        model_class: 'FloatToolParameter',
        help: 'help text',

      },
    })

    expect(component.html()).toContain('step="0.001"')
    // The tool's bounds are not handed to the box (#244, !249 R6).
    const box = component.get('input')
    expect(box.attributes('min')).toBeUndefined()
    expect(box.attributes('max')).toBeUndefined()
    expect(component.html()).toContain(`value="${floatValue}"`)
    expect(component.text()).toContain('input label')
    expect(component.text()).toContain('--test')
    expect(component.text()).toContain('help text')
    expect(component.html()).toContain('type="number"')
    expect(component.html()).toContain('name="my-float-name-form"')
  })
})

describe('what a float widget does with the tool\'s declared range', () => {
  // This box is the browser's own `<input type="number">`, which clamps
  // nothing, but handed `min`/`max` it runs the browser's range check: while
  // the step's panel is open, a value out of range makes the start form
  // invalid, and Run shows the browser's bubble and submits nothing, though
  // the same value is submitted once the panel is closed and the box
  // unmounted. So the box is handed none of the tool's bounds, like the
  // integer's: a value out of range stays as saved or typed and is
  // submitted, Galaxy refuses it at invocation (`InRangeValidator`), and what
  // lies out of range is said under the box beforehand (#244, !249 R6).
  function floatProps(modelValue: string, min = 0) {
    return {
      min,
      max: 1,
      value: '0.5',
      area: false,
      variant: 'form' as const,
      name: 'fraction',
      argument: '--fraction',
      hidden: false,
      refresh_on_change: false,
      optional: false,
      is_dynamic: false,
      modelValue,
      label: 'Fraction',
      type: 'float' as const,
      model_class: 'FloatToolParameter' as const,
      help: '',
    }
  }

  function mountFloat(modelValue: string, min = 0) {
    return mountSuspended(FloatToolParameter, { props: floatProps(modelValue, min) })
  }

  it('keeps a saved value out of range through an untouched blur', async () => {
    const wrapper = await mountFloat('-0.5')
    const box = wrapper.get('input')
    expect(box.element.value).toBe('-0.5')

    await box.trigger('blur')
    expect(wrapper.emitted('update:modelValue')).toBeUndefined()
    expect(box.element.value).toBe('-0.5')
  })

  it('says under the box when the value lies outside the range', async () => {
    const wrapper = await mountFloat('1.5')
    expect(wrapper.get('[data-slot="error"]').text()).toBe('Must be between 0 and 1')
  })

  it('says nothing under the box for a value in range or an empty box', async () => {
    for (const saved of ['0.5', '0', '1', '']) {
      const wrapper = await mountFloat(saved)
      expect(wrapper.find('[data-slot="error"]').exists()).toBe(false)
    }
  })

  // Galaxy sends `null` for a bound the tool's XML leaves out (#253), and
  // no recording has a float, so each bound's `null` is written here: the
  // props must take it without Vue's `Expected Number … got Null`, and the
  // message under the box must name only the bound that is declared.
  it.each([
    { declared: 'only a minimum', bounds: { min: 0, max: null }, saved: '-0.5', message: 'Must be at least 0' },
    { declared: 'only a maximum', bounds: { min: null, max: 1 }, saved: '1.5', message: 'Must be at most 1' },
    { declared: 'only a maximum', bounds: { min: null, max: 1 }, saved: '-5', message: undefined },
    { declared: 'no bound', bounds: { min: null, max: null }, saved: '-5', message: undefined },
  ])('takes a tool declaring $declared without a prop warning, and says $message for $saved', async ({ bounds, saved, message }) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const wrapper = await mountSuspended(FloatToolParameter, { props: { ...floatProps(saved), ...bounds } })
      const error = wrapper.find('[data-slot="error"]')
      expect(error.exists() ? error.text() : undefined).toBe(message)
      expect(propWarnings(warn)).toEqual([])
    }
    finally {
      warn.mockRestore()
    }
  })

  it('takes ClipKIT\'s `gaps`, which declares no value, without a prop warning', async () => {
    // Galaxy sends `value: null` for a number parameter with nothing to
    // send (#273), and `tool-availability` records it on ClipKIT's optional
    // float `gaps` at 26.1. The props generated from blendtype's type must
    // take it: Vue checks a prop's runtime type on mount and warns
    // `Expected String … got Null` (!310 R2).
    const gaps = declaredParameter(loadFixture(FIXTURES.toolAvailability), '2', 'gaps', 'float')
    expect(gaps.value).toBeNull()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      await mountSuspended(FloatToolParameter, { props: { ...gaps, modelValue: '', variant: 'form' } })
      expect(propWarnings(warn)).toEqual([])
    }
    finally {
      warn.mockRestore()
    }
  })

  it('says nothing for an empty box under a minimum above 0', async () => {
    // `Number('')` is `0`, which is out of a range starting at 0.1, so this
    // is where reading an empty spelling as a number would show (!249, R4).
    // `Number(' ')` is `0` as well, so a spelling of whitespace only is
    // trimmed before it is read (!249, R9).
    for (const saved of ['', ' ']) {
      const wrapper = await mountFloat(saved, 0.1)
      expect(wrapper.find('[data-slot="error"]').exists(), `saved ${JSON.stringify(saved)}`).toBe(false)
    }
  })

  it('follows the value after mount: says the range once it leaves it', async () => {
    // Mounted in range, so the message can only come from the value handed
    // back after an edit, not from the one saved at mount (!249, R3).
    const wrapper = await mountFloat('0.5')
    expect(wrapper.find('[data-slot="error"]').exists()).toBe(false)

    await wrapper.setProps({ modelValue: '1.5' })
    expect(wrapper.get('[data-slot="error"]').text()).toBe('Must be between 0 and 1')
  })

  it('lets a form holding a value out of range submit, so Run reaches Galaxy', async () => {
    // As the start form holds it: a `<form>` without `novalidate` and a
    // submit button. A whole number, so that happy-dom's step check (which
    // flags decimals such as `0.5` against a step of `0.1`) cannot answer
    // for the range check: `'2'` gets a step of 1.
    let submitted = 0
    const wrapper = await mountSuspended(defineComponent({
      setup: () => () => h('form', {
        onSubmit: (event: Event) => {
          event.preventDefault()
          submitted++
        },
      }, [
        h(FloatToolParameter, floatProps('2')),
        h('button', { type: 'submit' }, 'Run'),
      ]),
    }), { attachTo: document.body })

    const box = wrapper.get('input').element as HTMLInputElement
    expect(box.value).toBe('2')
    expect(box.validity.rangeOverflow).toBe(false)
    expect((wrapper.get('form').element as HTMLFormElement).checkValidity()).toBe(true)

    await wrapper.get('button').trigger('click')
    expect(submitted).toBe(1)
    expect(wrapper.get('[data-slot="error"]').text()).toBe('Must be between 0 and 1')
    wrapper.unmount()
  })
})

describe('what a float widget reads reactively', () => {
  it('follows a new help rather than the one it opened with', async () => {
    // R8 of !328's second review, the integer test's shape on the float:
    // the recorded `gaps` of `tool-availability`'s clipkit declares
    // `--gaps` and a long help, so the joined `': second help'` is what a
    // live hint shows.
    const gaps = declaredParameter(loadFixture(FIXTURES.toolAvailability), '2', 'gaps', 'float')
    const wrapper = await mountSuspended(FloatToolParameter, {
      props: { ...gaps, modelValue: '', variant: 'form' },
    })
    expect(wrapper.text()).toContain('--gaps:')

    await wrapper.setProps({ help: 'second help' })
    expect(wrapper.text()).toContain('--gaps: second help')
  })
})
