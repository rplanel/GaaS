<script setup lang="ts">
import type { VueFlowStore } from '@vue-flow/core'
import type { DescribedStep } from 'nuxt-galaxy'
import type { StepMark } from '../../../utils/stepMarks'
import type { GraphDirection, SelectionIdentity, WorkflowGraphNodeData } from '../../../utils/workflowGraph'
import { computed, nextTick, ref, shallowRef, useId, watch } from '#imports'
import { Background } from '@vue-flow/background'
import { Controls } from '@vue-flow/controls'
import { Handle, Panel, useVueFlow, VueFlow } from '@vue-flow/core'
import { stepKind } from '../../../utils/stepKind'
import { stepMarkSummary, UNMARKED_STEP } from '../../../utils/stepMarks'
import { stepStateAccent, stepStateLook } from '../../../utils/stepStateLook'
import { anchorAlong, animatedEdges, handleSides, resolveSelection, samePath, stepsAtPath, subworkflowTrail, workflowGraph } from '../../../utils/workflowGraph'
import GraphConnection from './GraphConnection.vue'

/**
 * A workflow revision drawn as a graph (#89).
 *
 * **One canvas, and it takes no mode** (Q2'). It knows nothing about whether
 * a workflow is being followed or started: what differs between those two is
 * only which per-step marks are supplied (#90), and a canvas handed none
 * draws exactly what #89 drew. What it does know is the shape — one node per
 * step, one edge per connection,
 * including an input fed by several upstream outputs, which is the failure a
 * graph cannot signal and the reason the stored definition is the source
 * (Q12).
 *
 * Nothing here talks to a server. The steps are handed in, as
 * `useGalaxyWorkflowDescription` answers them, so the canvas is the same
 * component whichever screen supplies them.
 */

/**
 * What identifies a selection, as the canvas emits it and as the view around
 * it holds it. The type itself lives with the resolution it feeds
 * (`SelectionIdentity`, in `utils/workflowGraph`) — this canvas owns none of
 * the selection: it knows how one is made and drawn, and the view resolves
 * what it names against the steps in hand (#322).
 */
export type GraphSelection = SelectionIdentity

const props = withDefaults(defineProps<{
  /** The revision's steps, keyed by `order_index`, as the description endpoint answers them. */
  steps: Record<string, DescribedStep>
  direction?: GraphDirection
  /**
   * What each step of the workflow has come to, keyed as `steps` is (#90).
   *
   * Of the **workflow itself**, never of a subworkflow: see `markedSteps`.
   * Omitted by whichever screen is not following an invocation, and then no
   * node carries a run state at all.
   */
  marks?: Record<string, StepMark>
  /**
   * What is selected, as the view around the canvas holds it (#322): the
   * canvas knows how a selection is made and drawn, and the view owns it.
   * A press on a node names a step; a press on the pane, a level left, or a
   * revision that forgets the reader's place names nothing. The canvas draws
   * what this names and nothing else — mounted without it, a press is
   * emitted and nothing is drawn as selected.
   */
  selection?: GraphSelection
}>(), { direction: 'LR', marks: () => ({}) })

const emit = defineEmits<{
  select: [selection: GraphSelection | undefined]
}>()

/**
 * Which subworkflow the canvas is inside, outermost first.
 *
 * Owned here rather than by the screen around it: a subworkflow step is one
 * node that links out to that subworkflow's own graph (Q19), and the graph it
 * links to is drawn by this same component from the definition it already
 * holds. There is nothing to fetch and nowhere else to navigate to — the
 * nested export carries a name and a uuid but no stored workflow id, so it
 * cannot be looked up on Galaxy at all.
 */
const path = ref<string[]>([])

/**
 * A distinct Vue Flow store per instance.
 *
 * `useVueFlow` keys its store by id and shares it between instances given the
 * same one, so two canvases on one page would otherwise drive each other's
 * viewport.
 */
const flowId = `workflow-graph-${useId()}`

