<script setup lang="ts">
/**
 * The Life of an analysis chart: five swimlanes, time running left to right,
 * for the path where everything succeeds and the start endpoint's two failure
 * paths. Nodes and edges are written by hand because the docs site may not
 * import `@gaas/ui`'s graph components.
 *
 * The numbered list beside it on the page tells the same story, and the two
 * change together. The order of the GaaS server lane follows
 * `packages/nuxt-galaxy/src/runtime/server/api/db/analyses.post.ts`. The
 * status on each refusal is that handler's `statuses` map, except the 401,
 * which `utils/httpError.ts` gives every handler.
 *
 * The two failure nodes sit in the Browser lane because that is where the
 * caller learns of the failure. The clean-up behind History discarded is the
 * server's, and the page says so.
 *
 * Clicking a node, or pressing Enter or Space on it, opens a panel with what
 * the step does and the docs page that covers it
 * (`utils/lifeOfAnAnalysisExplanations.ts`).
 */
import type { DefaultEdgeOptions, Edge, Node, NodeMouseEvent } from '@vue-flow/core'
import type { LifeOfAnAnalysisStepId } from '~/utils/lifeOfAnAnalysisExplanations'
import { Background } from '@vue-flow/background'
import { Controls } from '@vue-flow/controls'
import { ConnectionMode, Handle, MarkerType, Panel, Position, useVueFlow, VueFlow } from '@vue-flow/core'
import { computed, nextTick, ref, useTemplateRef } from 'vue'
import { lifeOfAnAnalysisExplanations } from '~/utils/lifeOfAnAnalysisExplanations'
import '@vue-flow/core/dist/style.css'
import '@vue-flow/controls/dist/style.css'

interface StepData {
  // The node's id, typed, which names its explanation
  stepId: LifeOfAnAnalysisStepId
  label: string
  // Where on the bottom edge, in pixels from the left, extra handles sit:
  // the wide analysis page node's, and one per column on each failure node
  // (`spanningNode`), where the failure arrows end.
  bottomHandles?: { id: string, left: number }[]
  // Where a failure path ends; drawn in the error colour, as its edges are
  failure?: boolean
}

interface LaneData {
  label: string
  // Alternate lanes are a shade apart, so a lane reads as one band.
  shaded: boolean
}

const COLUMN = 210
const NODE_WIDTH = 160
const NODE_HEIGHT = 56
const LABEL_WIDTH = 150
const ROW_TOP = 22
const ROW_MIDDLE = 66
const ROW_BOTTOM = 110

function columnX(column: number) {
  return LABEL_WIDTH + column * COLUMN
}

const LANE_WIDTH = columnX(18) + NODE_WIDTH + 30

const lanes = [
  { id: 'browser', label: 'Browser', y: 0, height: 100 },
  { id: 'server', label: 'GaaS server', y: 100, height: 100 },
  { id: 'supabase', label: 'Supabase', y: 200, height: 180 },
  { id: 'galaxy', label: 'Galaxy', y: 380, height: 160 },
  { id: 'sync', label: 'Sync task', y: 540, height: 180 }
] as const

type LaneId = typeof lanes[number]['id']

function step(
  id: LifeOfAnAnalysisStepId,
  lane: LaneId,
  label: string,
  position: { x: number, y: number },
  extra: { width?: number } & Pick<StepData, 'bottomHandles' | 'failure'> = {}
): Node<StepData> {
  return {
    id,
    type: 'step',
    parentNode: `lane-${lane}`,
    position,
    data: { stepId: id, label, bottomHandles: extra.bottomHandles, failure: extra.failure },
    style: { width: `${extra.width ?? NODE_WIDTH}px`, height: `${NODE_HEIGHT}px` }
  }
}

const laneNodes: Node<LaneData>[] = lanes.map((lane, index) => ({
  id: `lane-${lane.id}`,
  type: 'lane',
  position: { x: 0, y: lane.y },
  data: { label: lane.label, shaded: index % 2 === 1 },
  style: { width: `${LANE_WIDTH}px`, height: `${lane.height}px` }
}))

const ANALYSIS_PAGE_WIDTH = columnX(16) - columnX(10) + NODE_WIDTH

/**
 * A node in the browser lane that spans the server columns `from` to `to`,
 * with a bottom handle `c<n>` above the middle of each column, so every
 * failing step's arrow runs straight up to it.
 */
