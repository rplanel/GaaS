<script setup lang="ts">
import type { GalaxySectionToolParameter, WorkflowConditionalParametersValue, WorkflowParameterValue } from 'blendtype'
import { parameterGroupValue } from '#imports'
import { useGalaxyToolInputComponent } from '../../composables/galaxy/useGalaxyToolInputComponent'

export interface GalaxySectionToolParameterProps
  extends GalaxySectionToolParameter {
  /**
   * The bag the revision saved under this section's name — `settings`, and
   * then `settings.attc_settings` one level in.
   *
   * `WorkflowParameterValue` rather than the bag itself, because that is what
   * really arrives: the children are rendered through `<component :is>`
   * (`ParameterGroupChildren` since #115, the step's panel before it), whose
   * props Vue does not typecheck, so a declaration narrower than the
   * saved-value type would be one nothing enforces and nothing corrects
   * (#111). What a section is *handed* is decided by the step's saved state,
   * and nothing guarantees a section's name holds an object there.
   */
  modelValue: WorkflowParameterValue
  variant?: 'form' | 'display'
}

const props = withDefaults(defineProps<GalaxySectionToolParameterProps>(), {
  variant: 'form',
})

const emit = defineEmits<{ 'update:modelValue': [value: WorkflowConditionalParametersValue] }>()

/**
 * The bag the section saved, and the reason anything else reads it right:
 * `nuxt-galaxy`'s rules, which say why a non-bag reads as empty and why a
 * nested section has to hand its parent a new value (#166).
 */
const saved = computed(() => parameterGroupValue(props.modelValue))

const { inputComponentsObject } = useGalaxyToolInputComponent(toRef(() => props.inputs))

const { hint } = useGalaxyHint(props.help)
</script>

<template>
  <div class="w-full" :data-testid="`section-${name}`">
    <div class="flex flex-row items-center gap-2 mx-2">
      <UIcon
        size="22"
        name="i-lucide:folder"
        class="text-[var(--ui-color-info-300)]"
      />
      <USeparator orientation="vertical" />
      <div class="font-medium text-wrap">
        {{ title ?? name }}
      </div>
    </div>
    <!--
      Always on screen, `expanded` notwithstanding. It is a presentation hint
      and all four recorded sections declare it `false`, so honouring it would
      put every parameter #101 exists to reveal behind a click — including,
      in the read-only panel, values whose whole purpose is to be read.
    -->
    <p v-if="hint" class="text-sm opacity-60 mx-2 mt-1 text-wrap">
      {{ hint }}
    </p>
    <div class="ms-4 ps-2 border-s border-[var(--ui-border)] mt-2">
      <!--
        Only the parameters the section's bag names, as `Step.vue` and the
        repeat offer theirs: `nuxt-galaxy`'s rule (#167). The loop itself is
        `ParameterGroupChildren`'s (#115); what stays here is the section's
        own bag, and an edit inside it passed up as a new bag, so a section
        nested in another is heard by its parent (#166).
      -->
      <GalaxyParameterGroupChildren
        :inputs="inputs"
        :model-value="saved"
        :parameters-inputs-component="inputComponentsObject"
        :variant
        row-class="px-2 py-3"
        @update:model-value="emit('update:modelValue', $event)"
      />
    </div>
  </div>
</template>