/**
 * Straight from the store rather than through `flow`, which waits on
 * `pane-ready`: fitting needs a viewport with a size, measuring a node does
 * not. `<VueFlow :id>` finds this same store by its id.
 */
const { dimensions, getSelectedEdges, removeSelectedEdges, updateNodeInternals } = useVueFlow(flowId)

/** The subworkflows drilled into, so a reader can get back out again. */
const trail = computed(() => subworkflowTrail(props.steps, path.value))

/**
 * The path actually drawn, which is the trail's and not `path`'s.
 *
 * `subworkflowTrail` stops where a path stops resolving, so this is the
 * deepest level still drawable. Drawing at the raw path instead left a reader
 * on a blank canvas **with no breadcrumb to leave by**: `stepsAtPath` answered
 * nothing, and the trail — being empty — hid the way out. Reachable whenever
 * the description is refetched and the revision no longer declares the step
 * that was drilled into.
 */
const drawnPath = computed(() => trail.value.map(crumb => crumb.stepId))

/** The steps of the level being drawn, or the workflow itself at the root. */
const levelSteps = computed(() => stepsAtPath(props.steps, drawnPath.value) ?? {})

/**
 * The selection as the drawn level holds it, which is what the canvas draws:
 * the ring, the pan and the fit a level owes follow only a selection made at
 * the level now drawn, and only while the steps in hand still hold the step
 * it names (#322). A level the reader has left, or one the canvas fell back
 * out of, is not drawn as selected even while the steps still hold its step.
 */
const drawn = computed(() => {
  const selection = resolveSelection(props.steps, props.selection)
  return selection !== undefined && samePath(selection.path, drawnPath.value) ? selection : undefined
})

/**
 * The marks that apply to the level being drawn, which is none below the
 * root.
 *
 * A nested step's `order_index` collides with an outer step's — they are
 * both 0, 1, 2 — and a job row's `step_id` is the **outer** one's: #119
 * records a subworkflow's jobs against the step that embeds them, not
 * against the nested step that ran them. Handed straight down, the marks
 * would put real states on the wrong steps, which is worse than putting
 * none on any. Marking the nested steps themselves would need the row to
 * carry a step `path` rather than an index (#124).
 */
const markedSteps = computed(() => (drawnPath.value.length === 0 ? props.marks : {}))

/**
 * The shape, which depends on the steps and the direction and on nothing
 * else — so the array handed to Vue Flow is the *same* one however the jobs
 * move. Vue Flow re-parses a changed `nodes` array and
 * `Object.assign(existingNode, node)` writes the laid-out position back over
 * a dragged one (`vue-flow-core.mjs:3573`), so recomputing this when a mark
 * changes would undo a reader's drag on every realtime refetch (Q6).
 */
const graph = computed(() => workflowGraph(levelSteps.value, props.direction))

/** The edges, which do move with the jobs — an edge has no position to lose. */
const edges = computed(() => animatedEdges(graph.value.edges, markedSteps.value))

/**
 * What to draw on each node beyond its shape, resolved once per render.
 *
 * A record rather than six lookups per node in the template: the state, its
 * drawing, its colour and its badge were each looked up separately, most of
 * them behind a `!`, and six lookups of one thing are six chances to look up
 * different things.
 */
const nodeStates = computed(() => {
  const marks = markedSteps.value
  return Object.fromEntries(graph.value.nodes.map((node) => {
    const mark = marks[node.id] ?? UNMARKED_STEP
    return [node.id, {
      state: mark.state,
      look: stepStateLook(mark.state),
      accent: stepStateAccent(mark.state) ?? 'transparent',
      summary: stepMarkSummary(mark),
    }]
  }))
})

/**
 * Where the handles sit, which is what actually routes an edge: Vue Flow
 * measures the handle and falls back to bottom-and-top when it cannot, so a
 * handle on the wrong side is an edge drawn round the outside of its node.
 *
 * Through `handleSides` rather than a ternary of its own, so the sides the
 * nodes declare, the sides the handles are drawn on and the dimension they
 * are spread along are one decision.
 */
const sides = computed(() => handleSides(props.direction))

