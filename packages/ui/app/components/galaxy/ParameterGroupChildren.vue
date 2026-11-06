<script setup lang="ts">
import type { GalaxyToolParameters, WorkflowConditionalParametersValue, WorkflowParameterValue } from 'blendtype'
import type { GalaxyToolInputComponent } from '../../composables/galaxy/useGalaxyToolInputComponent'
import { parameterGroupValue, parameterGroupWithChild, parametersSavedIn } from '#imports'

export interface Props {
  /**
   * The group's declared children: a step's offered parameters, a
   * conditional case's, a section's, a repeat's blueprint — handed over as
   * the site received them, which is the production filter's output (#97).
   */
  inputs: GalaxyToolParameters[]
  /**
   * The bag the group saved its children's values in: a step's
   * `tool_inputs`, a section's or a conditional's, one instance of a repeat.
   *
   * `WorkflowParameterValue` rather than the bag, for the reason the
   * section's and the repeat's are (#111): every child is rendered through
   * `<component :is>`, whose props Vue does not typecheck, so a narrower
   * declaration would be a promise nothing keeps.
   */
  modelValue: WorkflowParameterValue
  /**
   * Which widget renders one parameter, keyed by the parameter's name, as
   * `useGalaxyToolInputComponent` builds it. The step hands the map its
   * screen built for the whole workflow (#87); the other three sites build
   * their own. `undefined` means the map has not arrived, and a parameter
   * whose type resolves to no component renders as nothing at all — the
   * failure #101 and #113 were.
   */
  parametersInputsComponent?: Record<string, GalaxyToolInputComponent> | undefined
  variant?: 'form' | 'display'
  /**
   * What each row adds to the border every group's rows share. Each site's
   * own spacing and nothing a reader of another panel can name: the step's
   * panel and the conditional's case pad wider than a section's or a
   * repeat's box.
   */
  rowClass?: string
}

const props = withDefaults(defineProps<Props>(), {
  variant: 'form',
})

const emit = defineEmits<{ 'update:modelValue': [value: WorkflowConditionalParametersValue] }>()

/**
 * The bag the group saved, read as empty when the saved value is not one:
 * `nuxt-galaxy`'s rule, the one every group reads its bag with (#166).
 */
const saved = computed(() => parameterGroupValue(props.modelValue))

/**
 * Which widget renders one parameter — and the reason its props are not
 * typechecked (#111).
 *
 * #111 asked whether this template can typecheck what it hands a widget at
 * all, since a widget declaring `modelValue: string` received a `boolean`
 * for a whole release and nothing complained. Measured, both ways:
 *
 * - annotate this return as **one** concrete component and vue-tsc does
 *   check the props — it reports the very defect #111 is about, `Type
 *   'WorkflowParameterValue | undefined' is not assignable to type 'string'`
 *   on the binding below;
 * - annotate it as the **union** of the six widgets and vue-tsc reports
 *   nothing at all. Not an error about the union, nothing: the checking
 *   stops. So a union annotation would buy the look of a typed `:is` and
 *   none of the substance, which is worse than `unknown` because it reads
 *   as safe.
 *
 * And one concrete component is not available here. Which widget renders a
 * parameter is decided at run time from `param.type`, in
 * `useGalaxyToolInputComponent`; a `v-for` over `GalaxyToolParameters[]`
 * cannot narrow that discriminant per iteration into a distinct static
 * component, and `v-bind="input"` spreads the whole union regardless.
 * Spelling the six out as a `v-if` chain would typecheck them, and would put
 * back in this template the mapping #87 pulled out of two screens — and the
 * step's panel, which this component renders, serves both of them.
 *
 * **Decision: this class of bug stays test-caught.** What holds instead is
 * that a widget is driven from recorded payloads in test rather than from
 * hand-written values — a hand-written value is checked against the
 * declaration and so can only carry shapes the declaration already admits,
 * which is exactly how #111 went unseen — and that its `modelValue` declares
 * the type it really receives, so the declaration is honest even where
 * nothing reads it.
 *
 * `BooleanToolParameter` has been through that second half (#111),
 * `TextToolParameter` was written through it (#113), and `GalaxyConditional`
 * went through it in #182. The other four are
 * untouched and none of their declarations has been measured against a
 * recording: `modelValue` is `string` on `FloatToolParameter`,
 * `number` on `IntegerToolParameter`, `any` on `DataToolParameter`, and
 * `string` / `string[]` on `SelectToolParameter` — the last of which #111
 * did check, and a select's saved value really is a string or a list of
 * them on both releases.
 *
 * At least one of the rest is already contradicted by the payloads: the
 * recordings save every integer parameter as a **string**, `calin_threshold`
 * as `"2"` and `dist_thresh` `"4000"` on step 1 of
 * `conditional-repeat-runtime`, against `IntegerToolParameter`'s `number`.
 * Unaudited here because #111 scoped itself to the boolean.
 *
 * This note lived on `Step.vue` until #115 moved the loop here, and the
 * chain it describes runs through the section, the repeat and the
 * conditional's case just as it runs through the step's top level.
 */
function getComponent(input: GalaxyToolParameters) {
  return props.parametersInputsComponent?.[input.name]?.component
}

/**
 * One child's edit, written back as a new bag rather than into the one this
 * component was handed: `nuxt-galaxy`'s rule, so the level above hears of it
 * (#182), and #115's acceptance criterion. This is the only write in the
 * loop, and `ParameterGroupChildren.test.ts` is the pin: it hands this
 * component a **frozen** bag and reads the edit out of the emitted value,
 * where writing into the bag would throw.
 */
function setChild(name: string, value: WorkflowParameterValue) {
  emit('update:modelValue', parameterGroupWithChild(props.modelValue, name, value))
}
</script>

<template>
  <!--
    The loop #115 found in four copies — in `Step.vue`, `Conditional.vue`,
    `SectionToolParameter.vue` and `RepeatToolParameter.vue` — and this is
    the one that is left. It is also the recursion that puts a widget under
    a parameter at any depth: a section, a repeat and a conditional are
    rendered through the map like any widget, and each renders its own
    children through this component in turn.

    Only the parameters the group's bag names, one a reader has emptied
    included: `nuxt-galaxy`'s rule (#167), which says why.
  -->
  <div
    v-for="input in parametersSavedIn(inputs, saved)"
    :key="input.name"
    class="border-b border-[var(--ui-border)] last:border-none w-full"
    :class="rowClass"
  >
    <component
      :is="getComponent(input)"
      :model-value="saved[input.name]"
      :variant
      v-bind="input"
      @update:model-value="setChild(input.name, $event)"
    />
  </div>
</template>
