<script setup lang="ts">
import type { GalaxyIntegerToolParameter, WorkflowParameterValue } from 'blendtype'
import type { ParameterFieldProps } from '../../types/parameterField'

export interface GalaxyIntegerToolParameterProps
  extends GalaxyIntegerToolParameter, ParameterFieldProps {
  /**
   * What the revision saved for this parameter, which is one value of
   * `DescribedStep.tool_inputs` — and for an integer a **string**, on both
   * releases: neither `IntegerToolParameter` nor `FloatToolParameter`
   * overrides `to_json`, which is `unicodify(value)` (`basic.py:279-281` at
   * 26.1; at 22.05 the inherited `SimpleTextToolParameter.to_json`, `:335-341`,
   * same for a value that has one). So the recordings carry `n_perm` as `'5'`
   * on step 4 of `ccqtl-today` and `dist_thresh` as `"4000"` on step 1 of
   * `conditional-repeat-runtime`, and an integer nothing was saved for is
   * `''` at 22.05, `null` at 26.1. Galaxy reads either spelling back through
   * `to_python`, which is `int(value)`.
   *
   * Declared `number` until #112, so `<component :is>` — which checks no
   * prop type (#111, the measurement on `Step.vue`'s `getComponent`) — was
   * passing every recorded integer against a declaration the payloads
   * contradict and nothing corrected.
   *
   * And wide on purpose, as the boolean's is (#111) and the section's and
   * the conditional's are (#182): what a step hands a widget is decided by
   * the step's saved state, and no narrower member is enforced at the
   * `<component :is>` call site, so a declaration narrower than the
   * saved-value type would be a promise nothing keeps.
   */
  modelValue: WorkflowParameterValue
  variant: 'form' | 'display'
}
const props = withDefaults(defineProps<GalaxyIntegerToolParameterProps>(), {
  optional: false,
})
const emit = defineEmits<{ 'update:modelValue': [value: number | undefined] }>()
const { label, variant } = props
const { hint: help } = useGalaxyHint(props.help, props.argument)

/**
 * What the box holds: the number of the saved value when it has one, and
 * nothing when it does not.
 *
 * `UInputNumber` declares `modelValue: number | null` (reka-ui's
 * `NumberFieldRootProps`), so the saved string cannot be handed to it as it
 * stands — and should not be, because reka-ui reads the 22.05 spelling of an
 * unset integer, `''`, as a number: `isNaN('')` is `false`, since
 * `Number('')` is `0`, so the box would show and submit a `0` the author
 * never saved (#232). Whitespace reads the same way — `Number(' ')` is `0`
 * too — and reka-ui's box takes any spelling `Number` parses: `'5.5'`,
 * `'1e3'` and `'0x10'` all read as numbers, though Galaxy reads a saved
 * integer back through `int(value)`, which refuses each of them. So the
 * box takes only a decimal integer's spelling, the one `int(value)`
 * accepts, with the whitespace around it set aside as `int` sets it aside
 * too — and reads everything else as empty: the unset spellings (`''` at
 * 22.05, `null` at 26.1), a bare `abc`, and the spellings that name a
 * number Galaxy cannot use.
 */
function numberInBox(saved: WorkflowParameterValue): number | null {
  if (typeof saved === 'number')
    return saved
  if (typeof saved === 'string') {
    const spelling = saved.trim()
    if (/^[+-]?\d+$/.test(spelling))
      return Number(spelling)
  }
  return null
}

/**
 * What an edit writes back, and what a touch does not write. Not one of
 * `nuxt-galaxy`'s rules (#166) and not published by `blendtype` either:
 * the plain box of the second UI shows a saved string as typed, so this
 * is what this widget's box holds, not what a saved integer means. An
 * edit is written back as reka-ui parses it — the number typed, or
 * `undefined` for a box emptied on a saved spelling the read could show,
 * which the encoder leaves out so Galaxy substitutes the tool's own
 * default (#187). A blur that leaves the box empty on a spelling that
 * already reads as empty writes nothing (#241): reka-ui's blur runs
 * `applyInputValue` on whatever the box holds, and for empty text that
 * hands `undefined` — passing that on would leave the parameter out of
 * the submission, an absence nobody chose, where untouched it carried the
 * saved spelling and Galaxy refused it loudly. So a blur on the empty box
 * is a write only when the reader put a number in it, and a saved
 * spelling that reads as empty — `''` at 22.05, `null` at 26.1, a
 * hand-written one, a `RuntimeValue` marker — stays what it was
 * (`CONTEXT.md`, *Absent value*; the marker's untouched blur therefore
 * does not cut a connection's feed, #234).
 *
 * The same holds for any blur that changes nothing (#244, #252): a blur whose
 * value equals what the saved spelling already reads as writes nothing, so
 * an untouched `'5'` stays the string Galaxy wrote and an untouched `'-1'`
 * under a minimum of 2 stays `'-1'`. That is why the box is handed none of
 * the tool's bounds: reka-ui clamps whatever it holds into the bounds it is
 * given on every blur (`applyInputValue` → `clampInputValue`,
 * `NumberFieldRoot.js:173-175` at reka-ui 2.10.1), so the setter would
 * receive `2` whether the reader typed `2`, typed `1` or typed nothing, and
 * no comparison could tell them apart. Galaxy itself never clamps a
 * submitted value: it refuses one out of range, naming the parameter
 * (`InRangeValidator`, run through `check_param` at invocation on both
 * releases). So a typed `1` is submitted as `1`, and what lies out of range
 * is said under the box instead (`rangeMessage`).
 */
const proxyValue = computed<number | null>({
  get: () => numberInBox(props.modelValue),
  set: (value) => {
    if ((value ?? null) === numberInBox(props.modelValue))
      return
    emit('update:modelValue', value ?? undefined)
  },
})

/** What the box says under itself when its value lies outside the range. */
const rangeMessage = computed(() =>
  numberParameterRangeMessage(numberInBox(props.modelValue), props.min, props.max),
)
</script>

<template>
  <div class="flex flex-row w-full">
    <div class="text-[var(--ui-color-info-300)] self-center mx-2">
      <UIcon
        size="22"
        name="i-carbon:character-integer"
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
        <UInputNumber
          v-model="proxyValue"
          :step="1"
        />
      </UFormField>
    </div>
    <div
      v-if="variant === 'display'"
      class="flex flex-row gap-2 mx-2 w-full"
    >
      <div class="font-medium self-center text-wrap">
        {{ label }}
      </div>
      <div>
        <USeparator orientation="vertical" />
      </div>
      <div class="self-center">
        <UBadge color="primary">
          {{ proxyValue }}
        </UBadge>
      </div>
    </div>
  </div>
</template>

<style></style>
