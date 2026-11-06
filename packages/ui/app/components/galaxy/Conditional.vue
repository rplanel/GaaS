<script setup lang="ts">
import type { GalaxyConditionalParameter, WorkflowConditionalParametersValue, WorkflowParameterValue } from 'blendtype'
import { conditionalCaseInputs, parameterGroupValue } from '#imports'
import { useGalaxyToolInputComponent } from '../../composables/galaxy/useGalaxyToolInputComponent'

export interface GalaxyConditionalParameterProps
  extends GalaxyConditionalParameter {
  /**
   * The bag the revision saved under the conditional's name: the test
   * parameter, `__current_case__`, and whatever the case holds, which is not
   * only strings (a boolean, a repeat, a `ConnectedValue` marker, another
   * conditional).
   *
   * `WorkflowParameterValue` rather than the bag itself, for the reason the
   * section's is (#111): `<component :is>` does not typecheck what it
   * passes, so a narrower declaration would be a promise nothing keeps.
   */
  modelValue: WorkflowParameterValue
  variant?: 'form' | 'display'
}

const props = withDefaults(defineProps<GalaxyConditionalParameterProps>(), {
  variant: 'form',
})

const emit = defineEmits<{ 'update:modelValue': [value: WorkflowConditionalParametersValue] }>()
const variant = toRef(() => props.variant)
const { hint } = useGalaxyHint(
  props.test_param.help,
  props.test_param.argument,
)

/**
 * The bag the conditional saved, read as empty when the saved value is not
 * one: `nuxt-galaxy`'s rule (#166).
 */
const saved = computed(() => parameterGroupValue(props.modelValue))

/**
 * What heads the conditional: the test parameter's label, or its name when
 * the tool gave it none, which Galaxy sends as `''`. Galaxy's form reads it
 * so from 26.1 on (`FormInputs.vue`); 22.05 shows the label alone (#182).
 */
const heading = computed(() => props.test_param.label || props.test_param.name)

const selectedInputs = computed(() => conditionalCaseInputs(props, props.modelValue))
const { inputComponentsObject: inputTestParamComponents }
  = useGalaxyToolInputComponent([props.test_param])

const inputConditionalComponents = computed(() => {
  const { inputComponentsObject } = useGalaxyToolInputComponent(
    toValue(selectedInputs),
  )
  return toValue(inputComponentsObject)
})
</script>

<template>
  <div>
    <!--
      No item label: the header is the default slot, which replaces it with
      the test parameter's read-only widget, printing `heading` and the
      chosen option.
    -->
    <UAccordion
      :items="[{}]" :ui="{
        body: 'text-sm px-1 pt-1 pb-0',
        trigger: 'py-0',
      }"
    >
      <template #default>
        <!--
          Read, never written back: the case is not switched (#94), and a
          test parameter written alone would leave `__current_case__` and
          the case's parameters on the old case.
        -->
        <component
          :is="inputTestParamComponents?.[props?.test_param.name]?.component"
          :model-value="saved[props.test_param.name]"
          v-bind="props.test_param"
          :label="heading"
          :hint :disabled="true"
          variant="display"
        />
      </template>
      <template #body>
        <div v-if="selectedInputs && inputConditionalComponents" class="mx-5 grid grid-flow-row gap-3">
          <!--
            Only the parameters of the case the bag names, as the section, the
            repeat and `Step.vue` offer theirs: `nuxt-galaxy`'s rule (#185,
            #167), which says why. The loop itself is
            `ParameterGroupChildren`'s (#115); what stays here is choosing the
            case, and an edit inside it passed up as a new bag (#182).
          -->
          <GalaxyParameterGroupChildren
            :inputs="selectedInputs"
            :model-value="saved"
            :parameters-inputs-component="inputConditionalComponents"
            :variant
            row-class="px-4 py-5 mx-5"
            @update:model-value="emit('update:modelValue', $event)"
          />
        </div>
      </template>
    </UAccordion>
  </div>
</template>