/**
 * Where one of several anchors sits along the side of a node.
 *
 * Vue Flow stacks every handle of a side at the same point unless it is told
 * otherwise, and stacked anchors are what made two edges look like one.
 */
function anchorOffset(index: number, count: number): Record<string, string> {
  const offset = `${anchorAlong(index, count) * 100}%`
  return sides.value.along === 'height' ? { top: offset } : { left: offset }
}

/**
 * The anchors to draw on one side of a node, always at least one.
 *
 * A node with no handle at all is one Vue Flow can route no edge to, so a
 * step nothing feeds and nothing reads still gets an unnamed anchor: a
 * single-step workflow would otherwise render handle-less and then refuse an
 * edge the moment something fed it.
 *
 * Out of the template because the two sides were an unreadable nested
 * ternary in a `v-for` expression, and because a typed array is what lets
 * `anchorOffset` be handed a number rather than Vue's `string | number`.
 */
function anchorsOn(data: WorkflowGraphNodeData, side: 'source' | 'target'): string[] {
  if (side === 'target' && !data.acceptsInput) {
    return []
  }
  const named = side === 'source' ? data.sourceHandles : data.targetHandles
  return named.length > 0 ? named : ['']
}

/**
 * What a reader is told about a connection that could not be drawn.
 *
 * A function rather than an expression in the template: stated inline, the
 * singular/plural rule appeared four times in one attribute and could not be
 * read at all.
 */
function describeDangling(dangling: readonly string[]): { title: string, description: string } {
  const several = dangling.length > 1
  return {
    title: `${dangling.length} connection${several ? 's' : ''} could not be drawn`,
    description: `${dangling.join(', ')} — ${several ? 'these connections name steps' : 'this connection names a step'} `
      + `this workflow does not declare, so the graph above is missing ${several ? 'them' : 'it'}. `
      + 'Republishing this version is what mends it.',
  }
}

/**
 * The pane's store once it is ready, unreactive on the outside: a deep `ref`
 * would wrap the store in a proxy that unwraps its inner refs, so
 * `dimensions` and `viewport` would stop answering through `.value` —
 * the shape the store's own type names. The store is reactive already,
 * inside.
 */
const flow = shallowRef<VueFlowStore | undefined>(undefined)

/**
 * Fits here as well as on `nodes-initialized`, because Vue Flow can report
 * the nodes initialised before the pane is ready: that fit finds no `flow`
 * yet and does nothing, and the graph opened at 100 % (#329). Fitting on both
 * is what keeps the opening view from depending on their order.
 *
 * A level drawn later is fitted by the watch on `drawnPath` below, not here
 * and not reliably on `nodes-initialized`: Vue Flow reuses a node of the same
 * id with its old size, so that event fires again only for a level with an
 * id the last one did not have.
 */
function onPaneReady(instance: VueFlowStore) {
  flow.value = instance
  nextTick(fit)
}

function fit() {
  flow.value?.fitView({ padding: 0.15, duration: 300 })
}

/**
 * Whether the level just drawn is still owed a fit at the frame's settled
 * size (#333).
 *
 * Leaving a level with a step selected takes the step's details away, and
 * the frame gets their room back — but the browser delivers that room a
 * frame later, after the level has been fitted on the tick after it is
 * drawn, so that fit is taken at the details' size. The frame's growth is
 * no help: the view claims it as the details' going and answers it with
 * nothing, which is what a close must get (`GraphView.vue`). So the level is
 * fitted again the first time the pane learns a new size.
 *
 * The first fit stays, because where a selection moves the frame not at all
 * — a tall, narrow viewport — no size ever arrives and it is the only fit
 * there is. That is also why a selection settles what is owed: a step can be
 * pressed only once the new level is on screen, which is after the browser
 * has delivered any growth, so a fit still owed then was owed to a frame
 * that did not move. Kept, it would be spent on the next size the pane
 * learns of, which the view answers itself — with a pan, when it is the new
 * details' own.
 */
let levelFitOwed = false

