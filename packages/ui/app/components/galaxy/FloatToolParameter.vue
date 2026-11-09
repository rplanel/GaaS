<script setup lang="ts">
import type { GalaxyFloatToolParameter } from 'blendtype'
import { useVModel } from '@vueuse/core'
import { countDecimals } from '../../utils'

export interface GalaxyFloatToolParameterProps
  extends GalaxyFloatToolParameter {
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
const { hint } = useGalaxyHint(props.help, props.argument)

/**
 * What the box says under itself when its value lies outside the range the
 * tool declares (#244). The browser's number box keeps a value out of range
 * as it is (only `type="range"` clamps), and Galaxy refuses one at
 * invocation, so the reader is told ahead of the submission. A spelling that
 * names no number says nothing here.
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
        :label
        :help="hint"
        :error="rangeMessage"
      >
        <UInput
          v-model="proxyValue"
          :step
          type="number"
          :min
          :max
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
