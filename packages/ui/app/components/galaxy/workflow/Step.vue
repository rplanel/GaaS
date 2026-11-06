<script setup lang="ts">
import type { GalaxyToolParameters, WorkflowConditionalParametersValue, WorkflowToolParameters } from 'blendtype'
import type { DescribedStep } from 'nuxt-galaxy'
import type { GalaxyToolInputComponent } from '../../../composables/galaxy/useGalaxyToolInputComponent'

export interface Props {
  variant?: 'form' | 'display'
  workflowStep: MaybeRef<DescribedStep | undefined>
  toolParameters: GalaxyToolParameters[] | undefined
  parametersInputsComponent:
    | Record<string, GalaxyToolInputComponent>
    | undefined
  /**
   * The values the revision was saved with, which is `DescribedStep.tool_inputs`
   * handed straight on. Named rather than spelled out: this used to carry its
   * own copy of `WorkflowParameterValue`, and the copy went stale the moment
   * #102 found that a saved value can also be a number, a boolean, `null` or
   * a repeat's instances.
   */
  workflowParametersModel: WorkflowToolParameters | undefined
}

const props = withDefaults(defineProps<Props>(), {
  variant: 'form',
})

const workflowStep = toRef(() => props.workflowStep)
const toolParameters = toRef(() => props.toolParameters)
const workflowParametersModel = toRef(() => props.workflowParametersModel)
const parametersInputsComponent = toRef(() => props.parametersInputsComponent)

/**
 * Where an edit lands: the step's panel is the leaf of the write chain.
 * Every level below — the group's child rendering, and the section, the
 * repeat or the conditional inside it — hands its edit up as a **new bag**
 * (#115), and here the edit joins the rest of the model, in place, in the
 * same object the run panel holds under the step's id and reads at submit.
 *
 * Applying the emitted bag as a replacement instead would need every screen
 * that renders this panel to wire a handler for it, for no reader-visible
 * difference: `Step.test.ts` drives the whole chain from the step down and
 * reads the edit out of the model object, and is #115's acceptance
 * criterion for passing unchanged. The bag replaces the model's own keys
 * only — it is a spread of the model plus one written child — so the
 * assign is the one write the loop used to make, under every name at once
 * rather than one.
 */
function writeBack(bag: WorkflowConditionalParametersValue) {
  const model = props.workflowParametersModel
  if (model !== undefined) {
    Object.assign(model, bag)
  }
}
</script>

<template>
  <div
    v-if="workflowStep && toolParameters"
    class="grid grid-flow-row"
  >
    <!--
      Only the parameters the step's saved values name, one a reader has
      emptied included: `nuxt-galaxy`'s rule (#167), which says why. The
      loop itself — the children of a parameter group, each through the
      map — is `ParameterGroupChildren`'s alone, shared with the section,
      the repeat and the conditional's case (#115), and the note on why
      its `<component :is>` props are not typechecked moved with it (#111).
    -->
    <GalaxyParameterGroupChildren
      v-if="workflowParametersModel"
      :model-value="workflowParametersModel"
      :inputs="toolParameters"
      :parameters-inputs-component
      :variant
      row-class="px-4 py-5 grow-1"
      @update:model-value="writeBack"
    />
  </div>
</template>
