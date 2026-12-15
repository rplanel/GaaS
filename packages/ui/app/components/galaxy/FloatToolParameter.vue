<script setup lang="ts">
import type { GalaxyFloatToolParameter } from 'blendtype'
import type { ParameterFieldProps } from '../../types/parameterField'
import { useVModel } from '@vueuse/core'
import { countDecimals } from '../../utils'

export interface GalaxyFloatToolParameterProps
  extends GalaxyFloatToolParameter, ParameterFieldProps {
  modelValue: string
  variant?: 'form' | 'display'
}
const props = withDefaults(defineProps<GalaxyFloatToolParameterProps>(), {
  optional: false,
  variant: 'form',
})
const emit = defineEmits(['update:modelValue'])

const min = toRef(() => props.min)
const max = toRef(() => props.max)

const proxyValue = useVModel(props, 'modelValue', emit)
const { hint: help } = useGalaxyHint(toRef(() => props.help), toRef(() => props.argument))

/**
 * What the box says under itself when its value lies outside the range the
 * tool declares (#244). The box is handed none of the tool's bounds, like
 * the integer's: given `min` or `max`, the browser's own range check
 * makes the start form invalid while the step's panel is open, so Run shows
 * the browser's bubble and submits nothing, while the same value is
 * submitted once the panel is closed and the box unmounted. Without them, a
 * value out of range stays as saved or typed and is submitted, Galaxy
 * refuses it at invocation (`InRangeValidator`), and this says so ahead of
 * the submission. A spelling that names no number says nothing here.
 */
const rangeMessage = computed(() => {
  const spelling = String(proxyValue.value ?? '').trim()
  const value = spelling === '' ? null : Number(spelling)
  return numberParameterRangeMessage(value, min.value, max.value)
})

const step = computed(() => {
  const defaultValue = toValue(proxyValue)
  const numberDecimal = countDecimals(Number.parseFloat(defaultValue))
  return Number.parseFloat(`1e-${numberDecimal}`)
})
</script>

<template>
  <div class="flex flex-row w-full">
    <div class="text-[var(--ui-color-info-300)] self-center mx-2">
      <UIcon
        size="22"
        name="i-mdi:decimal"
      />
    </div>
    <div class="mx-2">
      <USeparator orientation="vertical" />
    </div>
    <div
      v-if="variant === 'form'"
      class="self-center mx-2"
    >
      <UFormField
        :name="fieldName"
        :label
        :required
        :hint
        :help
        :error="rangeMessage"
      >
        <UInput
          v-model="proxyValue"
          :step
          type="number"
          :name
        />
      </UFormField>
    </div>
    <div
      v-if="variant === 'display'"
      class="flex flex-row gap-2 mx-2 w-full"
    >
      <div class="font-medium text-wrap self-center">
        {{ label }}
      </div>
      <div class="">
        <USeparator orientation="vertical" />
      </div>
      <div class="">
        <UBadge color="primary" class="self-center">
          {{ proxyValue }}
        </UBadge>
      </div>
    </div>
  </div>
</template>
