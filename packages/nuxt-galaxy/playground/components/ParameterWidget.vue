<script setup lang="ts">
import type { GalaxyToolParameters, WorkflowParameterValue } from 'blendtype'
import BooleanWidget from './BooleanWidget.vue'
import ConditionalWidget from './ConditionalWidget.vue'
import NumberWidget from './NumberWidget.vue'
import RepeatWidget from './RepeatWidget.vue'
import SectionWidget from './SectionWidget.vue'
import SelectWidget from './SelectWidget.vue'
import TextWidget from './TextWidget.vue'

/**
 * The widget for one parameter, chosen by its type: the second UI's own map
 * from a parameter type to what renders it (#167). ADR 0009 keeps
 * `@gaas/ui`'s map in `@gaas/ui`, so a UI built on `nuxt-galaxy` alone
 * writes its own.
 *
 * A `data` or `data_collection` parameter has no widget, here or in
 * `@gaas/ui`'s form: both are fed by an edge, and `offeredToolInputs`
 * drops them at every depth before any widget is chosen (#97, #114).
 *
 * Each widget is labelled `label || name`. Galaxy sends `label: ''` for a
 * parameter the tool declares without one, and its form shows the name then
 * (`FormInputs.vue`, on both releases).
 */
const props = defineProps<{
  parameter: GalaxyToolParameters
  /**
   * What the revision saved for the parameter, or the reader's edit of it.
   * `undefined` is a name the bag holds with nothing under it, which
   * `parametersSavedIn` still offers a widget for.
   */
  modelValue: WorkflowParameterValue | undefined
  /**
   * Shown and never written, as a conditional's test parameter is. Only a
   * select or a boolean can be one, so only their widgets take it. 26.1
   * asserts so (`tools/__init__.py:1967`), and 22.05 reads the test
   * parameter's `legal_values` (`:1435`), which only those two define.
   */
  disabled?: boolean
}>()

const emit = defineEmits<{ 'update:modelValue': [value: WorkflowParameterValue] }>()

/**
 * The value each widget shows. An `undefined` is shown as `null` is: no
 * option chosen, no text or number, an unticked box, a group with nothing in
 * it. Nothing is written back until the reader edits, so the model keeps its
 * `undefined`, and the encoder still leaves it out. No widget of this UI
 * writes `undefined`, so only a model edited elsewhere could hold one.
 */
const shown = computed(() => props.modelValue ?? null)
</script>

<template>
  <BooleanWidget
    v-if="parameter.type === 'boolean'"
    :parameter="parameter"
    :model-value="shown"
    :disabled="disabled"
    @update:model-value="emit('update:modelValue', $event)"
  />
  <SelectWidget
    v-else-if="parameter.type === 'select'"
    :parameter="parameter"
    :model-value="shown"
    :disabled="disabled"
    @update:model-value="emit('update:modelValue', $event)"
  />
  <NumberWidget
    v-else-if="parameter.type === 'integer' || parameter.type === 'float'"
    :parameter="parameter"
    :model-value="shown"
    @update:model-value="emit('update:modelValue', $event)"
  />
  <TextWidget
    v-else-if="parameter.type === 'text'"
    :parameter="parameter"
    :model-value="shown"
    @update:model-value="emit('update:modelValue', $event)"
  />
  <SectionWidget
    v-else-if="parameter.type === 'section'"
    :parameter="parameter"
    :model-value="shown"
    @update:model-value="emit('update:modelValue', $event)"
  />
  <RepeatWidget
    v-else-if="parameter.type === 'repeat'"
    :parameter="parameter"
    :model-value="shown"
    @update:model-value="emit('update:modelValue', $event)"
  />
  <ConditionalWidget
    v-else-if="parameter.type === 'conditional'"
    :parameter="parameter"
    :model-value="shown"
    @update:model-value="emit('update:modelValue', $event)"
  />
</template>
