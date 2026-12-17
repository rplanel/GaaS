<script setup lang="ts">
import type { StateLook } from '../../../utils/stateLook'
import type { StepState } from '../../../utils/stepStateLook'
import type { GraphDirection, WorkflowGraphNodeData } from '../../../utils/workflowGraph'
import { computed } from '#imports'
import { Handle } from '@vue-flow/core'
import { stepKind } from '../../../utils/stepKind'
import { anchorAlong, handleSides } from '../../../utils/workflowGraph'

/**
 * One step on the workflow graph: its anchors, its kind, what it is doing,
 * its name and its tool. The canvas around it owns the levels, the selection
 * and the fit, and tells this component only what to draw.
 */

/** How a step's step state is drawn, resolved once per render by the canvas. */
export interface GraphStepDrawing {
  readonly state: StepState
  readonly look: StateLook | null
  /** The colour down the node's side; `transparent` when unmarked. */
  readonly accent: string
  /** The job counts of a step that ran as several jobs, or `null`. */
  readonly summary: string | null
}

const props = defineProps<{
  stepId: string
  data: WorkflowGraphNodeData
  /** Given for every step the canvas draws; a step with no step state is drawn unmarked. */
  drawing?: GraphStepDrawing
  selected: boolean
  direction: GraphDirection
}>()

const emit = defineEmits<{
  /** The reader asked to draw this subworkflow's own graph. */
  open: []
}>()

/**
 * Where the anchors sit, which is what routes an edge: Vue Flow falls back
 * to bottom-and-top for a handle it cannot place, which draws the edge round
 * the outside of its node.
 */
const sides = computed(() => handleSides(props.direction))

/**
 * The anchors on one side: one per output, and one per input something
 * feeds, so the edges of a fan-in arrive at separate points rather than as
 * one line. Always at least one: a node with no handle is one Vue Flow can
 * route no edge to, so a single-step workflow would render handle-less and
 * then refuse an edge the moment something fed it.
 */
function anchorsOn(side: 'source' | 'target'): string[] {
  if (side === 'target' && !props.data.acceptsInput) {
    return []
  }
  const named = side === 'source' ? props.data.sourceHandles : props.data.targetHandles
  return named.length > 0 ? named : ['']
}

const targets = computed(() => anchorsOn('target'))
const sources = computed(() => anchorsOn('source'))

/**
 * Where one of several anchors sits along its side. Vue Flow stacks every
 * handle of a side at the same point unless told otherwise.
 */
function anchorOffset(index: number, count: number): Record<string, string> {
  const offset = `${anchorAlong(index, count) * 100}%`
  return sides.value.along === 'height' ? { top: offset } : { left: offset }
}

const kind = computed(() => stepKind(props.data.step.type))
</script>

<template>
  <!--
    `border-s-4` is always drawn and only its colour changes, so marking a
    step does not change its width and the graph does not reflow when an
    invocation starts.
  -->
  <div
    class="size-full rounded-[calc(var(--ui-radius)*2)] ring bg-default px-3 py-2 text-left border-s-4"
    :class="selected ? 'ring-2 ring-primary' : 'ring-default'"
    :style="{ borderInlineStartColor: drawing?.accent }"
    :data-testid="`workflow-node-${stepId}`"
    :data-state="drawing?.state"
  >
    <Handle
      v-for="(inputName, index) in targets"
      :id="inputName || undefined"
      :key="`target-${inputName}`"
      type="target"
      :position="sides.target"
      :style="anchorOffset(index, targets.length)"
    />
    <Handle
      v-for="(outputName, index) in sources"
      :id="outputName || undefined"
      :key="`source-${outputName}`"
      type="source"
      :position="sides.source"
      :style="anchorOffset(index, sources.length)"
    />

    <div class="flex items-center justify-between gap-2">
      <!-- The glossary's word for the kind of step, never Galaxy's identifier. -->
      <UBadge
        size="xs"
        variant="subtle"
        :color="kind.color"
        :icon="kind.icon"
      >
        {{ kind.word }}
      </UBadge>
      <div class="flex items-center gap-1">
        <!--
          What the step is doing, as an icon rather than a second badge, for
          lack of room. Its label is the word, so the state is never colour
          alone.
        -->
        <UIcon
          v-if="drawing?.look"
          :name="drawing.look.icon"
          class="size-4"
          :style="{ color: drawing.accent }"
          role="img"
          :aria-label="drawing.look.word"
          :title="drawing.look.word"
          :data-testid="`node-mark-${stepId}`"
        />
        <!--
          On the node rather than only in the step details, because the node is
          what a reader sees. `nodrag` so pressing it starts no drag; a real
          button so the keyboard reaches it.
        -->
        <UButton
          v-if="data.isSubworkflow"
          class="nodrag"
          size="xs"
          variant="soft"
          color="info"
          icon="i-lucide:arrow-right-to-line"
          :aria-label="`Open the subworkflow ${data.label}`"
          :data-testid="`open-subworkflow-${stepId}`"
          @click.stop="emit('open')"
        />
        <span class="text-[10px] opacity-50">#{{ stepId }}</span>
      </div>
    </div>

    <div class="mt-1 font-semibold text-sm truncate" :title="data.label">
      {{ data.label }}
    </div>
    <div class="flex items-center justify-between gap-1">
      <div class="text-xs opacity-60 truncate" :title="data.toolName ?? data.annotation ?? ''">
        <template v-if="data.toolName">
          {{ data.toolName }}<template v-if="data.toolVersion">
            · {{ data.toolVersion }}
          </template>
        </template>
        <template v-else>
          {{ data.annotation || '—' }}
        </template>
      </div>
      <!--
        A mapped step is one step and many jobs, so it is drawn with its
        counts. Only for more than one job: "1/1 ok" beside a node already
        marked Succeeded is noise.
      -->
      <UBadge
        v-if="drawing?.summary"
        size="xs"
        variant="soft"
        class="shrink-0"
        :color="drawing.look?.color ?? 'neutral'"
        :data-testid="`node-count-${stepId}`"
      >
        {{ drawing.summary }}
      </UBadge>
    </div>
  </div>
</template>