function spanningNode(id: LifeOfAnAnalysisStepId, label: string, from: number, to: number): Node<StepData> {
  const columns = Array.from({ length: to - from + 1 }, (_, index) => from + index)
  return step(id, 'browser', label, { x: columnX(from), y: ROW_TOP }, {
    width: columnX(to) - columnX(from) + NODE_WIDTH,
    failure: true,
    bottomHandles: columns.map(column => ({ id: `c${column}`, left: columnX(column) - columnX(from) + NODE_WIDTH / 2 }))
  })
}

const stepNodes: Node<StepData>[] = [
  // Browser
  step('form', 'browser', 'Start form submitted', { x: columnX(0), y: ROW_TOP }),
  // The two failure paths end where the caller reads them: above the steps
  // that lead to them
  spanningNode('refused', 'Refused, nothing created', 1, 6),
  spanningNode('discarded', 'History discarded', 7, 9),
  step('page', 'browser', 'Analysis page, which receives the analysis id', { x: columnX(10), y: ROW_TOP }, {
    width: ANALYSIS_PAGE_WIDTH,
    bottomHandles: [
      { id: 'sync-request', left: NODE_WIDTH / 2 },
      { id: 'realtime', left: columnX(16) - columnX(10) + NODE_WIDTH / 2 }
    ]
  }),
  step('results', 'browser', 'Results view, chosen by rung: exact, name-level, app-wide, else generic', { x: columnX(18), y: ROW_TOP }),

  // GaaS server, in the order the start endpoint runs them
  step('check-user', 'server', 'Check user', { x: columnX(1), y: ROW_TOP }),
  step('check-galaxy', 'server', 'Check Galaxy is up', { x: columnX(2), y: ROW_TOP }),
  step('resolve-workflow', 'server', 'Resolve workflow', { x: columnX(3), y: ROW_TOP }),
  step('refuse-retired', 'server', 'Refuse a retired version', { x: columnX(4), y: ROW_TOP }),
  step('check-datamap', 'server', 'Check the datamap', { x: columnX(5), y: ROW_TOP }),
  step('create-history', 'server', 'Create history', { x: columnX(6), y: ROW_TOP }),
  step('upload-inputs', 'server', 'Upload input datasets', { x: columnX(7), y: ROW_TOP }),
  step('invoke', 'server', 'Invoke the pinned revision', { x: columnX(8), y: ROW_TOP }),
  step('record', 'server', 'Record the analysis, its monitoring record and its inputs', { x: columnX(9), y: ROW_TOP }),

  // Supabase. A node sits half a node left of the server step that writes
  // it, so the arrow down from the step clears its neighbours.
  step('history-row', 'supabase', 'History row', { x: columnX(6) - 80, y: ROW_TOP }),
  step('input-datasets', 'supabase', 'Datasets in storage, where inputs come from', { x: columnX(7) - 80, y: ROW_TOP }),
  step('analysis-row', 'supabase', 'Analysis row and monitoring record', { x: columnX(9) - 80, y: ROW_TOP }),
  step('output-datasets', 'supabase', 'Output datasets in storage', { x: columnX(15), y: ROW_TOP }),
  step('realtime', 'supabase', 'Realtime pushes changed analysis, job and output rows', { x: columnX(16), y: ROW_BOTTOM }),

  // Galaxy. Each node sits half a node right of the server step that makes
  // it, for the same reason. The nodes sit low in their lane so that the
  // state arrow, from the sync task up to the analysis row, passes above them
  // instead of along the invocation's arrow to its jobs.
  step('galaxy-history', 'galaxy', 'History', { x: columnX(6) + 80, y: 50 }),
  step('galaxy-datasets', 'galaxy', 'Uploaded datasets', { x: columnX(7) + 80, y: 50 }),
  step('galaxy-invocation', 'galaxy', 'Invocation', { x: columnX(8) + 80, y: 50 }),
  step('galaxy-jobs', 'galaxy', 'Jobs', { x: columnX(12) + 40, y: 90 }),
  // Above the job rows arrow, which runs under it to Realtime
  step('galaxy-outputs', 'galaxy', 'Output datasets', { x: columnX(15) - 80, y: 30 }),

  // Sync task: two triggers into the same lane, then the steps in the order
  // `syncAnalysisEffect` (`utils/grizzle/sync/analysis.ts`) runs them
  step('sync-request', 'sync', 'Sync request from the analysis page', { x: columnX(10), y: ROW_TOP }),
  step('schedule', 'sync', 'Schedule, every 30 s', { x: columnX(10), y: ROW_BOTTOM }),
  step('take-lock', 'sync', 'Take the sync lock', { x: columnX(11), y: ROW_MIDDLE }),
  step('read-invocation', 'sync', 'Read invocation and jobs', { x: columnX(12), y: ROW_MIDDLE }),
  step('set-outcome', 'sync', 'Set the analysis state; once it ends, the outcome on the monitoring record', { x: columnX(13), y: ROW_MIDDLE }),
  // For each step of the invocation: its changed jobs, then its outputs
  step('update-jobs', 'sync', 'For each step: update its changed jobs', { x: columnX(14), y: ROW_MIDDLE }),
  step('copy-outputs', 'sync', 'Copy its output datasets to storage', { x: columnX(15), y: ROW_MIDDLE }),
  step('write-history', 'sync', 'Write the history row last', { x: columnX(16), y: ROW_MIDDLE }),
  step('release-lock', 'sync', 'Release the lock', { x: columnX(17), y: ROW_MIDDLE })
]