watch(dimensions, (now, before) => {
  // Vue Flow writes a new object on every window resize, whether the pane
  // changed or not.
  if (!levelFitOwed || (now.width === before.width && now.height === before.height)) {
    return
  }
  levelFitOwed = false
  fit()
})

/**
 * Pan the selected step back into the frame, moving the translation only
 * (#333): the zoom is the reader's, and a fit would choose another one.
 *
 * Called when the step's own details take room from the frame, which is the
 * one resize a selection causes: the step was pressed, so it was in frame,
 * and only the frame shrinking around it can have pushed it out. The
 * shortest translation that brings it fully back in is taken, on each axis
 * it is missing from, with a little margin so it does not sit flush against
 * the frame's edge.
 */
function panSelectionIntoView() {
  const instance = flow.value
  const selection = drawn.value
  if (instance == null || selection === undefined) {
    return
  }
  const node = instance.findNode(selection.stepId)
  if (node == null) {
    return
  }
  const { width: frameWidth, height: frameHeight } = instance.dimensions.value
  if (frameWidth === 0 || frameHeight === 0) {
    return
  }
  const viewport = instance.viewport.value
  const margin = 16
  const left = viewport.x + node.computedPosition.x * viewport.zoom
  const top = viewport.y + node.computedPosition.y * viewport.zoom
  const right = left + node.dimensions.width * viewport.zoom
  const bottom = top + node.dimensions.height * viewport.zoom
  let x = viewport.x
  let y = viewport.y
  if (left < margin) {
    x += margin - left
  }
  else if (right > frameWidth - margin) {
    x += frameWidth - margin - right
  }
  if (top < margin) {
    y += margin - top
  }
  else if (bottom > frameHeight - margin) {
    y += frameHeight - margin - bottom
  }
  if (x === viewport.x && y === viewport.y) {
    return
  }
  instance.setViewport({ x, y, zoom: viewport.zoom }, { duration: 300 })
}

/**
 * The selection last made here, as it was named to the view.
 *
 * The view may have let it go since — the steps stopped holding the step it
 * named, or the level drawn moved away from it — and this canvas learns of
 * neither until the prop arrives, which is the very render that delivers a
 * revision. What the frame owes when the level changes is decided by whether
 * a selection *was* drawn at the level being left, which the record answers:
 * the prop is one render too late to ask (#322).
 */
const made = ref<GraphSelection | undefined>(undefined)

function select(stepId: string | undefined) {
  if (stepId === undefined || levelSteps.value[stepId] === undefined) {
    // No step selected is no connection selected either. Vue Flow keeps a
    // connection's selection for as long as an edge of its id is drawn, and
    // the ids are built from order indexes, which every level and every
    // revision of the same shape reuse — so the next graph's connection of
    // that id would come up named at rest (#135).
    removeSelectedEdges(getSelectedEdges.value)
    made.value = undefined
    emit('select', undefined)
    return
  }
  levelFitOwed = false
  made.value = { stepId, path: [...drawnPath.value] }
  emit('select', made.value)
}

/** Open a subworkflow node: draw that subworkflow's own graph. */
function open(stepId: string) {
  // The step has to exist *and* embed a workflow. Testing only for `null`
  // let an unknown id through — `undefined` is not `null` — and pushed it
  // onto the path, which drew nothing and hid the breadcrumb with it.
  if (levelSteps.value[stepId]?.subworkflow == null) {
    return
  }
  goTo([...drawnPath.value, stepId])
}

/**
 * Draw another level: a subworkflow opened, a level already on the trail,
 * or the workflow itself.
 *
 * The selection goes with the level, because the step that was selected is
 * not on the canvas any more — and its details with it, so the frame grows
 * after the level is fitted and owes it a fit at the new size.
 */
