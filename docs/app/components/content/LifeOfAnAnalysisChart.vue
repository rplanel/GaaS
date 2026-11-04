<script setup lang="ts">
/**
 * The Life of an analysis chart: five swimlanes, time running left to right,
 * for the path where everything succeeds and the start endpoint's two failure
 * paths. Its nodes, edges and handles are in `utils/lifeOfAnAnalysisChart.ts`,
 * which says what they follow; this component draws them and opens a node's
 * explanation.
 *
 * Clicking a node, or pressing Enter or Space on it, opens a panel with what
 * the step does and the docs page that covers it
 * (`utils/lifeOfAnAnalysisExplanations.ts`).
 */
import type { NodeMouseEvent } from '@vue-flow/core'
import type { LifeOfAnAnalysisStepData } from '~/utils/lifeOfAnAnalysisChart'
import type { LifeOfAnAnalysisStepId } from '~/utils/lifeOfAnAnalysisExplanations'
import { Background } from '@vue-flow/background'
import { Controls } from '@vue-flow/controls'
import { ConnectionMode, Handle, Panel, Position, useVueFlow, VueFlow } from '@vue-flow/core'
import { computed, nextTick, ref, useTemplateRef } from 'vue'
import {
  lifeOfAnAnalysisDefaultEdgeOptions,
  lifeOfAnAnalysisEdges,
  lifeOfAnAnalysisNodes,
  lifeOfAnAnalysisStepHandles
} from '~/utils/lifeOfAnAnalysisChart'
import { lifeOfAnAnalysisExplanations } from '~/utils/lifeOfAnAnalysisExplanations'
import '@vue-flow/core/dist/style.css'
import '@vue-flow/controls/dist/style.css'

// At this zoom every lane fits the frame's 560 px height and the labels stay
// readable; the controls' frame button fits the whole chart in view.
const OPENING_ZOOM = 0.75

const FLOW_ID = 'life-of-an-analysis'
const { findNode, getViewport, setCenter, dimensions } = useVueFlow(FLOW_ID)

const openStepId = ref<LifeOfAnAnalysisStepId>()
const openStep = computed(() => {
  const id = openStepId.value
  const node = id && findNode<LifeOfAnAnalysisStepData>(id)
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
  openStepId.value = (node.data as LifeOfAnAnalysisStepData).stepId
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
        :nodes="lifeOfAnAnalysisNodes"
        :edges="lifeOfAnAnalysisEdges"
        :default-edge-options="lifeOfAnAnalysisDefaultEdgeOptions"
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
              v-for="handle in lifeOfAnAnalysisStepHandles"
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