// Lanes first: a child node must come after its parent.
const nodes: Node[] = [...laneNodes, ...stepNodes]

// `sourceHandle` and `targetHandle` are ids from `stepHandles` below, or
// from a node's own `bottomHandles`.
function edge(source: string, sourceHandle: string, target: string, targetHandle: string, label?: string, type?: string): Edge {
  // Only an edge that names its type gets one; `type: undefined` would beat
  // the smoothstep default and draw it as a curve.
  return { id: `${source}->${target}`, source, sourceHandle, target, targetHandle, label, ...(type ? { type } : {}) }
}

function chain(...ids: string[]): Edge[] {
  return ids.slice(1).map((id, index) => edge(ids[index]!, 'r', id, 'l'))
}

// Dashed and in the error colour, so a failure never reads as a step of the
// path that succeeds. The token follows the colour mode.
const FAILURE_COLOUR = 'var(--ui-error)'

/** A failing step's arrow straight up to the failure node above its column. */
function failureEdge(source: string, column: number, target: string, label?: string): Edge {
  return {
    ...edge(source, 't2', target, `c${column}`, label),
    id: `${source}-fails->${target}`,
    markerEnd: { type: MarkerType.ArrowClosed, color: FAILURE_COLOUR },
    style: { stroke: FAILURE_COLOUR, strokeWidth: 1.5, strokeDasharray: '5 4' },
    labelStyle: { fill: FAILURE_COLOUR, fontSize: '11px', fontWeight: 600 }
  }
}

