import { mountSuspended } from '@nuxt/test-utils/runtime'
import { describe, expect, it } from 'vitest'
import FloatToolParameter from '../../app/components/galaxy/FloatToolParameter.vue'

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
    expect(component.html()).toContain(`min="${min}"`)
    expect(component.html()).toContain(`max="${max}"`)
    expect(component.html()).toContain(`value="${floatValue}"`)
    expect(component.text()).toContain('input label')
    expect(component.text()).toContain('--test')
    expect(component.text()).toContain('help text')
    expect(component.html()).toContain('type="number"')
    expect(component.html()).toContain('name="my-float-name-form"')
  })
})

describe('what a float widget does with the tool\'s declared range', () => {
  // Unlike the integer's reka-ui box, this box is the browser's own
  // `<input type="number">`, whose value sanitization does not clamp to
  // `min`/`max` (the HTML standard clamps only `type="range"`): a saved value
  // out of range stays as saved, and Galaxy refuses it at invocation
  // (`InRangeValidator`). So the bounds stay on the box, for its arrows, and
  // what lies out of range is said under it, as the integer's is (#244).
  function mountFloat(modelValue: string, min = 0) {
    return mountSuspended(FloatToolParameter, {
      props: {
        min,
        max: 1,
        value: '0.5',
        area: false,
        variant: 'form',
        name: 'fraction',
        argument: '--fraction',
        hidden: false,
        refresh_on_change: false,
        optional: false,
        is_dynamic: false,
        modelValue,
        label: 'Fraction',
        type: 'float',
        model_class: 'FloatToolParameter',
        help: '',
      },
    })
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

  it('says nothing for an empty box under a minimum above 0', async () => {
    // `Number('')` is `0`, which is out of a range starting at 0.1, so this
    // is where reading an empty spelling as a number would show (!249, R4).
    const wrapper = await mountFloat('', 0.1)
    expect(wrapper.find('[data-slot="error"]').exists()).toBe(false)
  })

  it('follows the value after mount: says the range once it leaves it', async () => {
    // Mounted in range, so the message can only come from the value handed
    // back after an edit, not from the one saved at mount (!249, R3).
    const wrapper = await mountFloat('0.5')
    expect(wrapper.find('[data-slot="error"]').exists()).toBe(false)

    await wrapper.setProps({ modelValue: '1.5' })
    expect(wrapper.get('[data-slot="error"]').text()).toBe('Must be between 0 and 1')
  })
})
