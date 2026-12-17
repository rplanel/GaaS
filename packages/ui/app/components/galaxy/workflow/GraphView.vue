<script setup lang="ts">
import type { DescribedStep } from 'nuxt-galaxy'
import type { StepMark } from '../../../utils/stepMarks'
import type { GraphDirection } from '../../../utils/workflowGraph'
import type { GraphSelection } from './Graph.vue'
import { computed, ref, useTemplateRef, watch } from '#imports'
import { useDebounceFn, useResizeObserver, useTimeoutFn } from '@vueuse/core'
import { resolveSelection, samePath } from '../../../utils/workflowGraph'

/**
 * The canvas and the details of the step it is looking at (#89, #333).
 *
 * One component for the pair because the pair is the arrangement, and the
 * arrangement is decided by the room the graph view itself has, not by the
 * window: the graph takes the whole width until a step is selected, and the
 * details then take their share — beside the graph while the graph view's
 * own container is at least 1024 px wide, under it below that, where the
 * page scrolls. No slideover: the details are one labelled region with a
 * close button of their own, mounted once whatever the width, so a screen
 * may put a live job block in `#detail` (#90) without ever drawing it twice.
 *
 * It takes no mode. Whichever screen mounts it supplies the steps, and #90
 * and #91 differ only in what they add to the details through `#detail` and
 * in which per-step marks they hand the canvas.
 */

const props = withDefaults(defineProps<{
  /** The revision's steps, keyed by `order_index`, as the description endpoint answers them. */
  steps: Record<string, DescribedStep>
  /**
   * What each step of the workflow has come to, keyed as `steps` is (#90). Passed
   * straight to the canvas; omitted by a screen that is not following an
   * invocation.
   */
  marks?: Record<string, StepMark>
}>(), { marks: () => ({}) })

const direction = ref<GraphDirection>('LR')

/**
 * What is selected, as the canvas names it: the level the selection was made
 * on and the step's id there (#322). The step itself and the steps of its
 * level are read from the current `steps` by `selected`, never kept here —
 * a copy made at the press would outlive the revision it described.
 */
const selection = ref<GraphSelection | undefined>(undefined)

const graph = useTemplateRef<{
  fit: () => void
  clearSelection: () => void
  openSubworkflow: (stepId: string) => void
  panSelectionIntoView: () => void
  /** Every step of the level the canvas is drawing, whatever is selected (#322). */
  drawnLevel: Record<string, DescribedStep>
  /** The path of the level the canvas is drawing (#322). */
  drawnPath: string[]
} | null>('graph')

/**
 * The selection read from the current steps: the step and every step of its
 * level as they are now, so a revision that arrives while a step is selected
 * is described the moment it lands — and a step the revision no longer holds
 * selects nothing, the details closing as a close does (#322).
 *
 * A selection is also only ever of the level the canvas is drawing: the
 * canvas hands the path of that level back, and a selection whose path is
 * not it — one the canvas fell back out of while the path it holds stayed —
 * selects nothing, the details closing as a close does (#322). Before the
 * canvas is mounted nothing is drawn and nothing can have been selected
 * anyway, so the empty fallback answers only a selection that cannot yet
 * exist.
 */
const selected = computed(() => {
  const resolved = resolveSelection(props.steps, selection.value)
  return resolved !== undefined && samePath(resolved.path, graph.value?.drawnPath ?? []) ? resolved : undefined
})

const frame = useTemplateRef<HTMLDivElement>('frame')

/**
 * The steps of the level the canvas is drawing, counted: the subworkflow's
 * while one is open, the workflow's again once the reader goes back up or the
 * level falls back because its path stops resolving (#323). Before the canvas
 * is mounted nothing is drawn, so the workflow's own steps are counted.
 */
const stepCount = computed(() => Object.keys(graph.value?.drawnLevel ?? props.steps).length)

/**
 * Whether the details' own coming or going is resizing the frame (#333).
 *
 * The frame answers a selection with its box: narrower while the details
 * sit beside it, shorter while they sit under it. That resize must not
 * cost the reader their zoom — it is answered with a pan of the selected
 * step into the room that is left, never a fit — while any other resize of
 * the frame is the reader's window changing shape, and refits the graph.
 * Told from one flip to the next, not from every selection: selecting
 * another step with the details already there moves nothing about the
 * frame, so it claims no resize, and the next one that arrives is the
 * reader's.
 *
 * A tall, narrow viewport is the one place a selection moves nothing at
 * all: below the 1024 px container the columns are one, and both height
 * clamps reach the same ceiling. The timer then lets the claim lapse, so a
 * genuine resize after such a selection still refits — long after nothing
 * the details could still be delivering, short after nothing the reader
 * will have resized a window.
 *
 * The one edge of that approximation is taken knowingly. A window the
 * reader resizes inside the claim's window is answered with the pan rather
 * than the fit — they have only just chosen a step, and their zoom outlives
 * that resize too — so long as their resize is the first to arrive: the
 * details' own delivery spends the claim, and the reader's next is the
 * fit's. It is a window of half a second against a page that resizes when
 * its reader does.
 */
const detailsResizing = ref(false)
const lapseDetailsResizing = useTimeoutFn(() => {
  detailsResizing.value = false
}, 400, { immediate: false })
watch(() => selected.value !== undefined, (now) => {
  // A selection the steps no longer hold is no selection: the identifier
  // goes with it, so nothing is left for a later refetch to bring the
  // details back with (#322).
  if (!now) {
    selection.value = undefined
  }
  detailsResizing.value = true
  lapseDetailsResizing.start()
})