function goTo(to: readonly string[]) {
  // From `made`, not from the prop, and without asking the drawn path: the
  // view clears the prop in the very render that delivers a revision, before
  // the uuid watcher below has read it, and the drawn path has already been
  // recomputed for the new steps by then — a level the revision drops no
  // longer matches it (R8 of the review on !340). The level being left is
  // the one the record was made on, which is what the record holds: it is
  // set only by a press on the level drawn, and it lapses the moment the
  // level moves away from it, so a record standing here is a selection drawn
  // at the level being left (#322).
  if (made.value !== undefined) {
    levelFitOwed = true
  }
  path.value = [...to]
  select(undefined)
}

defineExpose({
  fit,
  clearSelection: () => select(undefined),
  /** Draw a subworkflow's own graph, as pressing the node's own control does. */
  openSubworkflow: open,
  /** Pan the selected step back into frame without touching the zoom. */
  panSelectionIntoView,
  /**
   * Every step of the level being drawn, as the steps in hand hold them:
   * the level the canvas is drawing, for the view around it to read whatever
   * is selected — the count above the graph counts it (#323), and the step
   * keyboard selection walks it (#144).
   */
  drawnLevel: levelSteps,
  /**
   * The path of the level being drawn, for the view to hold a selection of
   * it and only of it (#322): a selection the canvas fell back out of is
   * not at the level drawn, and the view clears it like a close.
   */
  drawnPath,
})

/**
 * A different revision is a different graph, so nothing about where the
 * reader had got to in the last one survives.
 *
 * Keyed on the steps' **uuids**, not on the object and not on their ids. Not
 * the object, because the description is refetched whenever the Retry beside
 * an unavailable tool is pressed and a new object describing the same
 * revision must not throw away the subworkflow a reader is looking at. Not
 * the ids either, which was the first attempt: those are `order_index`es, so
 * any two workflows of the same length have the same ones — and since the
 * analysis page mounts this panel without a `:key`, routing from one analysis
 * to another reused the component and kept the first one's drill-down.
 */
watch(
  () => Object.values(props.steps).map(step => step.uuid).join(','),
  () => goTo([]),
)

// Re-laying out moves every node at once, so the view is fitted again rather
// than left pointing at where the graph used to be — and once more when the
// frame has grown, if a step was selected (`levelFitOwed`).
watch([() => props.direction, drawnPath], (now, before) => {
  // A level the canvas fell back out of — the trail no longer resolving while
  // the path it holds stays — changes the level drawn without `goTo`, so the
  // selection's going is this watcher's to notice: a selection drawn at the
  // level just left owes the frame's next size the same fit a level left
  // through `goTo` does. A change of direction re-lays the level out with
  // the details still on it and leaves nothing for the frame to be owed.
  if (!samePath(now[1], before[1]) && made.value !== undefined && samePath(made.value.path, before[1])) {
    levelFitOwed = true
    // The level the record was made on is being left, and the selection goes
    // with it — the view clears the prop — so the record goes too: a level
    // left once owes the frame once (R11 of the review on !340).
    made.value = undefined
  }
  nextTick(fit)
})

/**
 * The view letting the selection go without the canvas making it go.
 *
 * A close and a pane press clear the record as they emit, so the record is
 * gone before the prop lands; a prop that lands empty while the record
 * stands is the view's own going — the steps dropped the step the selection
 * named, or the level fell away from it, and the drawn-path watcher above
 * has already answered the fallback. The details are going with a level
 * fitted at their size, so the frame's growth owes the fit, the same fit a
 * level left through `goTo` is owed — and the record lapses, for a going
 * accounted for must not be owed again (#322, R11 of the review on !340).
 */
watch(() => props.selection, (now) => {
  if (now === undefined && made.value !== undefined && samePath(made.value.path, drawnPath.value)) {
    made.value = undefined
    levelFitOwed = true
  }
})

/**
 * A new graph has Vue Flow measure every anchor again (#122).
 *
 * A level's nodes are keyed by order index, so drilling in, backing out or a
 * different revision redraws a node as another step: its anchors at other
 * offsets, and often at another height. Vue Flow keeps the offsets it
 * measured and routes each edge to them. Its ResizeObserver re-measures a
 * node that changed size, but never anchors that moved inside one that did
 * not.
 *
 * `flush: 'post'`, so it runs once the new level is rendered and before the
 * fit above, which waits for the tick after: a level framed before it is
 * measured is framed by the sizes of the one before it.
 */
