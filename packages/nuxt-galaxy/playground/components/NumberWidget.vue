<script setup lang="ts">
import type { GalaxyFloatToolParameter, GalaxyIntegerToolParameter, WorkflowParameterValue } from 'blendtype'

const props = defineProps<{
  parameter: GalaxyIntegerToolParameter | GalaxyFloatToolParameter
  modelValue: WorkflowParameterValue
}>()

const emit = defineEmits<{ 'update:modelValue': [value: string] }>()

/**
 * The number as typed, a string, which is how the revision saves one and
 * what Galaxy's own form sends: its `FormNumber.vue` binds a `b-form-input`
 * without the `number` prop on both releases. Galaxy reads it with
 * `int(value)` or `float(value)` (`basic.py:515` and `:588` at 26.1, `:427`
 * and `:501` at 22.05). `@gaas/ui`'s number widgets write a number instead,
 * which Galaxy reads the same.
 */
function typed(event: Event) {
  emit('update:modelValue', (event.target as HTMLInputElement).value)
}

/**
 * What the box says under itself when its value lies outside the range the
 * tool declares, by the rule `@gaas/ui`'s number widgets use too (#244). The
 * box is handed none of the tool's bounds, like `@gaas/ui`'s boxes: given
 * `min` or `max`, the browser's own range check would make the start form
 * invalid and Run would submit nothing. Without them, a value out of range
 * stays as saved or typed and is submitted, Galaxy refuses it at invocation
 * (`InRangeValidator`), and this says so beforehand.
 */
const rangeMessage = computed(() => {
  const spelling = typeof props.modelValue === 'number' || typeof props.modelValue === 'string'
    ? String(props.modelValue).trim()
    : ''
  return numberParameterRangeMessage(spelling === '' ? null : Number(spelling), props.parameter.min, props.parameter.max)
})
</script>

<template>
  <p>
    <label>
      <span>{{ parameter.label || parameter.name }}</span>
      <!-- `any` for a float, so that the browser refuses no decimal. -->
      <input
        type="number"
        :value="modelValue"
        :step="parameter.type === 'integer' ? 1 : 'any'"
        @input="typed"
      >
    </label>
    <small v-if="rangeMessage">{{ rangeMessage }}</small>
  </p>
</template>