/**
 * The answer a delivery of the frame's new size gets, once the deliveries
 * have stopped coming: debounced, because a dragged window delivers one
 * per frame and one answer after the drag serves them all. Whether the
 * delivery is the details' own is decided here, where the delivery lands,
 * not where the answer runs — the answer comes 150 ms after the delivery
 * and the claim lapses 400 ms after the press, so read there, a resize
 * delivered 250 ms or more after the press was answered with the fit
 * (R2 of !330), moving the zoom a selection was to leave alone. The
 * delivery spends the claim: the next one, however soon, is the reader's
 * window, which is the fit's to answer — and a selection resizes the
 * frame's box once, its own class being the only thing that moves it, so
 * the details' own arrival is one delivery, not a burst to protect.
 */
type FrameAnswer = 'pan' | 'fit' | 'none'
const answerFrameResize = useDebounceFn((answer: FrameAnswer) => {
  if (answer === 'pan') {
    graph.value?.panSelectionIntoView()
  }
  else if (answer === 'fit') {
    graph.value?.fit()
  }
  // 'none' is the details' own going: the reader's viewport is theirs.
}, 150)
useResizeObserver(frame, () => {
  const claimed = detailsResizing.value
  detailsResizing.value = false
  answerFrameResize(claimed
    ? selected.value !== undefined ? 'pan' : 'none'
    : 'fit')
})

function openSubworkflow(stepId: string) {
  graph.value?.openSubworkflow(stepId)
}
</script>

<template>
  <div class="@container flex flex-col gap-3" data-testid="workflow-graph-view">
    <div class="flex items-center justify-between gap-2">
      <div class="flex flex-col">
        <p class="text-sm text-dimmed">
          {{ stepCount }} step{{ stepCount === 1 ? '' : 's' }}
        </p>
        <!--
          The cue the always-there panel used to carry: the details take
          room only while a step is selected, so the reader needs to be told
          what selecting one buys.
        -->
        <p v-if="!selected" class="text-xs text-dimmed">
          Select a step to see what it runs and what feeds it
        </p>
      </div>
      <div class="flex items-center gap-1">
        <!--
          Icon and label only. It read `LR` / `TB` on screen, which is the
          layout library's vocabulary and not a word a reader has any reason
          to know.
        -->
        <UButton
          size="xs"
          variant="ghost"
          color="neutral"
          :icon="direction === 'LR' ? 'i-lucide:move-horizontal' : 'i-lucide:move-vertical'"
          :aria-label="direction === 'LR' ? 'Lay the graph out downwards' : 'Lay the graph out left to right'"
          data-testid="graph-direction"
          @click="direction = direction === 'LR' ? 'TB' : 'LR'"
        />
        <UButton
          size="xs"
          variant="ghost"
          color="neutral"
          icon="i-lucide:maximize"
          aria-label="Fit the whole graph in view"
          data-testid="graph-fit"
          @click="graph?.fit()"
        />
      </div>
    </div>

    <!--
      One column until a step is selected. Then the details take their share
      of the room the graph view itself has — by a container query rather
      than the viewport, because on the analysis page the graph sits inside
      a dashboard panel and it is the panel's width that decides: beside the
      graph from a 1024 px container, between a fifth and a third of the
      room and never narrower than 20rem nor wider than 30rem; under the
      graph below that, full width, and the page scrolls.
    -->
    <div
      class="grid grid-cols-1 gap-4"
      :class="selection ? '@5xl:grid-cols-[minmax(0,1fr)_clamp(20rem,36cqw,30rem)]' : ''"
      data-testid="graph-arrangement"
    >
      <!--
        A border rather than a ring: the canvas clips what overflows it, and a
        ring is a shadow drawn outside the box, so its edges are cut off and
        only the corners survive.
      -->
      <div
        ref="frame"
        class="min-w-0 border border-default rounded-[calc(var(--ui-radius)*2)] overflow-hidden"
        :class="selection
          ? 'h-[clamp(16rem,38dvh,56rem)] @5xl:h-[clamp(22rem,65dvh,56rem)]'
          : 'h-[clamp(22rem,65dvh,56rem)]'"
        data-testid="graph-frame"
      >
        <!--
          Client-only because Vue Flow measures the DOM to lay a node out, so
          there is nothing for it to render on the server.
        -->
        <ClientOnly>
          <GalaxyWorkflowGraph
            ref="graph"
            :steps="steps"
            :marks="marks"
            :direction="direction"
            :selection="selection"
            @select="next => selection = next"
          />
          <template #fallback>
            <div class="size-full grid place-items-center text-sm text-dimmed">
              Loading the graph…
            </div>
          </template>
        </ClientOnly>
      </div>

      <!--
        The details of the selected step: a labelled region of the page,
        closed by its own button, which clears the graph's selection so the
        node stops being drawn as selected the moment its details go away.
        Mounted only while there is a step to show, so the graph has the
        whole width until then.
      -->
      <section
        v-if="selected"
        aria-label="Step details"
        class="min-w-0 border border-default rounded-[calc(var(--ui-radius)*2)] p-4 @5xl:h-[clamp(22rem,65dvh,56rem)] @5xl:overflow-y-auto"
        data-testid="graph-detail-panel"
      >
        <div class="flex justify-end -mt-2 -me-2">
          <UButton
            size="xs"
            variant="ghost"
            color="neutral"
            icon="i-lucide:x"
            aria-label="Close the step details"
            data-testid="graph-detail-close"
            @click="graph?.clearSelection()"
          />
        </div>
        <slot name="detail" :selection="selected" :open-subworkflow="openSubworkflow">
          <GalaxyWorkflowGraphStepDetails :selection="selected" @open="openSubworkflow" />
        </slot>
      </section>
    </div>
  </div>
</template>