const edges: Edge[] = [
  edge('form', 'b2', 'check-user', 'l', 'submit'),
  ...chain(
    'check-user',
    'check-galaxy',
    'resolve-workflow',
    'refuse-retired',
    'check-datamap',
    'create-history',
    'upload-inputs',
    'invoke',
    'record'
  ),
  edge('create-history', 'b1', 'history-row', 't3'),
  edge('create-history', 'b3', 'galaxy-history', 't1'),
  edge('input-datasets', 't3', 'upload-inputs', 'b1'),
  edge('upload-inputs', 'b3', 'galaxy-datasets', 't1'),
  edge('invoke', 'b3', 'galaxy-invocation', 't1'),
  edge('record', 'b1', 'analysis-row', 't3'),
  // From the side, so it climbs in the gap between the history discarded
  // node and the analysis page
  edge('record', 'r', 'page', 'l', 'analysis id'),

  // Refused before anything outlives the request, each with the status the
  // caller gets for the refusal the endpoint maps. Creating the history
  // refuses with 503 when Galaxy answers with no history; a row that cannot
  // be written also fails the step, with 500, after its Galaxy history is
  // removed.
  failureEdge('check-user', 1, 'refused', '401'),
  failureEdge('check-galaxy', 2, 'refused', '503'),
  failureEdge('resolve-workflow', 3, 'refused', '404'),
  failureEdge('refuse-retired', 4, 'refused', '409'),
  failureEdge('check-datamap', 5, 'refused', '400'),
  failureEdge('create-history', 6, 'refused', '503'),
  // A failure once the history exists takes the history and its row back
  // out, unless an analysis row already references it, or the database
  // cannot say whether one does (`discardPreparedHistoryEffect`)
  failureEdge('upload-inputs', 7, 'discarded'),
  failureEdge('invoke', 8, 'discarded'),
  failureEdge('record', 9, 'discarded'),
  ...chain('galaxy-history', 'galaxy-datasets', 'galaxy-invocation', 'galaxy-jobs'),

  edge('page', 'sync-request', 'sync-request', 't2'),
  edge('sync-request', 'r', 'take-lock', 'l'),
  edge('schedule', 'r', 'take-lock', 'l'),
  ...chain('take-lock', 'read-invocation', 'set-outcome', 'update-jobs', 'copy-outputs', 'write-history', 'release-lock'),
  edge('copy-outputs', 'b1', 'update-jobs', 'b3', 'next step'),
  edge('read-invocation', 't1', 'galaxy-invocation', 'b2', 'read'),
  edge('read-invocation', 't3', 'galaxy-jobs', 'b2', 'read'),
  edge('set-outcome', 't2', 'analysis-row', 'b3', 'state, outcome'),
  edge('update-jobs', 't1', 'galaxy-jobs', 'r', 'read changed'),
  edge('update-jobs', 't2', 'realtime', 'b1'),
  edge('copy-outputs', 't1', 'galaxy-outputs', 'b3', 'download'),
  edge('copy-outputs', 't3', 'output-datasets', 'b3'),
  // Every straight route back to the history row runs along another arrow,
  // so this one curves.
  edge('write-history', 't2', 'history-row', 'b2', undefined, 'default'),
  edge('output-datasets', 'r', 'realtime', 't3', 'output rows'),
  edge('analysis-row', 'b2', 'realtime', 'l', 'analysis row'),

  edge('realtime', 't2', 'page', 'realtime', 'pushes changed rows'),
  edge('page', 'r', 'results', 'l', 'linked from the analyses list'),
  edge('output-datasets', 't2', 'results', 'b2', 'read by a results view')
]

const defaultEdgeOptions: DefaultEdgeOptions = {
  type: 'smoothstep',
  // A lane is a node like the steps inside it, and vue-flow raises a child
  // one above its parent; edges get the steps' height, or the lanes would
  // paint over them.
  zIndex: 1,
  markerEnd: { type: MarkerType.ArrowClosed, color: 'var(--ui-text-muted)' },
  style: { stroke: 'var(--ui-text-muted)', strokeWidth: 1.5 },
  labelStyle: { fill: 'var(--ui-text-toned)', fontSize: '11px' },
  labelBgStyle: { fill: 'var(--ui-bg)' },
  labelBgPadding: [4, 2],
  labelBgBorderRadius: 4
}

/**
 * Handle ids on every step node: `l` and `r` on the sides, `t1`–`t3` and
 * `b1`–`b3` at a quarter, half and three quarters along the top and bottom.
 * Every handle is a source and the flow runs in loose mode, so an edge may
 * end on any of them.
 */
const stepHandles = [
  { id: 'l', position: Position.Left, style: {} },
  { id: 'r', position: Position.Right, style: {} },
  { id: 't1', position: Position.Top, style: { left: '25%' } },
  { id: 't2', position: Position.Top, style: { left: '50%' } },
  { id: 't3', position: Position.Top, style: { left: '75%' } },
  { id: 'b1', position: Position.Bottom, style: { left: '25%' } },
  { id: 'b2', position: Position.Bottom, style: { left: '50%' } },
  { id: 'b3', position: Position.Bottom, style: { left: '75%' } }
]

// At this zoom every lane fits the frame's 560 px height and the labels stay
// readable; the controls' frame button fits the whole chart in view.
const OPENING_ZOOM = 0.75

const FLOW_ID = 'life-of-an-analysis'
const { findNode, getViewport, setCenter, dimensions } = useVueFlow(FLOW_ID)

const openStepId = ref<LifeOfAnAnalysisStepId>()
const openStep = computed(() => {
  const id = openStepId.value
  const node = id && findNode<StepData>(id)
  return id && node ? { id, label: node.data.label, ...lifeOfAnAnalysisExplanations[id] } : undefined
})
const panel = useTemplateRef<HTMLElement>('panel')
// The node button that opened the panel, which gets the focus back on close
let opener: HTMLElement | undefined

/**
 * vue-flow gives a node pointer events only while something listens to its
 * clicks, so the listener is here rather than on the node's button. Enter or
 * Space on the button clicks it, and the click reaches this listener too.
 */