watch(graph, () => updateNodeInternals(), { flush: 'post' })
</script>

<template>
  <!--
    `nodes-draggable` is on and no position is written anywhere (Q6): a reader
    may pull a node aside to read what it overlaps, and the next render lays
    the graph out again from the definition. Saving the positions would mean a
    stored layout of a revision that cannot change and a reader who can never
    get the computed one back.

    The wheel is the page's to scroll (#333): a canvas that ate every turn
    left the page stranded under it, and at the zoom floor it did nothing at
    all. `zoom-on-scroll` off hands the wheel back, `prevent-scrolling` off
    stops the canvas from swallowing it. Zoom stays reachable — by the
    buttons, by the pinch, and by Ctrl+wheel, which Vue Flow's own zoom
    filter treats as the pinch, so `zoom-on-pinch` staying on is what keeps
    that way open.
  -->
  <VueFlow
    :id="flowId"
    :nodes="graph.nodes"
    :edges="edges"
    :min-zoom="0.2"
    :max-zoom="2"
    :nodes-draggable="true"
    :nodes-connectable="false"
    :elements-selectable="true"
    :only-render-visible-elements="false"
    :delete-key-code="null"
    :zoom-on-scroll="false"
    :zoom-on-pinch="true"
    :prevent-scrolling="false"
    class="size-full"
    data-testid="workflow-graph"
    @pane-ready="onPaneReady"
    @nodes-initialized="fit"
    @node-click="({ node }) => select(node.id)"
    @pane-click="() => select(undefined)"
  >
    <Background :gap="16" pattern-color="var(--ui-border)" />
    <Controls :show-interactive="false" />

    <!--
      The trail into a subworkflow. Shown only when there is one, so the root
      graph is not permanently overlaid by a single crumb saying nothing.
    -->
    <Panel v-if="trail.length > 0" position="top-left">
      <nav class="flex items-center gap-1 text-xs" aria-label="Subworkflow trail">
        <UButton
          size="xs"
          variant="ghost"
          color="neutral"
          icon="i-lucide:workflow"
          data-testid="graph-trail-root"
          @click="goTo([])"
        >
          Workflow
        </UButton>
        <template v-for="crumb in trail" :key="crumb.stepId">
          <UIcon name="i-lucide:chevron-right" class="size-3 opacity-50" />
          <UButton
            size="xs"
            variant="ghost"
            color="neutral"
            :data-testid="`graph-trail-${crumb.path.join('-')}`"
            @click="goTo(crumb.path)"
          >
            {{ crumb.label }}
          </UButton>
        </template>
      </nav>
    </Panel>

    <!--
      A connection naming a step this level does not hold is drawn nowhere, so
      it is said in words. Galaxy cannot export one; reaching this means the
      stored definition disagrees with itself, and the one thing that must not
      happen is the remaining edges being read as all of them.
    -->
    <Panel v-if="graph.dangling.length > 0" position="top-right">
      <UAlert
        color="warning"
        variant="subtle"
        icon="i-lucide:unlink"
        class="max-w-xs"
        data-testid="graph-dangling"
        v-bind="describeDangling(graph.dangling)"
      />
    </Panel>

    <template #node-step="{ id, data }">
      <!--
        `border-s-4` is always drawn and the colour is what changes, so a
        marked node is not a different width from an unmarked one — a graph
        whose nodes reflow the moment an invocation starts is a graph that
        cannot be watched. `transparent` is the unmarked colour.
      -->
      <div
        class="size-full rounded-[calc(var(--ui-radius)*2)] ring bg-default px-3 py-2 text-left border-s-4"
        :class="drawn?.stepId === id ? 'ring-2 ring-primary' : 'ring-default'"
        :style="{ borderInlineStartColor: nodeStates[id]?.accent }"
        :data-testid="`workflow-node-${id}`"
        :data-state="nodeStates[id]?.state"
      >
        <!--
          One anchor per output, and one per input something feeds, spaced
          along the node's edge. A single pair per node drew the two edges of
          a fan-in as one line with both labels stacked on it — present in
          the DOM, indistinguishable on screen, which is the failure a graph
          cannot signal.

          A step with no anchors still gets one, unnamed: a node with no
          handle at all is one Vue Flow can route no edge to, and a workflow
          of one step would otherwise render handle-less and then refuse an
          edge the moment something fed it.
        -->
        <Handle
          v-for="(inputName, index) in anchorsOn(data, 'target')"
          :id="inputName || undefined"
          :key="`target-${inputName}`"
          type="target"
          :position="sides.target"
          :style="anchorOffset(index, anchorsOn(data, 'target').length)"
        />
        <Handle
          v-for="(outputName, index) in anchorsOn(data, 'source')"
          :id="outputName || undefined"
          :key="`source-${outputName}`"
          type="source"
          :position="sides.source"
          :style="anchorOffset(index, anchorsOn(data, 'source').length)"
        />

        <div class="flex items-center justify-between gap-2">
          <!--
            The glossary's word for what kind of step this is, never Galaxy's
            identifier: a badge reading `data_input` puts an API field name in
            front of a reader. Colour and icon come from the same map, which
            is also what stops them being two ternary cascades over the same
            booleans.
          -->
          <UBadge
            size="xs"
            variant="subtle"
            :color="stepKind(data.step.type).color"
            :icon="stepKind(data.step.type).icon"
          >
            {{ stepKind(data.step.type).word }}
          </UBadge>
          <div class="flex items-center gap-1">
            <!--
              What the step is doing, as an icon with the word on it rather
              than a second badge: the header already carries the kind badge
              and there is no room for two, and the accent down the side is
              what carries the colour at a glance. `aria-label` and `title`
              are the word itself, so the phase is never colour alone.
            -->
            <UIcon
              v-if="nodeStates[id]?.look"
              :name="nodeStates[id]!.look!.icon"
              class="size-4"
              :style="{ color: nodeStates[id]!.accent }"
              role="img"
              :aria-label="nodeStates[id]!.look!.word"
              :title="nodeStates[id]!.look!.word"
              :data-testid="`node-mark-${id}`"
            />
            <!--
              What makes a subworkflow node link out. On the node rather than
              only in the detail panel, because the node is what a reader
              sees: `nodrag` so that pressing it does not start a drag, and a
              real button so it is reachable by keyboard.
            -->
            <UButton
              v-if="data.isSubworkflow"
              class="nodrag"
              size="xs"
              variant="soft"
              color="info"
              icon="i-lucide:arrow-right-to-line"
              :aria-label="`Open the subworkflow ${data.label}`"
              :data-testid="`open-subworkflow-${id}`"
              @click.stop="open(id)"
            />
            <span class="text-[10px] opacity-50">#{{ id }}</span>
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
            A mapped step is one step and many jobs, so no single state is
            true of it and the counts are what it is drawn with (Q18). Only
            when there is more than one job: "1/1 ok" beside a node already
            coloured Done is noise.
          -->
          <UBadge
            v-if="nodeStates[id]?.summary"
            size="xs"
            variant="soft"
            class="shrink-0"
            :color="nodeStates[id]!.look?.color ?? 'neutral'"
            :data-testid="`node-count-${id}`"
          >
            {{ nodeStates[id]!.summary }}
          </UBadge>
        </div>
      </div>
    </template>

    <!--
      Every connection (#135). Its own component rather than markup here:
      whether it is hovered or focused is a state of each edge, and the
      canvas has none of it to share.
    -->
    <template #edge-connection="connection">
      <GraphConnection v-bind="connection" />
    </template>
  </VueFlow>
</template>

<style scoped>
/* The handles are only there to anchor the edges; this canvas connects
   nothing, so they are kept out of the way rather than shown. */
:deep(.vue-flow__handle) {
  opacity: 0;
}
</style>
