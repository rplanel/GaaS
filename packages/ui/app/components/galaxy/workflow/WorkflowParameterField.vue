<script setup lang="ts">
import type {
  GalaxyBooleanToolParameter,
  GalaxyFloatToolParameter,
  GalaxyIntegerToolParameter,
  GalaxySingleSelectToolParameter,
  GalaxyTextToolParameter,
} from 'blendtype'
import type { DescribedWorkflowParameter, StartAnalysisWorkflowParameterValue } from 'nuxt-galaxy'
import { computed } from '#imports'

/**
 * The field a Workflow parameter is given a value in on the Start form
 * (#324), edited with the widget a tool parameter of its type is edited
 * with, so the two read and behave alike.
 *
 * The outer `UFormField` carries the name the start schema reports a missing
 * value at, `workflowParameters.<step>`, so the error renders under the
 * widget, and the label, its required mark and "Optional" beside it, as a
 * dataset input's field does: only the text widget would say "Optional",
 * and none marks a value required, so the widget is handed no label of its
 * own (R5 of !326). A `color` or `directory_uri` one is typed as text, and a text one with
 * `restrictions` is chosen from them, and when optional can be cleared back to
 * no value, since its options are the restrictions only; `suggestions` are
 * #344's.
 */
export interface Props {
  stepId: string
  parameter: DescribedWorkflowParameter
  modelValue: StartAnalysisWorkflowParameterValue
}

const props = defineProps<Props>()
const emit = defineEmits<{ 'update:modelValue': [value: StartAnalysisWorkflowParameterValue] }>()

/** What every widget's props share: what a tool parameter declares beyond its type. */
const base = computed(() => ({
  name: `workflow-parameter-${props.stepId}`,
  // The outer field's: a second one inside would repeat it.
  label: '',
  argument: null,
  help: '',
  refresh_on_change: false,
  optional: props.parameter.optional,
  hidden: false,
  is_dynamic: false,
}))

const value = computed(() => props.modelValue)

/** What the value reads as in a box that holds text: nothing for no value. */
const spelling = computed(() => value.value === undefined || value.value === null ? '' : String(value.value))

const select = computed<GalaxySingleSelectToolParameter | undefined>(() => {
  const restrictions = props.parameter.restrictions
  if (props.parameter.type !== 'text' || restrictions === null || restrictions.length === 0) {
    return undefined
  }
  return {
    ...base.value,
    model_class: 'SelectToolParameter',
    type: 'select',
    multiple: false,
    display: null,
    textable: false,
    value: spelling.value === '' ? null : spelling.value,
    options: restrictions.map(option => [option.label, option.value, false]),
  }
})

const text = computed<GalaxyTextToolParameter>(() => ({
  ...base.value,
  model_class: 'TextToolParameter',
  type: 'text',
  // The outer field says "Optional"; the text widget would say it again.
  optional: false,
  value: spelling.value,
  area: false,
  datalist: [],
}))

const integer = computed<GalaxyIntegerToolParameter>(() => ({
  ...base.value,
  model_class: 'IntegerToolParameter',
  type: 'integer',
  min: null,
  max: null,
  value: spelling.value === '' ? null : spelling.value,
  area: false,
}))

const float = computed<GalaxyFloatToolParameter>(() => ({
  ...base.value,
  model_class: 'FloatToolParameter',
  type: 'float',
  min: null,
  max: null,
  value: spelling.value === '' ? null : spelling.value,
  area: false,
}))

const boolean = computed<GalaxyBooleanToolParameter>(() => ({
  ...base.value,
  model_class: 'BooleanToolParameter',
  type: 'boolean',
  value: typeof value.value === 'boolean' ? value.value : null,
  truevalue: 'true',
  falsevalue: 'false',
}))

/**
 * A float's box writes the text typed and a boolean's switch its spelling,
 * as Galaxy's tool form sends them; a Workflow parameter is sent as the
 * value it is, so Galaxy's check of its type reads a number and a boolean.
 * Text that is not a number is sent as typed, for Galaxy to refuse.
 */
function writeFloat(typed: string | number | null | undefined) {
  const trimmed = typeof typed === 'string' ? typed.trim() : typed
  if (trimmed === '' || trimmed === null || trimmed === undefined) {
    emit('update:modelValue', undefined)
    return
  }
  const number = Number(trimmed)
  emit('update:modelValue', Number.isFinite(number) ? number : trimmed)
}

function writeBoolean(written: string) {
  emit('update:modelValue', written === 'true')
}
</script>

<template>
  <UFormField
    :name="`workflowParameters.${stepId}`"
    :label="parameter.label"
    :required="!parameter.optional"
    :hint="parameter.optional ? 'Optional' : undefined"
    :data-testid="`workflow-parameter-${stepId}`"
  >
    <GalaxySelectToolParameter
      v-if="select"
      v-bind="select"
      :model-value="spelling"
      :clear="parameter.optional"
      variant="form"
      @update:model-value="(chosen: string | null) => emit('update:modelValue', chosen)"
    />
    <GalaxyIntegerToolParameter
      v-else-if="parameter.type === 'integer'"
      v-bind="integer"
      :model-value="value ?? null"
      variant="form"
      @update:model-value="(typed: number | undefined) => emit('update:modelValue', typed)"
    />
    <GalaxyFloatToolParameter
      v-else-if="parameter.type === 'float'"
      v-bind="float"
      :model-value="spelling"
      variant="form"
      @update:model-value="writeFloat"
    />
    <GalaxyBooleanToolParameter
      v-else-if="parameter.type === 'boolean'"
      v-bind="boolean"
      :model-value="typeof value === 'boolean' ? value : null"
      variant="form"
      @update:model-value="writeBoolean"
    />
    <GalaxyTextToolParameter
      v-else
      v-bind="text"
      :model-value="spelling"
      variant="form"
      @update:model-value="(typed: string) => emit('update:modelValue', typed)"
    />
  </UFormField>
</template>