async function openExplanation({ node, event }: NodeMouseEvent) {
  if (node.type !== 'step') {
    return
  }
  openStepId.value = (node.data as StepData).stepId
  opener = (event.target as HTMLElement | null)?.closest<HTMLElement>('.step-button') ?? undefined
  await nextTick()
  panel.value?.focus({ preventScroll: true })
}

function closeExplanation() {
  openStepId.value = undefined
  opener?.focus({ preventScroll: true })
  opener = undefined
}

/**
 * Brings a node that gets the keyboard focus into view; Escape there closes
 * its panel, as it does inside the panel. The browser scrolls
 * the frame to show a focused element, but vue-flow places nodes by a
 * transform and does not pan to a focused one itself (1.48.2), so the scroll
 * is undone and the viewport pans instead, keeping its zoom.
 */
function revealStep(id: LifeOfAnAnalysisStepId, event: FocusEvent) {
  // A click focuses the button too; only the keyboard's focus pans
  if (!(event.target as HTMLElement).matches(':focus-visible')) {
    return
  }
  const frame = (event.target as HTMLElement).closest<HTMLElement>('.life-of-an-analysis')
  requestAnimationFrame(() => {
    frame?.querySelectorAll<HTMLElement>('*').forEach((element) => {
      if (element.scrollLeft || element.scrollTop) {
        element.scrollLeft = 0
        element.scrollTop = 0
      }
    })
  })
  const node = findNode(id)
  if (!node) {
    return
  }
  const { x, y, zoom } = getViewport()
  const left = node.computedPosition.x * zoom + x
  const top = node.computedPosition.y * zoom + y
  const right = left + node.dimensions.width * zoom
  const bottom = top + node.dimensions.height * zoom
  if (left >= 0 && top >= 0 && right <= dimensions.value.width && bottom <= dimensions.value.height) {
    return
  }
  setCenter(
    node.computedPosition.x + node.dimensions.width / 2,
    node.computedPosition.y + node.dimensions.height / 2,
    { zoom, duration: 200 }
  )
}
</script>

<template>
  <div class="life-of-an-analysis not-prose">
    <ClientOnly>
      <VueFlow
        :id="FLOW_ID"
        :nodes="nodes"
        :edges="edges"
        :default-edge-options="defaultEdgeOptions"
        :default-viewport="{ x: 8, y: 8, zoom: OPENING_ZOOM }"
        :min-zoom="0.15"
        :max-zoom="1.5"
        :connection-mode="ConnectionMode.Loose"
        :nodes-draggable="false"
        :nodes-connectable="false"
        :elements-selectable="false"
        :nodes-focusable="false"
        :edges-focusable="false"
        :disable-keyboard-a11y="true"
        :edges-updatable="false"
        :zoom-on-scroll="false"
        :zoom-on-double-click="false"
        :delete-key-code="null"
        @node-click="openExplanation"
      >
        <template #node-lane="{ data }">
          <div
            class="lane"
            :class="{ shaded: data.shaded }"
          >
            <span class="lane-label">{{ data.label }}</span>
          </div>
        </template>

        <template #node-step="{ data }">
          <div
            class="step"
            :class="{ failure: data.failure, open: openStepId === data.stepId }"
          >
            <!-- Each step is one tab stop: vue-flow's own node focus is off,
                 since Enter on it only selects -->
            <button
              type="button"
              class="step-button"
              :aria-expanded="openStepId === data.stepId"
              aria-controls="life-of-an-analysis-explanation"
              @focus="revealStep(data.stepId, $event)"
              @keydown.esc="openStepId === data.stepId && closeExplanation()"
            >
              {{ data.label }}
            </button>
            <Handle
              v-for="handle in stepHandles"
              :id="handle.id"
              :key="handle.id"
              type="source"
              :position="handle.position"
              :style="handle.style"
              :connectable="false"
            />
            <Handle
              v-for="handle in data.bottomHandles ?? []"
              :id="handle.id"
              :key="handle.id"
              type="source"
              :position="Position.Bottom"
              :style="{ left: `${handle.left}px` }"
              :connectable="false"
            />
          </div>
        </template>

        <Panel
          v-if="openStep"
          position="bottom-left"
        >
          <section
            id="life-of-an-analysis-explanation"
            ref="panel"
            class="explanation"
            role="dialog"
            aria-labelledby="life-of-an-analysis-explanation-title"
            tabindex="-1"
            @keydown.esc.stop="closeExplanation"
          >
            <div class="explanation-header">
              <h3 id="life-of-an-analysis-explanation-title">
                {{ openStep.label }}
              </h3>
              <UButton
                icon="i-lucide-x"
                color="neutral"
                variant="ghost"
                size="xs"
                aria-label="Close"
                @click="closeExplanation"
              />
            </div>
            <p>{{ openStep.text }}</p>
            <ULink
              :to="openStep.to"
              class="explanation-link"
            >
              {{ openStep.linkText }}
            </ULink>
          </section>
        </Panel>

        <Background
          :gap="16"
          pattern-color="var(--ui-border)"
        />
        <Controls
          position="top-right"
          :show-interactive="false"
        />
      </VueFlow>

      <template #fallback>
        <p class="fallback">
          The chart draws in the browser. The numbered list below gives the same steps.
        </p>
      </template>
    </ClientOnly>
  </div>
</template>

<style scoped>
.life-of-an-analysis {
  height: 560px;
  margin-block: 1.5rem;
  border: 1px solid var(--ui-border);
  border-radius: var(--ui-radius);
  background: var(--ui-bg);
  overflow: hidden;
  /* So the panel can be no wider than the frame */
  container-type: inline-size;
}

.lane {
  width: 100%;
  height: 100%;
  border-bottom: 1px solid var(--ui-border);
  background: var(--ui-bg-muted);
  display: flex;
  align-items: center;
}

.lane.shaded {
  background: var(--ui-bg-elevated);
}

.lane-label {
  width: 130px;
  padding-inline: 16px;
  font-size: 14px;
  font-weight: 600;
  color: var(--ui-text-highlighted);
}

.step {
  position: relative;
  width: 100%;
  height: 100%;
  font-size: 12px;
  line-height: 1.3;
  color: var(--ui-text-highlighted);
  background: var(--ui-bg);
  border: 1px solid var(--ui-border-accented);
  border-radius: calc(var(--ui-radius) * 1.5);
}

/* Fills the node, so a click anywhere on it opens the explanation */
.step-button {
  position: absolute;
  inset: 0;
  padding: 6px 10px;
  font: inherit;
  color: inherit;
  text-align: center;
  background: transparent;
  border: 0;
  border-radius: inherit;
  display: flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
}

.step-button:focus-visible {
  outline: 2px solid var(--ui-primary);
  outline-offset: 2px;
}

.explanation {
  /* vue-flow's panel sits 15 px in from each edge */
  width: min(320px, calc(100cqw - 30px));
  padding: 12px 14px;
  font-size: 13px;
  line-height: 1.45;
  color: var(--ui-text);
  background: var(--ui-bg);
  border: 1px solid var(--ui-border-accented);
  border-radius: var(--ui-radius);
  box-shadow: 0 4px 16px rgb(0 0 0 / 0.12);
}

.explanation:focus-visible {
  outline: 2px solid var(--ui-primary);
}

.explanation-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 6px;
}

.explanation-header h3 {
  margin: 0;
  font-size: 14px;
  font-weight: 600;
  color: var(--ui-text-highlighted);
}

.explanation p {
  margin: 0 0 8px;
}

.explanation-link {
  font-weight: 500;
  color: var(--ui-primary);
}

.step.failure {
  color: var(--ui-error);
  border: 1px dashed var(--ui-error);
  font-weight: 600;
}

/* After the failure border, which would otherwise reset its colour */
.step:hover,
.step.open {
  border-color: var(--ui-primary);
}

/* Handles only anchor edges; nothing here can be connected. */
.step :deep(.vue-flow__handle) {
  opacity: 0;
  pointer-events: none;
  min-width: 0;
  min-height: 0;
  width: 1px;
  height: 1px;
  border: 0;
}

.life-of-an-analysis :deep(.vue-flow__node-lane),
.life-of-an-analysis :deep(.vue-flow__node-step) {
  padding: 0;
  border: 0;
  background: transparent;
  cursor: default;
}

.life-of-an-analysis :deep(.vue-flow__controls-button) {
  background: var(--ui-bg-elevated);
  border-bottom-color: var(--ui-border);
  fill: var(--ui-text);
}

.life-of-an-analysis :deep(.vue-flow__controls-button svg) {
  fill: var(--ui-text);
}

.fallback {
  padding: 1rem;
  color: var(--ui-text-muted);
}
</style>
