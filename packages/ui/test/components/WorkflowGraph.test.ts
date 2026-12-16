/**
 * The canvas and the step details beside or under it, as a reader meets them
 * (#89, #333).
 *
 * The derivation has its own suite in `../utils/workflowGraph.test.ts`; what
 * is here is what only a mounted canvas can answer — that the nodes and edges
 * really reach the DOM, that pressing a subworkflow node draws that
 * subworkflow's own graph, and that the details of the selected step share
 * the room with the canvas: beside it from a wide-enough container, under it
 * below that. Sizes cannot be asserted under happy-dom, so the classes that
 * carry the arrangement are what the tests read.
 *
 * The shapes that matter come from the committed recordings, put through the
 * real normaliser: a fan-in and a subworkflow nested in a subworkflow are the
 * two this canvas exists to draw, and neither could be trusted to a
 * hand-written fixture.
 */

import type { VueFlowStore } from '@vue-flow/core'
import type { JobState } from 'blendtype'
import type { DescribedStep } from 'nuxt-galaxy'
import type { GraphSelection } from '../../app/components/galaxy/workflow/Graph.vue'
import type { StepMark } from '../../app/utils/stepMarks'
import { UApp } from '#components'
import { mountSuspended } from '@nuxt/test-utils/runtime'
import { useVueFlow, VueFlow } from '@vue-flow/core'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { defineComponent, h, nextTick, ref } from 'vue'
import { FIXTURES } from '../../../nuxt-galaxy/test/characterisation/fixtures'
import { aStep, describedSteps } from '../../../nuxt-galaxy/test/describedSteps'
import Graph from '../../app/components/galaxy/workflow/Graph.vue'
import GraphConnection from '../../app/components/galaxy/workflow/GraphConnection.vue'
import GraphStepDetails from '../../app/components/galaxy/workflow/GraphStepDetails.vue'
import GraphView from '../../app/components/galaxy/workflow/GraphView.vue'
import { stepMarks } from '../../app/utils/stepMarks'
import { stepStateAccent } from '../../app/utils/stepStateLook'
import { workflowGraph } from '../../app/utils/workflowGraph'

/**
 * The canvas, or the whole view, inside a `UApp`, which anything portalling
 * to the body needs for its target.
 *
 * Sized, because Vue Flow measures its container: a canvas of no size lays
 * out all the same, but nothing is gained by pretending otherwise.
 */
async function mountIn(component: unknown, props: Record<string, unknown>, options?: { attachTo?: Element }) {
  return mountSuspended(defineComponent({
    setup: () => () => h(UApp, () => h(
      'div',
      { style: 'width: 1200px; height: 800px' },
      [h(component as never, props)],
    )),
  }), options)
}

/**
 * The canvas with `steps` and `marks` a test can replace, for the claims
 * about what survives a change of revision or a change of what the jobs are
 * doing. The whole view instead when handed `GraphView`, for the claims
 * about what a change of revision does to its frame.
 *
 * `wrapper.setProps` cannot serve: the wrapper is the sized `UApp` host, so it
 * would set a prop on that and never reach the canvas.
 */
async function mountReactive(steps: Record<string, DescribedStep>, marks?: Record<string, StepMark>, component: typeof Graph | typeof GraphView = Graph) {
  const current = ref(steps)
  const marked = ref(marks)
  const wrapper = await mountSuspended(defineComponent({
    setup: () => () => h(UApp, () => h(
      'div',
      { style: 'width: 1200px; height: 800px' },
      [h(component as never, { steps: current.value, marks: marked.value })],
    )),
  }))
  function setSteps(next: Record<string, DescribedStep>) {
    current.value = next
  }
  function setMarks(next: Record<string, StepMark>) {
    marked.value = next
  }
  return { wrapper, setSteps, setMarks }
}

/**
 * The store a mounted canvas made for itself, reached the way the DOM names
 * it, so a test can move a node exactly as a drag moves it or hear what the
 * canvas asks Vue Flow to do.
 */
function flowOf(wrapper: { find: (selector: string) => { attributes: (name: string) => string | undefined } }) {
  return useVueFlow(wrapper.find('.vue-flow__node').attributes('aria-describedby')!.replace('vue-flow__node-desc-', ''))
}

/**
 * Put a step far outside a stubbed frame, for the pan suite and the
 * frame-resize suite: the frame is 1000 × 600, and the step sits at
 * 4000 × 50, 120 wide and 60 tall, so everything of it hangs past the
 * frame's right edge and none of it below the bottom. The suites select
 * step 9 there; the re-select test arms step 8 there too, so that a pan
 * wired to the selection itself — which the frame not moving makes
 * wrong — would be caught.
 *
 * The stubs land on the sources the node wrapper derives from — its
 * watchers reset a `computedPosition` stub on any change of position,
 * selection or size — so the caller `await`s a tick after, and what the pan
 * then reads is already derived.
 */
function putStepFarOutside(flow: Pick<VueFlowStore, 'dimensions' | 'findNode'>, stepId: string) {
  flow.dimensions.value = { width: 1000, height: 600 }
  const node = flow.findNode(stepId)!
  node.position = { x: 4000, y: 50 }
  node.dimensions = { width: 120, height: 60 }
}

/**
 * The canvas, hearing every selection it emits, `undefined` included: the
 * claims about what clears a selection are about that `undefined`.
 */
async function mountListening(steps: Record<string, DescribedStep>, marks?: Record<string, StepMark>) {
  const selections: (GraphSelection | undefined)[] = []
  const wrapper = await mountSuspended(defineComponent({
    setup: () => () => h(UApp, () => h(Graph, {
      steps,
      marks,
      onSelect: (selection: GraphSelection | undefined) => selections.push(selection),
    })),
  }), { attachTo: document.body })
  return { wrapper, selections }
}

/** Whether a step is drawn as the selected one. */
function ringed(wrapper: { find: (selector: string) => { classes: () => string[] } }, id: string) {
  return wrapper.find(`[data-testid="workflow-node-${id}"]`).classes().includes('ring-primary')
}

/**
 * A dialog and a toast outlive the component that opened them: both are
 * portalled to the body, which no unmount empties, so the body is emptied
 * here instead.
 */
let mounted: { unmount: () => void } | undefined

afterEach(() => {
  mounted?.unmount()
  mounted = undefined
  document.body.innerHTML = ''
})

describe('galaxyWorkflowGraph', () => {
  it('draws one node per step of a published revision', async () => {
    const steps = describedSteps(FIXTURES.ccqtlToday)
    const wrapper = await mountIn(Graph, { steps })
    mounted = wrapper

    expect(wrapper.find('[data-testid="workflow-graph"]').exists()).toBe(true)
    for (const stepId of Object.keys(steps)) {
      expect(wrapper.find(`[data-testid="workflow-node-${stepId}"]`).exists()).toBe(true)
    }
    expect(wrapper.findAll('.vue-flow__node')).toHaveLength(Object.keys(steps).length)
  })

  it('draws both edges of an input fed by two upstream outputs', async () => {
    // The acceptance criterion the switch of source exists for: the live
    // payload keeps only the last of these two, with nothing to show for it.
    const wrapper = await mountIn(Graph, { steps: describedSteps(FIXTURES.fanIn) })
    mounted = wrapper

    // Step 19 is fed twice through one input by one upstream step, from two
    // of its outputs — so the two edges are distinguishable only if the
    // output's name is part of the edge's identity.
    expect(wrapper.find('[data-id="14:proviruses->19:batchmode|input_fastas"]').exists()).toBe(true)
    expect(wrapper.find('[data-id="14:viruses->19:batchmode|input_fastas"]').exists()).toBe(true)
  })

  it('anchors the two edges of a fan-in at the two outputs they really come from', async () => {
    // The half of AC2 the assertion above cannot see. Both edges were in the
    // DOM from the start, but every node had a single source handle, so the
    // two left and arrived at the same point with the same label: one line on
    // screen, two labels stacked on it, and a reader unable to tell that from
    // a single connection.
    const wrapper = await mountIn(Graph, { steps: describedSteps(FIXTURES.fanIn) })
    mounted = wrapper

    // Step 14 feeds step 19's one input from two of its outputs, so it has an
    // anchor for each rather than one for both.
    const anchors = wrapper.findAll('.vue-flow__node[data-id="14"] .vue-flow__handle[data-handlepos]')
      .map(handle => handle.attributes('data-handleid'))
    expect(anchors).toContain('proviruses')
    expect(anchors).toContain('viruses')

    // And they are at different places along the node's edge, which is what
    // makes the two lines distinguishable rather than coincident.
    const offsets = wrapper.findAll('.vue-flow__node[data-id="14"] .vue-flow__handle')
      .filter(handle => ['proviruses', 'viruses'].includes(handle.attributes('data-handleid') ?? ''))
      .map(handle => handle.attributes('style'))
    expect(new Set(offsets).size).toBe(2)
  })

  it('draws a step with ten outputs tall enough to keep its anchors 20 px apart', async () => {
    // #122. Every step was 96 px whatever it held, and the anchors are spread
    // evenly down its side, so ccqtl-today's step 2 put its ten 8.7 px apart:
    // 6 px handles with 2.7 px between them, ten edges leaving one smear.
    // Vue Flow never measures here, so what is read is what it is told — the
    // height on the step and the offset on each anchor — never the drawing.
    const wrapper = await mountIn(Graph, { steps: describedSteps(FIXTURES.ccqtlToday) })
    mounted = wrapper

    const step = wrapper.find<HTMLElement>('.vue-flow__node[data-id="2"]')
    const height = Number.parseFloat(step.element.style.height)
    const offsets = step.findAll<HTMLElement>('.vue-flow__handle.source')
      .map(handle => (Number.parseFloat(handle.element.style.top) / 100) * height)

    expect(offsets).toHaveLength(10)
    // To a hundredth of a pixel: the offsets are percentages, and an eleventh
    // of a hundred is not exact in floating point.
    const gaps = offsets.slice(1).map((offset, index) => Math.round((offset - offsets[index]!) * 100) / 100)
    expect(Math.min(...gaps)).toBeGreaterThanOrEqual(20)
  })

  it('still anchors a step that neither declares an output nor is read from', async () => {
    // A node with no handle at all is one Vue Flow can route no edge to, so a
    // single-step workflow must not render handle-less.
    const wrapper = await mountIn(Graph, { steps: { 0: aStep(0, { type: 'data_input', tool_id: null, tool_version: null }) } })
    mounted = wrapper

    expect(wrapper.findAll('.vue-flow__node[data-id="0"] .vue-flow__handle').length).toBeGreaterThan(0)
  })

  it('names a connection pointing at no step instead of dropping it silently', async () => {
    const wrapper = await mountIn(Graph, {
      steps: {
        0: aStep(0, { type: 'data_input', tool_id: null, tool_version: null }),
        1: aStep(1, { input_connections: { other: { id: 7, output_name: 'output' } } }),
      },
    })
    mounted = wrapper

    const warning = wrapper.find('[data-testid="graph-dangling"]')
    expect(warning.exists()).toBe(true)
    expect(warning.text()).toContain('7 → 1.other')
  })

  it('says nothing when every connection is drawn', async () => {
    const wrapper = await mountIn(Graph, { steps: describedSteps(FIXTURES.ccqtlToday) })
    mounted = wrapper

    expect(wrapper.find('[data-testid="graph-dangling"]').exists()).toBe(false)
  })

  it('emits the step a reader presses, with the level it was pressed on', async () => {
    const steps = describedSteps(FIXTURES.ccqtlToday)
    const selections: unknown[] = []
    const wrapper = await mountSuspended(defineComponent({
      setup: () => () => h(UApp, () => h(Graph, {
        steps,
        onSelect: (selection: unknown) => selections.push(selection),
      })),
    }))
    mounted = wrapper

    await wrapper.find('.vue-flow__node[data-id="2"]').trigger('click')
    await nextTick()

    expect(selections).toHaveLength(1)
    expect(selections[0]).toMatchObject({ stepId: '2', path: [] })
    // The level comes with it, so whatever renders the selection can name the
    // steps feeding it without knowing how deep the canvas has been drilled.
    expect(Object.keys((selections[0] as { level: Record<string, unknown> }).level)).toEqual(Object.keys(steps))
  })

  it('forgets a reader\'s place when a different revision arrives, and keeps it across a refetch', async () => {
    // Two defects in one assertion. The reset was keyed on the steps' *ids*,
    // which are `order_index`es — so any two workflows of the same length
    // shared them, and since the analysis page mounts this panel without a
    // `:key`, routing from one analysis to another kept the first one's
    // drill-down. Keyed on the object instead, the Retry beside an
    // unavailable tool would throw the reader's place away on every refetch.
    const nested = describedSteps(FIXTURES.subworkflowNested)
    const { wrapper, setSteps } = await mountReactive(nested)
    mounted = wrapper

    await wrapper.find('[data-testid="open-subworkflow-8"]').trigger('click')
    await nextTick()
    expect(wrapper.find('[data-testid="graph-trail-8"]').exists()).toBe(true)

    // A refetch of the same revision: a new object, the same steps.
    setSteps({ ...nested })
    await nextTick()
    expect(wrapper.find('[data-testid="graph-trail-8"]').exists()).toBe(true)

    // A different revision, of the same length: different uuids, so the place
    // goes.
    setSteps(Object.fromEntries(
      Object.entries(nested).map(([stepId, step]) => [stepId, { ...step, uuid: `other-${stepId}` }]),
    ))
    await nextTick()
    expect(wrapper.find('[data-testid="graph-trail-8"]').exists()).toBe(false)
  })

  it('falls back to the deepest drawable level rather than a blank canvas', async () => {
    // Reachable when a refetch answers a revision that no longer declares the
    // step a reader had drilled into. Drawn at the raw path, the canvas went
    // blank *and* the breadcrumb vanished with it, so there was no way back.
    const nested = describedSteps(FIXTURES.subworkflowNested)
    const { wrapper, setSteps } = await mountReactive(nested)
    mounted = wrapper

    await wrapper.find('[data-testid="open-subworkflow-8"]').trigger('click')
    await nextTick()
    expect(wrapper.findAll('.vue-flow__node')).toHaveLength(9)

    // The same steps by uuid — so the reset above does not fire — but step 8
    // embeds nothing any more.
    setSteps({ ...nested, 8: { ...nested['8']!, subworkflow: null } })
    await nextTick()

    expect(wrapper.findAll('.vue-flow__node')).toHaveLength(14)
    expect(wrapper.find('[data-testid="graph-trail-root"]').exists()).toBe(false)
  })

  it('leaves no stored layout behind, so the next render lays the graph out again', async () => {
    // Q6: dragging is allowed and positions are deliberately not persisted.
    // Nothing writes them, and this is what says so — a canvas that started
    // remembering a layout would have to write it somewhere a reader's
    // browser keeps.
    const before = { local: Object.keys({ ...localStorage }), session: Object.keys({ ...sessionStorage }) }
    const wrapper = await mountIn(Graph, { steps: describedSteps(FIXTURES.ccqtlToday) })
    mounted = wrapper
    await nextTick()

    // Compared against what was there rather than against nothing: the app
    // around the canvas keeps a colour-mode preference, and the claim is that
    // *this* component adds no key of its own.
    expect(Object.keys({ ...localStorage })).toEqual(before.local)
    expect(Object.keys({ ...sessionStorage })).toEqual(before.session)
    // And dragging is on rather than merely defaulted, which is the half of
    // the criterion the storage check cannot see.
    expect(wrapper.find('.vue-flow__node[data-id="0"]').classes()).toContain('draggable')
  })
})

describe('galaxyWorkflowGraph, on a subworkflow step', () => {
  const steps = describedSteps(FIXTURES.subworkflowNested)

  it('draws it as one node with a way into it, not as the steps it holds', async () => {
    const wrapper = await mountIn(Graph, { steps })
    mounted = wrapper

    // 14 outer steps, although the definition holds 21 nested ones as well.
    expect(wrapper.findAll('.vue-flow__node')).toHaveLength(14)
    expect(wrapper.find('[data-testid="open-subworkflow-8"]').exists()).toBe(true)
    // And only the subworkflow steps carry one.
    expect(wrapper.findAll('[data-testid^="open-subworkflow-"]')).toHaveLength(2)
  })

  it('draws that subworkflow\'s own graph when the node is opened', async () => {
    const wrapper = await mountIn(Graph, { steps })
    mounted = wrapper

    await wrapper.find('[data-testid="open-subworkflow-8"]').trigger('click')
    await nextTick()

    // The nine steps of the subworkflow, in place of the fourteen outer ones.
    expect(wrapper.findAll('.vue-flow__node')).toHaveLength(9)
    expect(wrapper.find('[data-testid="graph-trail-8"]').text()).toBe(steps['8']!.label)
  })

  it('goes two levels down, and back out again', async () => {
    const wrapper = await mountIn(Graph, { steps })
    mounted = wrapper

    await wrapper.find('[data-testid="open-subworkflow-8"]').trigger('click')
    await nextTick()
    // The subworkflow holds a subworkflow of its own, at its own step 8.
    await wrapper.find('[data-testid="open-subworkflow-8"]').trigger('click')
    await nextTick()

    expect(wrapper.findAll('.vue-flow__node')).toHaveLength(12)
    expect(wrapper.find('[data-testid="graph-trail-8-8"]').exists()).toBe(true)

    // Back to the workflow itself, which is the way out a reader needs.
    await wrapper.find('[data-testid="graph-trail-root"]').trigger('click')
    await nextTick()
    expect(wrapper.findAll('.vue-flow__node')).toHaveLength(14)
    expect(wrapper.find('[data-testid="graph-trail-root"]').exists()).toBe(false)
  })

  it('has Vue Flow measure the anchors again once a level of other heights is drawn', async () => {
    // #122. A level's nodes are keyed by order index, so opening step 8
    // redraws node 5 as another step: 96 px outside, the seven outputs of
    // rna_starsolo and 160 px inside. Vue Flow keeps the anchor offsets it
    // measured, and routes every edge to them, until something has it
    // measure again. Its ResizeObserver does for a step that changes size,
    // as this one does; nothing does for anchors that move inside a step
    // that keeps its size, so the canvas asks on every new level.
    const wrapper = await mountIn(Graph, { steps })
    mounted = wrapper
    const flow = flowOf(wrapper)
    const heightOf = (id: string) => wrapper.find<HTMLElement>(`.vue-flow__node[data-id="${id}"]`).element.style.height
    expect(heightOf('5')).toBe('96px')

    // What step 5 was drawn at when Vue Flow was asked, since asked before
    // the new level reaches the DOM it measures the old one. No ids is Vue
    // Flow's own way of saying every node.
    const heightsWhenAsked: string[] = []
    flow.onUpdateNodeInternals((ids) => {
      if (ids.length === 0 || ids.includes('5')) {
        heightsWhenAsked.push(heightOf('5'))
      }
    })
    await wrapper.find('[data-testid="open-subworkflow-8"]').trigger('click')
    await nextTick()

    expect(heightsWhenAsked).toContain('160px')
  })

  it('emits the nested step it is inside, so nothing joins it to a job row', async () => {
    // A job row's `step_id` is the *outer* step's order index, so a nested
    // step has no row of its own. #90 reads the path to know that.
    const selections: { stepId: string, path: string[] }[] = []
    const wrapper = await mountSuspended(defineComponent({
      setup: () => () => h(UApp, () => h(Graph, {
        steps,
        onSelect: (selection: { stepId: string, path: string[] } | undefined) => {
          if (selection) {
            selections.push(selection)
          }
        },
      })),
    }))
    mounted = wrapper

    await wrapper.find('[data-testid="open-subworkflow-8"]').trigger('click')
    await nextTick()
    await wrapper.find('.vue-flow__node[data-id="1"]').trigger('click')
    await nextTick()

    expect(selections.at(-1)).toMatchObject({ stepId: '1', path: ['8'] })
  })
})

/**
 * The view a graph opens on (#329).
 *
 * Under happy-dom Vue Flow never measures and `pane-ready` never fires, so
 * these tests emit both events from the canvas's `VueFlow` itself, in each
 * order a browser can deliver them, and hear whether the canvas asks Vue Flow
 * for a fit. `fitView` is mocked: whether a fit then shows every step is the
 * browser's to say.
 */
describe('galaxyWorkflowGraph, asking for its opening fit', () => {
  /** The fit button's own options, which the opening fit must share. */
  const FIT = { padding: 0.15, duration: 300 }

  async function mountWithFlow() {
    const wrapper = await mountIn(Graph, { steps: describedSteps(FIXTURES.fanIn) })
    mounted = wrapper
    const flow = flowOf(wrapper)
    const fitView = vi.spyOn(flow, 'fitView').mockResolvedValue(true)
    return { flow, fitView, vueFlow: wrapper.findComponent(VueFlow) }
  }

  it('asks for a fit once the pane is ready when the nodes were initialised first', async () => {
    const { flow, fitView, vueFlow } = await mountWithFlow()

    vueFlow.vm.$emit('nodesInitialized', flow.nodes.value)
    vueFlow.vm.$emit('paneReady', flow)
    await nextTick()

    expect(fitView).toHaveBeenCalledWith(FIT)
  })

  it('asks for a fit again when the nodes are initialised after the pane is ready', async () => {
    // The usual order. The fit at pane-ready comes before the nodes are
    // measured, and Vue Flow fits only measured nodes, so this second fit is
    // the one that frames the graph.
    const { flow, fitView, vueFlow } = await mountWithFlow()
    vueFlow.vm.$emit('paneReady', flow)
    await nextTick()
    fitView.mockClear()

    vueFlow.vm.$emit('nodesInitialized', flow.nodes.value)
    await nextTick()

    expect(fitView).toHaveBeenCalledWith(FIT)
  })
})

/**
 * A step selected while its details take room from the frame is panned back
 * into view, never refitted (#333): the zoom is the reader's, and a fit
 * would choose another one.
 *
 * As with the opening fit, `pane-ready` is emitted by hand and the store's
 * measurements are stubbed, because happy-dom measures nothing. The pan
 * reads the same numbers the browser would: the frame's size, the
 * viewport's transform, and the selected node's box on the canvas.
 */
describe('galaxyWorkflowGraph, panning a selected step into view (#333)', () => {
  /**
   * The canvas with a selected step, its pane readied by hand. The step's
   * box is stubbed far outside the frame by `putStep9FarOutside`; the
   * `in frame` test moves it back in.
   */
  async function mountWithSelectedStep() {
    const wrapper = await mountIn(Graph, { steps: describedSteps(FIXTURES.subworkflowNested) })
    mounted = wrapper
    const flow = flowOf(wrapper)
    const setViewport = vi.spyOn(flow, 'setViewport').mockResolvedValue(true)
    const fitView = vi.spyOn(flow, 'fitView').mockResolvedValue(true)
    wrapper.findComponent(VueFlow).vm.$emit('paneReady', flow)
    await nextTick()
    fitView.mockClear()

    await wrapper.find('.vue-flow__node[data-id="9"]').trigger('click')
    await nextTick()
    putStepFarOutside(flow, '9')
    await nextTick()
    return { wrapper, flow, setViewport, fitView, node: flow.findNode('9')! }
  }

  it('pans the selected step back into frame, keeping the zoom exactly', async () => {
    const { wrapper, setViewport, fitView } = await mountWithSelectedStep()

    // `wrapper.vm` is the sized `UApp` host, so the canvas is found by its
    // own component.
    wrapper.findComponent(Graph).vm.panSelectionIntoView()

    // 0 + 4000·1 = 4000 screen px, 120 wide: 3120 px of the step hang past
    // the 1000 px frame plus the 16 px of margin, so the translation moves
    // left by 3136. The step was already in frame top to bottom (50 + 60
    // of 600), so that axis is untouched — and so is the zoom, which is
    // the whole point.
    expect(setViewport).toHaveBeenCalledWith({ x: -3136, y: 0, zoom: 1 }, { duration: 300 })
    expect(fitView, 'a pan is never a fit').not.toHaveBeenCalled()
  })

  it('pans a step that hangs past the bottom back up, keeping the zoom exactly', async () => {
    // R5 of !330: the bottom branch is the one the details-under arrangement
    // leans on — selecting shortens the frame (38dvh) and pushes a low step
    // out at the bottom — so its sign is pinned the way the right branch's
    // is.
    const { wrapper, setViewport, node } = await mountWithSelectedStep()
    node.position = { x: 100, y: 650 }
    await nextTick()

    wrapper.findComponent(Graph).vm.panSelectionIntoView()

    // 0 + 650·1 = 650 screen px, 60 tall: 126 px of the step hang past the
    // 600 px frame minus the 16 px of margin, so the translation moves up
    // by 126. The step was already in frame left to right (100 + 120 of
    // 1000), so that axis is untouched.
    expect(setViewport).toHaveBeenCalledWith({ x: 0, y: -126, zoom: 1 }, { duration: 300 })
  })

  it('pans a step that hangs past the left edge back right, keeping the zoom exactly', async () => {
    const { wrapper, setViewport, node } = await mountWithSelectedStep()
    node.position = { x: -100, y: 100 }
    await nextTick()

    wrapper.findComponent(Graph).vm.panSelectionIntoView()

    // 0 + (-100)·1 = -100 screen px: the step starts 116 px left of the
    // 16 px margin, so the translation moves right by 116. It was already
    // in frame top to bottom (100 + 60 of 600).
    expect(setViewport).toHaveBeenCalledWith({ x: 116, y: 0, zoom: 1 }, { duration: 300 })
  })

  it('pans a step that hangs past the top back down, keeping the zoom exactly', async () => {
    // R9 of !330: the top branch, the last one the suite did not exercise —
    // a reader zoomed in presses a node whose top the frame's top edge has
    // cut off.
    const { wrapper, setViewport, node } = await mountWithSelectedStep()
    node.position = { x: 100, y: -50 }
    await nextTick()

    wrapper.findComponent(Graph).vm.panSelectionIntoView()

    // 0 + (-50)·1 = -50 screen px: the step starts 66 px above the 16 px
    // margin, so the translation moves down by 66. It was already in frame
    // left to right (100 + 120 of 1000), and its bottom (10) is above the
    // frame's bottom margin (584), so only this branch fires.
    expect(setViewport).toHaveBeenCalledWith({ x: 0, y: 66, zoom: 1 }, { duration: 300 })
  })

  it('moves nothing when the selected step is already fully in frame', async () => {
    const { wrapper, setViewport, node } = await mountWithSelectedStep()
    node.position = { x: 100, y: 100 }
    await nextTick()

    wrapper.findComponent(Graph).vm.panSelectionIntoView()

    expect(setViewport).not.toHaveBeenCalled()
  })

  it('asks for nothing while the pane is not ready yet', async () => {
    // No `pane-ready` under happy-dom, so the canvas holds no measured
    // pane: the pan must leave the viewport alone rather than reach for
    // numbers that were never read.
    const wrapper = await mountIn(Graph, { steps: describedSteps(FIXTURES.subworkflowNested) })
    mounted = wrapper
    const flow = flowOf(wrapper)
    const setViewport = vi.spyOn(flow, 'setViewport').mockResolvedValue(true)

    await wrapper.find('.vue-flow__node[data-id="9"]').trigger('click')

    wrapper.findComponent(Graph).vm.panSelectionIntoView()
    await nextTick()

    expect(setViewport).not.toHaveBeenCalled()
  })
})

describe('galaxyWorkflowGraphView', () => {
  const steps = describedSteps(FIXTURES.subworkflowNested)

  it('gives the graph the whole width until a step is selected, then shares the room with the details', async () => {
    // #333. On the analysis page the graph sits inside a dashboard panel, so
    // a details column held back from the viewport was room the graph never
    // had: the graph takes everything until a step is selected, and the
    // details then take their share — beside the graph from a 1024 px
    // container (`@5xl`), under it below that, where the page scrolls.
    const wrapper = await mountIn(GraphView, { steps })
    mounted = wrapper

    const arrangement = wrapper.find('[data-testid="graph-arrangement"]')
    const frame = wrapper.find('[data-testid="graph-frame"]')

    expect(wrapper.find('[data-testid="graph-detail-panel"]').exists(), 'no details while nothing is selected').toBe(false)
    expect(arrangement.classes()).toContain('grid-cols-1')
    expect(frame.classes()).toContain('h-[clamp(22rem,65dvh,56rem)]')
    // R3 of !330: the two columns are the selection's doing — the class is
    // bound on it and on nothing else — so an unselected graph keeps the
    // whole row to itself even where a container query would allow two.
    expect(arrangement.classes(), 'two columns only once a step is selected').not.toContain('@5xl:grid-cols-[minmax(0,1fr)_clamp(20rem,36cqw,30rem)]')
    // R4 of !330: the queries measure the graph view's own box, which the
    // root declares — without it they would read the nearest ancestor
    // container, or the viewport, and the arrangement would follow the
    // wrong width.
    expect(wrapper.find('[data-testid="workflow-graph-view"]').classes()).toContain('@container')
    // R7 of !330: the cue the always-there details used to carry, shown
    // until a step is selected to carry its own.
    expect(wrapper.text()).toContain('Select a step to see what it runs and what feeds it')

    await wrapper.find('.vue-flow__node[data-id="9"]').trigger('click')
    await nextTick()

    const details = wrapper.find('[data-testid="graph-detail-panel"]')
    expect(details.exists()).toBe(true)
    expect(details.attributes('aria-label')).toBe('Step details')
    // One column under a 1024 px container, two from it: the details take
    // between a fifth and a third of the room, never narrower than 20rem
    // nor wider than 30rem.
    expect(arrangement.classes()).toContain('grid-cols-1')
    expect(arrangement.classes()).toContain('@5xl:grid-cols-[minmax(0,1fr)_clamp(20rem,36cqw,30rem)]')
    // Shorter while the details sit under it — the page scrolls, and the
    // frame leaves the rest of the viewport's budget to them — as tall as
    // ever where they sit beside it.
    expect(frame.classes()).toContain('h-[clamp(16rem,38dvh,56rem)]')
    expect(frame.classes()).toContain('@5xl:h-[clamp(22rem,65dvh,56rem)]')
    // R6 of !330: beside the graph the details keep the frame's height and
    // scroll what runs longer within it, instead of stretching the row
    // below the frame.
    expect(details.classes()).toContain('@5xl:h-[clamp(22rem,65dvh,56rem)]')
    expect(details.classes()).toContain('@5xl:overflow-y-auto')
    // R7 of !330: a step is selected now, and the hint has said its piece.
    expect(wrapper.text(), 'the hint goes once a step is selected').not.toContain('Select a step to see what it runs')
  })

  it('shows what feeds the selected step, named as the canvas names it', async () => {
    const wrapper = await mountIn(GraphView, { steps })
    mounted = wrapper

    await wrapper.find('.vue-flow__node[data-id="9"]').trigger('click')
    await nextTick()

    const details = wrapper.find('[data-testid="graph-step-details"]')
    // The edges feeding it, which is the one thing a reader cannot get off a
    // node: the input's name, and the step and output it comes from.
    const fedBy = Object.keys(steps['9']!.input_connections)
    expect(fedBy.length).toBeGreaterThan(0)
    for (const inputName of fedBy) {
      expect(details.text()).toContain(inputName)
    }
  })

  it('offers the way into a subworkflow from the panel as well as from the node', async () => {
    const wrapper = await mountIn(GraphView, { steps })
    mounted = wrapper

    await wrapper.find('.vue-flow__node[data-id="8"]').trigger('click')
    await nextTick()

    const open = wrapper.find('[data-testid="graph-open-subworkflow"]')
    expect(open.exists()).toBe(true)
    await open.trigger('click')
    await nextTick()

    expect(wrapper.findAll('.vue-flow__node')).toHaveLength(9)
  })

  it('lays the graph out downwards when asked, and says which way it will go next', async () => {
    // Q6 is "left-to-right **by default**", so there is another way to lay it
    // out. The button carries no visible label — it read `LR`/`TB`, the
    // layout library's vocabulary — so what it will do is in its aria-label
    // and its icon, and that is what is asserted.
    const wrapper = await mountIn(GraphView, { steps })
    mounted = wrapper

    const posOf = () => wrapper.find('.vue-flow__node[data-id="9"] .vue-flow__handle[data-handlepos]')
      .attributes('data-handlepos')
    expect(posOf()).toBe('left')

    const toggle = wrapper.find('[data-testid="graph-direction"]')
    expect(toggle.attributes('aria-label')).toBe('Lay the graph out downwards')
    await toggle.trigger('click')
    await nextTick()

    // The anchors moved to the top and bottom, which is what routes the
    // edges the other way about.
    expect(posOf()).toBe('top')
    expect(toggle.attributes('aria-label')).toBe('Lay the graph out left to right')
  })

  it('keeps the details in the page rather than a slideover, whatever the width', async () => {
    // #333. A slideover meant the #detail slot was mounted twice — once in
    // the column, once in the slideover — and #90 puts a live job block in
    // it. The details are one labelled region in the page's own flow, so
    // one copy serves every width.
    const wrapper = await mountIn(GraphView, { steps })
    mounted = wrapper

    expect(document.body.querySelector('[role="dialog"]')).toBeNull()

    await wrapper.find('.vue-flow__node[data-id="9"]').trigger('click')
    await nextTick()

    expect(document.body.querySelector('[role="dialog"]')).toBeNull()
    const details = wrapper.find('[data-testid="graph-detail-panel"]')
    expect(details.exists()).toBe(true)
    expect(details.text()).toContain('Fed by')
    expect(wrapper.findAll('[data-testid="graph-step-details"]')).toHaveLength(1)
  })
})

describe('galaxyWorkflowGraph, following a running invocation', () => {
  /** An input feeding a tool feeding a tool: two steps that run jobs, and an edge out of each. */
  const chain = {
    0: aStep(0, { type: 'data_input', tool_id: null, tool_version: null }),
    1: aStep(1, { input_connections: { input: { id: 0, output_name: 'output' } } }),
    2: aStep(2, { input_connections: { input: { id: 1, output_name: 'out_file1' } } }),
  }

  /** The marks the analysis panel hands the canvas, derived as it derives them. */
  function marks(steps: Record<string, DescribedStep>, jobs: { step_id: number, state: JobState }[]) {
    return stepMarks(steps, jobs)
  }

  const stateOf = (wrapper: { find: (s: string) => { attributes: (a: string) => string | undefined } }, id: string) =>
    wrapper.find(`[data-testid="workflow-node-${id}"]`).attributes('data-state')

  it('colours each node by what that step is doing', async () => {
    // AC1. The input step at 0 runs no job and is never coloured by run
    // state; the two tool steps are.
    const wrapper = await mountIn(Graph, {
      steps: chain,
      marks: marks(chain, [{ step_id: 1, state: 'running' }, { step_id: 2, state: 'queued' }]),
    })
    mounted = wrapper

    expect(stateOf(wrapper, '0')).toBe('unmarked')
    expect(stateOf(wrapper, '1')).toBe('running')
    expect(stateOf(wrapper, '2')).toBe('queued')
  })

  it('draws a skipped step differently from one that has not started', async () => {
    // AC4, and the reason it is worth its own criterion: a conditional
    // Galaxy declined to run and a step whose turn has not come are two
    // different answers, and collapsing them tells the reader the wrong one.
    const wrapper = await mountIn(Graph, {
      steps: chain,
      marks: marks(chain, [{ step_id: 1, state: 'skipped' }]),
    })
    mounted = wrapper

    expect(stateOf(wrapper, '1')).toBe('skipped')
    expect(stateOf(wrapper, '2')).toBe('notStarted')

    // Distinct on screen, not only in an attribute: a different word and a
    // different icon, which is what a reader actually has to tell apart.
    const skipped = wrapper.find('[data-testid="node-mark-1"]')
    const notStarted = wrapper.find('[data-testid="node-mark-2"]')
    expect(skipped.attributes('aria-label')).toBe('Skipped')
    expect(notStarted.attributes('aria-label')).toBe('Not started')
    expect(skipped.html()).not.toBe(notStarted.html())
  })

  it('draws a paused step as paused, and offers nothing to resume it', async () => {
    // AC5. Galaxy pauses a job whose input dataset is paused or errored; the
    // graph says so and stops there, because resuming runs under a service
    // account and who may do it is unanswered (Q21).
    const wrapper = await mountIn(Graph, {
      steps: chain,
      marks: marks(chain, [{ step_id: 1, state: 'ok' }, { step_id: 2, state: 'paused' }]),
    })
    mounted = wrapper

    expect(stateOf(wrapper, '2')).toBe('paused')
    expect(wrapper.find('[data-testid="node-mark-2"]').attributes('aria-label')).toBe('Paused')
    expect(wrapper.html().toLowerCase()).not.toContain('resume')
  })

  it('animates the edge leaving a running step, and no other', async () => {
    // AC2, in the DOM rather than in the derivation: Vue Flow puts its own
    // `animated` class on the edge, and that is the whole of the drawing.
    const wrapper = await mountIn(Graph, {
      steps: chain,
      marks: marks(chain, [{ step_id: 1, state: 'running' }, { step_id: 2, state: 'queued' }]),
    })
    mounted = wrapper

    const edgeFrom = (id: string) => wrapper.find(`.vue-flow__edge[data-id^="${id}:"]`)
    expect(edgeFrom('1').classes()).toContain('animated')
    expect(edgeFrom('0').classes()).not.toContain('animated')
    // Drawn by the canvas's own edge (#135), whose line is still the path
    // Vue Flow's flowing style animates.
    expect(edgeFrom('1').classes()).toContain('vue-flow__edge-connection')
    expect(edgeFrom('1').find('path.vue-flow__edge-path').exists()).toBe(true)
  })

  it('badges a mapped step with every one of its jobs', async () => {
    // AC3, and what #84 had to land for: before it, a step mapping over
    // fifteen elements recorded nothing at all and this would read zero.
    const jobs: { step_id: number, state: JobState }[] = [
      ...Array.from({ length: 12 }, () => ({ step_id: 1, state: 'ok' as const })),
      ...Array.from({ length: 3 }, () => ({ step_id: 1, state: 'running' as const })),
    ]
    const wrapper = await mountIn(Graph, { steps: chain, marks: marks(chain, jobs) })
    mounted = wrapper

    expect(wrapper.find('[data-testid="node-count-1"]').text()).toBe('12/15 Succeeded, 3 Running')
    // And a step with one job is not badged: its colour already says it.
    expect(wrapper.find('[data-testid="node-count-2"]').exists()).toBe(false)
  })

  it('never carries a mark into a subworkflow, where the same index means another step', async () => {
    // A nested step's `order_index` collides with an outer step's — they are
    // both 0, 1, 2 — and a job row's `step_id` is the *outer* one's. Handing
    // the level's marks straight down would mark the wrong steps with real
    // states, which is worse than marking nothing.
    const outer = describedSteps(FIXTURES.subworkflowNested)
    const wrapper = await mountIn(Graph, {
      steps: outer,
      marks: stepMarks({ 0: aStep(0) }, [{ step_id: 0, state: 'running' }]),
    })
    mounted = wrapper

    await wrapper.find('[data-testid="open-subworkflow-8"]').trigger('click')
    await nextTick()

    expect(wrapper.find('[data-testid="graph-trail-8"]').exists()).toBe(true)
    expect(stateOf(wrapper, '0')).toBe('unmarked')
    expect(wrapper.findAll('.vue-flow__edge.animated')).toHaveLength(0)
  })

  it('keeps a node where a reader dragged it when the marks change', async () => {
    // Q6 says dragging is allowed, and #90 is what nearly took it away. Vue
    // Flow re-parses whenever the `nodes` array changes and
    // `Object.assign(existingNode, node)` puts the laid-out position back
    // (`vue-flow-core.mjs:3573`), so carrying the marks *inside* the node
    // data snapped every dragged node home on each realtime refetch — on the
    // one screen where the marks change every few seconds.
    const { wrapper, setMarks } = await mountReactive(chain, marks(chain, [{ step_id: 1, state: 'queued' }]))
    mounted = wrapper

    const flow = flowOf(wrapper)
    const transform = () => wrapper.find('.vue-flow__node[data-id="1"]').attributes('style')

    flow.updateNode('1', { position: { x: 999, y: 777 } })
    await nextTick()
    expect(transform(), 'the node moved').toContain('translate(999px,777px)')

    setMarks(marks(chain, [{ step_id: 1, state: 'running' }]))
    await nextTick()

    expect(transform(), 'and stayed where it was put').toContain('translate(999px,777px)')
    // And the mark still arrived, which is what makes this a fix rather than
    // a canvas that stopped listening.
    expect(stateOf(wrapper, '1')).toBe('running')
  })

  it('draws no run state at all when the canvas is handed no marks', async () => {
    // Invoke-mode, and every canvas before #90: one canvas, no mode (Q2').
    const wrapper = await mountIn(Graph, { steps: chain })
    mounted = wrapper

    expect(stateOf(wrapper, '1')).toBe('unmarked')
    expect(wrapper.find('[data-testid="node-mark-1"]').exists()).toBe(false)
    expect(wrapper.findAll('.vue-flow__edge.animated')).toHaveLength(0)
  })
})

describe('galaxyWorkflowGraph, routing a connection', () => {
  // #136. Vue Flow never measures here, so where a line runs is not read:
  // what is read is whether it is drawn through its route, one cubic per
  // piece, or as the one bezier between its anchors.

  it('draws a connection round the steps between until a reader drags one of its steps, and keeps it so across a refetch', async () => {
    const steps = describedSteps(FIXTURES.ccqtlToday)
    const routed = workflowGraph(steps).edges.filter(edge => edge.data.route !== null)
    const { wrapper, setMarks } = await mountReactive(steps, stepMarks(steps, [{ step_id: 2, state: 'queued' }]))
    mounted = wrapper

    const cubics = (id: string) => wrapper.find(`.vue-flow__edge[data-id="${id}"] path.vue-flow__edge-path`).attributes('d')!.split(' C').length - 1
    const [moving, ...others] = routed
    const elsewhere = others.find(edge => edge.source !== moving!.source && edge.target !== moving!.source)!
    expect(elsewhere, 'a routed connection that does not touch the step dragged').toBeDefined()
    expect(cubics(moving!.id)).toBe(moving!.data.route!.through.length + 1)

    flowOf(wrapper).updateNode(moving!.source, { position: { x: 999, y: 777 } })
    await nextTick()
    expect(cubics(moving!.id), 'dragged off its route').toBe(1)
    expect(cubics(elsewhere.id), 'and nothing else is').toBe(elsewhere.data.route!.through.length + 1)

    // The analysis panel hands the canvas new marks on every realtime event.
    // The step stays where it was put, so its connection stays off its route.
    setMarks(stepMarks(steps, [{ step_id: 2, state: 'running' }]))
    await nextTick()
    expect(wrapper.find(`.vue-flow__node[data-id="${moving!.source}"]`).attributes('style')).toContain('translate(999px,777px)')
    expect(wrapper.find('[data-testid="workflow-node-2"]').attributes('data-state')).toBe('running')
    expect(cubics(moving!.id)).toBe(1)
  })
})

describe('galaxyWorkflowGraph, naming a connection', () => {
  // #135: a connection is named only while a reader is on it. Vue Flow never
  // measures here, so what is read is the name and the edge it is shown for,
  // never where it is drawn.

  /**
   * One step fed through two inputs of different names, so that the name
   * shown says *which* connection it was shown for.
   */
  const twoInputs = {
    0: aStep(0, { type: 'data_input', tool_id: null, tool_version: null }),
    1: aStep(1, { type: 'data_input', tool_id: null, tool_version: null }),
    2: aStep(2, {
      input_connections: {
        'reads|forward': { id: 0, output_name: 'output' },
        'reference_source|ref_file': { id: 1, output_name: 'output' },
      },
    }),
  }
  const READS = '0:output->2:reads|forward'
  const REFERENCE = '1:output->2:reference_source|ref_file'

  type Mounted = Awaited<ReturnType<typeof mountIn>>

  /** Every input name on the canvas, with the connection it is shown for. */
  function namesShown(wrapper: Mounted) {
    return wrapper.findAll('[data-testid="connection-name"]')
      .map(name => ({ connection: name.attributes('data-connection'), name: name.text() }))
  }

  const edgeOf = (wrapper: Mounted, id: string) => wrapper.find(`.vue-flow__edge[data-id="${id}"]`)

  /** A key pressed on an element, as an event the test can ask was spent. */
  async function press(element: Element, key: string) {
    const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })
    element.dispatchEvent(event)
    await nextTick()
    return event
  }

  it('names no connection at rest', async () => {
    const steps = describedSteps(FIXTURES.ccqtlToday)
    const wrapper = await mountIn(Graph, { steps })
    mounted = wrapper

    // Every connection is drawn, so what follows is not an empty canvas.
    expect(wrapper.findAll('.vue-flow__edge')).toHaveLength(20)
    expect(namesShown(wrapper)).toEqual([])
    // No text in the label layer, nor on the lines themselves, which is
    // where Vue Flow's own edge drew every name as SVG text.
    expect(wrapper.find('.vue-flow__edge-labels').text()).toBe('')
    expect(wrapper.findAll('.vue-flow__edges').map(layer => layer.text()).join('')).toBe('')
  })

  it('names the connection a reader hovers, and only that one, until the pointer leaves', async () => {
    const wrapper = await mountIn(Graph, { steps: twoInputs })
    mounted = wrapper

    await edgeOf(wrapper, READS).trigger('mouseenter')
    expect(namesShown(wrapper)).toEqual([{ connection: READS, name: 'reads|forward' }])
    // In Vue Flow's HTML label layer, not as text inside the SVG.
    expect(wrapper.find('.vue-flow__edge-labels [data-testid="connection-name"]').exists()).toBe(true)

    await edgeOf(wrapper, READS).trigger('mouseleave')
    expect(namesShown(wrapper)).toEqual([])

    await edgeOf(wrapper, REFERENCE).trigger('mouseenter')
    expect(namesShown(wrapper)).toEqual([{ connection: REFERENCE, name: 'reference_source|ref_file' }])
  })

  it('keeps a connection pressed on named after the pointer leaves, until something else is selected', async () => {
    const wrapper = await mountIn(Graph, { steps: twoInputs })
    mounted = wrapper

    await edgeOf(wrapper, READS).trigger('mouseenter')
    await edgeOf(wrapper, READS).trigger('click')
    await edgeOf(wrapper, READS).trigger('mouseleave')
    expect(edgeOf(wrapper, READS).classes()).toContain('selected')
    expect(namesShown(wrapper)).toEqual([{ connection: READS, name: 'reads|forward' }])

    // Pressing the other connection selects that one instead.
    await edgeOf(wrapper, REFERENCE).trigger('click')
    expect(namesShown(wrapper)).toEqual([{ connection: REFERENCE, name: 'reference_source|ref_file' }])

    // And pressing a step, or the canvas, deselects it.
    await wrapper.find('.vue-flow__node[data-id="2"]').trigger('click')
    expect(namesShown(wrapper)).toEqual([])
    await edgeOf(wrapper, READS).trigger('click')
    expect(namesShown(wrapper)).toHaveLength(1)
    await wrapper.find('.vue-flow__pane').trigger('click')
    expect(namesShown(wrapper)).toEqual([])
  })

  it('draws each connection between the two anchors it names', async () => {
    // The line is unchanged only if it still leaves and arrives where it did:
    // the anchors are what Vue Flow positions both ends from. Read off the
    // edge's own props, since where they are drawn is never measured here.
    const wrapper = await mountIn(Graph, { steps: describedSteps(FIXTURES.fanIn) })
    mounted = wrapper

    const intoOneInput = wrapper.findAllComponents(GraphConnection)
      .filter(edge => edge.props('target') === '19' && edge.props('targetHandleId') === 'batchmode|input_fastas')
      .map(edge => edge.props('sourceHandleId'))
    expect(intoOneInput.sort()).toEqual(['proviruses', 'viruses'])
  })

  it('names a connection reached by keyboard, keeps it named once Enter selects it, and lets Escape go', async () => {
    // Attached to the document, because only a connected element takes
    // focus. happy-dom then focuses whatever it is asked to, so whether Tab
    // reaches the edge at all is read off its `tabIndex`: Vue Flow sets a
    // camel-cased `tabIndex` attribute, which SVG does not recognise, and
    // Chromium reads -1 for it.
    const wrapper = await mountSuspended(defineComponent({
      setup: () => () => h(UApp, () => h(Graph, { steps: twoInputs })),
    }), { attachTo: document.body })
    mounted = wrapper
    const reads = edgeOf(wrapper, READS).element as SVGGElement
    expect(reads.tabIndex).toBe(0)

    reads.focus()
    await nextTick()
    expect(document.activeElement).toBe(reads)
    expect(namesShown(wrapper)).toEqual([{ connection: READS, name: 'reads|forward' }])

    // Enter selects it, so it stays named once the reader tabs on.
    expect((await press(reads, 'Enter')).defaultPrevented).toBe(true)
    expect(edgeOf(wrapper, READS).classes()).toContain('selected')
    reads.blur()
    await nextTick()
    expect(namesShown(wrapper)).toEqual([{ connection: READS, name: 'reads|forward' }])

    // Escape deselects it and leaves it.
    reads.focus()
    await press(reads, 'Escape')
    expect(edgeOf(wrapper, READS).classes()).not.toContain('selected')
    expect(document.activeElement).not.toBe(reads)
    expect(namesShown(wrapper)).toEqual([])

    // Space selects it as Enter does, and is spent on that rather than on
    // scrolling the panel the canvas sits in.
    reads.focus()
    expect((await press(reads, ' ')).defaultPrevented).toBe(true)
    expect(edgeOf(wrapper, READS).classes()).toContain('selected')
  })

  it('keeps a selected connection named when the marks change', async () => {
    // The analysis panel hands the canvas new marks on every realtime event,
    // and a new object for every edge with them. A name that went with the
    // old object would vanish from under the reader every few seconds.
    const { wrapper, setMarks } = await mountReactive(twoInputs, stepMarks(twoInputs, [{ step_id: 2, state: 'queued' }]))
    mounted = wrapper

    await edgeOf(wrapper, READS).trigger('click')
    expect(namesShown(wrapper)).toHaveLength(1)

    setMarks(stepMarks(twoInputs, [{ step_id: 2, state: 'running' }]))
    await nextTick()

    expect(wrapper.find('[data-testid="workflow-node-2"]').attributes('data-state')).toBe('running')
    expect(namesShown(wrapper)).toEqual([{ connection: READS, name: 'reads|forward' }])
  })

  it('names nothing on a subworkflow\'s graph for a connection selected outside it', async () => {
    // Vue Flow keeps a connection's selection across a redraw for as long as
    // its id is drawn, and the ids are built from order indexes, which every
    // level starts again from. So the nested graph has a connection of the
    // same id as the one selected outside, and would come up named at rest.
    const steps = {
      ...twoInputs,
      3: aStep(3, { type: 'subworkflow', tool_id: null, tool_version: null, subworkflow: { name: 'Align', steps: twoInputs } }),
    }
    const wrapper = await mountIn(Graph, { steps })
    mounted = wrapper

    await edgeOf(wrapper, READS).trigger('click')
    expect(namesShown(wrapper)).toHaveLength(1)

    await wrapper.find('[data-testid="open-subworkflow-3"]').trigger('click')
    await nextTick()

    expect(wrapper.find('[data-testid="graph-trail-3"]').exists()).toBe(true)
    expect(edgeOf(wrapper, READS).exists()).toBe(true)
    expect(namesShown(wrapper)).toEqual([])
  })

  it('names nothing on another revision for a connection selected on the last one', async () => {
    // The same trap from the other end: another workflow of the same shape
    // has the same connection ids.
    const { wrapper, setSteps } = await mountReactive(twoInputs)
    mounted = wrapper

    await edgeOf(wrapper, READS).trigger('click')
    expect(namesShown(wrapper)).toHaveLength(1)

    setSteps(Object.fromEntries(Object.entries(twoInputs).map(([stepId, step]) => [stepId, { ...step, uuid: `other-${step.uuid}` }])))
    await nextTick()

    expect(edgeOf(wrapper, READS).exists()).toBe(true)
    expect(namesShown(wrapper)).toEqual([])
  })
})

describe('galaxyWorkflowGraph, what a reader can and cannot do to a step (#332)', () => {
  /** An input feeding a tool: the tool may take an anchor on its input side, and the input may not. */
  const chain = {
    0: aStep(0, { type: 'data_input', tool_id: null, tool_version: null }),
    1: aStep(1, { input_connections: { input: { id: 0, output_name: 'output' } } }),
  }

  it('gives an input step no anchor on its input side, and a tool step one', async () => {
    // Nothing can feed an input step, so an anchor there is one an edge could
    // be routed into and never is.
    const wrapper = await mountIn(Graph, { steps: chain })
    mounted = wrapper

    expect(wrapper.findAll('.vue-flow__node[data-id="0"] .vue-flow__handle.target')).toHaveLength(0)
    expect(wrapper.findAll('.vue-flow__node[data-id="0"] .vue-flow__handle.source')).toHaveLength(1)
    expect(wrapper.findAll('.vue-flow__node[data-id="1"] .vue-flow__handle.target')).toHaveLength(1)
  })

  it('rings the selected step, and only that one', async () => {
    const { wrapper } = await mountListening(chain)
    mounted = wrapper
    expect(ringed(wrapper, '1')).toBe(false)

    await wrapper.find('.vue-flow__node[data-id="1"]').trigger('click')
    await nextTick()

    expect(wrapper.find('[data-testid="workflow-node-1"]').classes()).toEqual(expect.arrayContaining(['ring-2', 'ring-primary']))
    expect(ringed(wrapper, '0')).toBe(false)
  })

  it('colours a step down its side by what it is doing, and an unmarked one not at all', async () => {
    const wrapper = await mountIn(Graph, { steps: chain, marks: stepMarks(chain, [{ step_id: 1, state: 'running' }]) })
    mounted = wrapper

    const accent = (id: string) => wrapper.find<HTMLElement>(`[data-testid="workflow-node-${id}"]`).element.style.borderInlineStartColor
    expect(accent('1')).toBe(stepStateAccent('running'))
    expect(accent('1')).not.toBe('transparent')
    expect(accent('0')).toBe('transparent')
  })

  it('lets a press on the background clear the selection', async () => {
    const { wrapper, selections } = await mountListening(chain)
    mounted = wrapper

    await wrapper.find('.vue-flow__node[data-id="1"]').trigger('click')
    await nextTick()
    expect(selections.at(-1)).toMatchObject({ stepId: '1' })

    await wrapper.find('.vue-flow__pane').trigger('click')
    await nextTick()

    expect(selections.at(-1)).toBeUndefined()
    expect(ringed(wrapper, '1')).toBe(false)
  })

  it('deletes nothing when a reader presses Backspace or Delete on a selected step or connection', async () => {
    // The canvas draws a stored definition; Vue Flow's default would remove
    // the selected step from the drawing, and nothing would bring it back.
    const { wrapper } = await mountListening(chain)
    mounted = wrapper

    // Both at once through the store, as a reader holding the multi-select
    // key would, since a plain press selects only one.
    const flow = flowOf(wrapper)
    flow.multiSelectionActive.value = true
    flow.addSelectedNodes([flow.findNode('1')!])
    flow.addSelectedEdges([flow.edges.value[0]!])
    await nextTick()
    // A positive control: Vue Flow holds both as selected, which is what its
    // delete key acts on.
    expect(wrapper.find('.vue-flow__node[data-id="1"]').classes()).toContain('selected')
    expect(wrapper.find('.vue-flow__edge').classes()).toContain('selected')

    for (const key of ['Backspace', 'Delete']) {
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key, code: key, bubbles: true }))
      await nextTick()
      document.body.dispatchEvent(new KeyboardEvent('keyup', { key, code: key, bubbles: true }))
      await nextTick()
    }

    expect(wrapper.findAll('.vue-flow__node')).toHaveLength(2)
    expect(wrapper.findAll('.vue-flow__edge')).toHaveLength(1)
  })

  it('opens nothing, and keeps the selection, for a step that embeds no workflow', async () => {
    // `undefined` is not `null`: an id this level does not hold has no
    // subworkflow either, and must not be drilled into.
    const { wrapper, selections } = await mountListening(chain)
    mounted = wrapper
    await wrapper.find('.vue-flow__node[data-id="1"]').trigger('click')
    await nextTick()

    const graph = wrapper.findComponent(Graph).vm as unknown as { openSubworkflow: (stepId: string) => void }
    graph.openSubworkflow('99')
    graph.openSubworkflow('1')
    await nextTick()

    expect(selections.at(-1)).toMatchObject({ stepId: '1' })
    expect(ringed(wrapper, '1')).toBe(true)
    expect(wrapper.findAll('.vue-flow__node')).toHaveLength(2)
  })
})

describe('galaxyWorkflowGraph, the selection inside a subworkflow (#332)', () => {
  const steps = describedSteps(FIXTURES.subworkflowNested)

  it('emits the drawn level\'s steps with a nested step, not the workflow\'s', async () => {
    const { wrapper, selections } = await mountListening(steps)
    mounted = wrapper

    await wrapper.find('[data-testid="open-subworkflow-8"]').trigger('click')
    await nextTick()
    await wrapper.find('.vue-flow__node[data-id="1"]').trigger('click')
    await nextTick()

    expect(Object.keys(selections.at(-1)!.level)).toEqual(Object.keys(steps['8']!.subworkflow!.steps))
  })

  it('opens a subworkflow from its node\'s button without selecting the node', async () => {
    // The button sits on the node, so a press that reached the node too would
    // select step 8 of the level just opened, which is another step. Only
    // because that level has a step 8 is such a press heard at all.
    expect(steps['8']!.subworkflow!.steps['8']).toBeDefined()
    const { wrapper, selections } = await mountListening(steps)
    mounted = wrapper

    await wrapper.find('[data-testid="open-subworkflow-8"]').trigger('click')
    await nextTick()

    expect(wrapper.find('[data-testid="graph-trail-8"]').exists()).toBe(true)
    expect(selections.filter(selection => selection !== undefined)).toEqual([])
  })

  it('clears the selection on the way back up the trail', async () => {
    const { wrapper, selections } = await mountListening(steps)
    mounted = wrapper

    await wrapper.find('[data-testid="open-subworkflow-8"]').trigger('click')
    await nextTick()
    await wrapper.find('.vue-flow__node[data-id="1"]').trigger('click')
    await nextTick()
    expect(selections.at(-1)).toMatchObject({ stepId: '1', path: ['8'] })

    await wrapper.find('[data-testid="graph-trail-root"]').trigger('click')
    await nextTick()

    expect(selections.at(-1)).toBeUndefined()
    // Step 1 of the workflow itself is another step, and is not drawn as selected.
    expect(ringed(wrapper, '1')).toBe(false)
  })
})

describe('galaxyWorkflowGraphView, its header (#332) and its details (#333)', () => {
  it('counts one step in the singular', async () => {
    const wrapper = await mountIn(GraphView, { steps: { 0: aStep(0) } })
    mounted = wrapper

    expect(wrapper.find('[data-testid="workflow-graph-view"] p').text()).toBe('1 step')
  })

  it('counts several steps in the plural', async () => {
    const steps = describedSteps(FIXTURES.subworkflowNested)
    const wrapper = await mountIn(GraphView, { steps })
    mounted = wrapper

    expect(wrapper.find('[data-testid="workflow-graph-view"] p').text()).toBe(`${Object.keys(steps).length} steps`)
  })

  it('clears the selection when the details are closed', async () => {
    // #333 replaced the slideover's close with the details region's own:
    // closing them must clear the graph's selected node too, so the node
    // stops being drawn as selected as its details go away.
    const steps = describedSteps(FIXTURES.subworkflowNested)
    const wrapper = await mountIn(GraphView, { steps })
    mounted = wrapper

    await wrapper.find('.vue-flow__node[data-id="9"]').trigger('click')
    await nextTick()
    expect(wrapper.find('[data-testid="workflow-node-9"]').classes()).toContain('ring-primary')

    const close = wrapper.find('[data-testid="graph-detail-close"]')
    expect(close.attributes('aria-label')).toBe('Close the step details')
    await close.trigger('click')
    await nextTick()

    expect(wrapper.find('[data-testid="workflow-node-9"]').classes()).not.toContain('ring-primary')
    expect(wrapper.find('[data-testid="graph-detail-panel"]').exists()).toBe(false)
  })
})

describe('galaxyWorkflowGraphStepDetails (#332)', () => {
  /** A labelled input feeding a tool of a version its id does not spell. */
  const level = {
    0: aStep(0, { type: 'data_input', label: 'Raw reads', tool_id: null, tool_version: null }),
    1: aStep(1, { tool_version: '9.8.7', input_connections: { input: { id: 0, output_name: 'output' } } }),
  }

  /** The panel for one step of a level of the workflow itself. */
  function detailsOf(stepId: string, stepsOfLevel: Record<string, DescribedStep>) {
    return mountIn(GraphStepDetails, { selection: { stepId, step: stepsOfLevel[stepId]!, path: [], level: stepsOfLevel } })
  }

  it('names each step feeding the selected one by its label as well as its number', async () => {
    const wrapper = await detailsOf('1', level)
    mounted = wrapper

    // The number is today's order index; #336 makes it Galaxy's, counting from 1.
    expect(wrapper.text()).toContain('#0 Raw reads · output')
    expect(wrapper.text()).not.toContain('no such step')
  })

  it('shows the tool\'s version beside its name', async () => {
    const wrapper = await detailsOf('1', level)
    mounted = wrapper

    // Beside the name with a `·` today; #337 moves the version to a line of its own.
    expect(wrapper.text()).toContain('· 9.8.7')
  })

  it('counts the steps a subworkflow runs, and says why it lists no outputs', async () => {
    const steps = describedSteps(FIXTURES.subworkflowNested)
    const step = steps['8']!
    const nestedCount = Object.keys(step.subworkflow!.steps).length
    // What makes the wording reachable: Galaxy lists no outputs on it.
    expect(step.outputs).toEqual([])
    expect(nestedCount).toBeGreaterThan(0)
    const wrapper = await detailsOf('8', steps)
    mounted = wrapper

    expect(wrapper.text()).toContain(`Runs a workflow of ${nestedCount} steps.`)
    expect(wrapper.text()).toContain('The definition lists no outputs on a subworkflow step')
    expect(wrapper.text()).not.toContain('Nothing this definition names.')
  })
})

describe('galaxyWorkflowGraph, routing a connection whose target is dragged (#332)', () => {
  // As in the routing block above: where the line runs is never read, only
  // whether it is drawn through its route, one cubic per piece, or as one
  // bezier between its anchors.
  it('draws a connection as one bezier once a reader drags the step it leads into', async () => {
    const steps = describedSteps(FIXTURES.ccqtlToday)
    const routed = workflowGraph(steps).edges.filter(edge => edge.data.route !== null)
    const wrapper = await mountIn(Graph, { steps })
    mounted = wrapper

    const cubics = (id: string) => wrapper.find(`.vue-flow__edge[data-id="${id}"] path.vue-flow__edge-path`).attributes('d')!.split(' C').length - 1
    const moving = routed[0]!
    expect(cubics(moving.id)).toBe(moving.data.route!.through.length + 1)

    flowOf(wrapper).updateNode(moving.target, { position: { x: 999, y: 777 } })
    await nextTick()

    expect(cubics(moving.id)).toBe(1)
  })
})

/**
 * `ResizeObserver` the tests deliver by hand. happy-dom has one of its own
 * that never fires, and the browser's fires when a box really changes, so a
 * test that needs the graph view to see its frame resize has to deliver the
 * entry itself. Put on `window`, which is where `@vueuse/core` reads it —
 * `vi.stubGlobal` would only reach the Node global.
 *
 * Records what it was given to watch, because Vue Flow puts its own internal
 * observer on the pane: the frame's is told from it by what it watches.
 */
class HandDeliveredResizeObserver {
  static observers: HandDeliveredResizeObserver[] = []

  readonly watched = new Set<Element>()

  constructor(readonly callback: ResizeObserverCallback) {
    HandDeliveredResizeObserver.observers.push(this)
  }

  observe(element: Element) {
    this.watched.add(element)
  }

  unobserve(element: Element) {
    this.watched.delete(element)
  }

  disconnect() {}
}

/** Deliver a resize of the graph's frame to the observer the view put on it. */
function deliverFrameResize(frame: Element) {
  const observer = HandDeliveredResizeObserver.observers.find(one => one.watched.has(frame))
  if (observer == null) {
    throw new Error('the graph view registered no observer on its frame')
  }
  observer.callback([], observer as unknown as ResizeObserver)
}

/**
 * What the frame's resizes are answered with (#333).
 *
 * The frame answers a selection with its box — narrower while the details
 * sit beside it, shorter while under — and that resize must not cost the
 * reader their zoom. Every other resize is the reader's window changing
 * shape, and refits the graph. Sizes are stubbed by hand and the pane is
 * readied by hand, as in the opening-fit suite: happy-dom measures nothing.
 */
describe('galaxyWorkflowGraphView, what a resize of its frame does (#333)', () => {
  const realResizeObserver = window.ResizeObserver

  beforeEach(() => {
    HandDeliveredResizeObserver.observers = []
    window.ResizeObserver = HandDeliveredResizeObserver
  })

  afterEach(() => {
    window.ResizeObserver = realResizeObserver
  })

  /**
   * The view with its pane readied and its fit and pan spied on, with the
   * opening fit already behind it. `setSteps` hands it another revision.
   */
  async function mountWithFrame() {
    const steps = describedSteps(FIXTURES.subworkflowNested)
    const { wrapper, setSteps } = await mountReactive(steps, undefined, GraphView)
    mounted = wrapper
    const flow = flowOf(wrapper)
    const fitView = vi.spyOn(flow, 'fitView').mockResolvedValue(true)
    const setViewport = vi.spyOn(flow, 'setViewport').mockResolvedValue(true)
    wrapper.findComponent(VueFlow).vm.$emit('paneReady', flow)
    await nextTick()
    fitView.mockClear()
    return { wrapper, flow, fitView, setViewport, setSteps }
  }

  /** Select step 9, stubbed far outside the frame by `putStepFarOutside`. */
  async function selectFarStep(wrapper: { find: (selector: string) => { trigger: (event: string) => Promise<void> } }, flow: Pick<VueFlowStore, 'dimensions' | 'findNode'>) {
    await wrapper.find('.vue-flow__node[data-id="9"]').trigger('click')
    await nextTick()
    putStepFarOutside(flow, '9')
    await nextTick()
  }

  it('pans the selected step into view when the details take room, without refitting', async () => {
    const { wrapper, flow, fitView, setViewport } = await mountWithFrame()
    await selectFarStep(wrapper, flow)
    // The size stub initializes the node, which the opening view answers
    // with its own fit (#329), a tick deferred. Waited for and cleared
    // here, so what the frame's resize is answered with can be read on
    // its own.
    await vi.waitFor(() => {
      expect(fitView).toHaveBeenCalled()
    })
    fitView.mockClear()

    // The details' arrival resizes the frame — that resize is the
    // selection's own: the zoom the reader chose survives it, and only the
    // step is panned into the room that is left, by the same translation
    // the canvas's own pan test works out.
    deliverFrameResize(wrapper.find('[data-testid="graph-frame"]').element)
    await vi.waitFor(() => {
      expect(setViewport).toHaveBeenCalledWith({ x: -3136, y: 0, zoom: 1 }, { duration: 300 })
    })
    expect(fitView, 'a pan is never a fit').not.toHaveBeenCalled()
  })

  it('refits the whole graph when the frame is resized for any other reason', async () => {
    const { wrapper, fitView } = await mountWithFrame()

    deliverFrameResize(wrapper.find('[data-testid="graph-frame"]').element)
    await vi.waitFor(() => {
      expect(fitView).toHaveBeenCalledWith({ padding: 0.15, duration: 300 })
    })
  })

  it('keeps the reader\'s viewport when the details are closed', async () => {
    const { wrapper, flow, fitView, setViewport } = await mountWithFrame()
    await selectFarStep(wrapper, flow)
    deliverFrameResize(wrapper.find('[data-testid="graph-frame"]').element)
    await vi.waitFor(() => {
      expect(setViewport).toHaveBeenCalled()
    })
    fitView.mockClear()
    setViewport.mockClear()

    await wrapper.find('[data-testid="graph-detail-close"]').trigger('click')
    await nextTick()

    // Closing resizes the frame too — the graph gets its room back — but
    // it is the closing's own resize: a fit would move the reader
    // somewhere they did not ask to go, and nothing is selected to pan.
    deliverFrameResize(wrapper.find('[data-testid="graph-frame"]').element)
    // Past the frame handler's 150 ms debounce, by which any answer would
    // have been given.
    await new Promise(resolve => setTimeout(resolve, 250))
    expect(fitView).not.toHaveBeenCalled()
    expect(setViewport).not.toHaveBeenCalled()
  })

  it('refits on a resize that arrives after another step was selected', async () => {
    const { wrapper, flow, fitView, setViewport } = await mountWithFrame()
    await selectFarStep(wrapper, flow)
    deliverFrameResize(wrapper.find('[data-testid="graph-frame"]').element)
    await vi.waitFor(() => {
      expect(setViewport).toHaveBeenCalled()
    })
    fitView.mockClear()
    setViewport.mockClear()

    await wrapper.find('.vue-flow__node[data-id="8"]').trigger('click')
    await nextTick()

    // Selecting another step while the details are already there moves
    // nothing about the frame's box, so a resize after it is a genuine
    // one: the reader's window changed, and the whole graph is refitted.
    deliverFrameResize(wrapper.find('[data-testid="graph-frame"]').element)
    await vi.waitFor(() => {
      expect(fitView).toHaveBeenCalledWith({ padding: 0.15, duration: 300 })
    })
    expect(setViewport).not.toHaveBeenCalled()
  })

  it('moves nothing on selecting another step with the details already open', async () => {
    const { wrapper, flow, fitView, setViewport } = await mountWithFrame()
    await selectFarStep(wrapper, flow)
    deliverFrameResize(wrapper.find('[data-testid="graph-frame"]').element)
    await vi.waitFor(() => {
      expect(setViewport).toHaveBeenCalled()
    })
    fitView.mockClear()
    setViewport.mockClear()

    // Step 8 armed far outside the frame as well, and given a tick to
    // have that derived before it is pressed: the view pans only when the
    // frame moves, so a selection the frame answered nothing to must
    // leave even an outside step where it is.
    putStepFarOutside(flow, '8')
    await nextTick()
    await wrapper.find('.vue-flow__node[data-id="8"]').trigger('click')
    await nextTick()

    // A step is selected by pressing it, so it was in frame when it was
    // pressed; the frame has not moved since, because the details are
    // already open — so there is nothing for a pan to add, and nothing
    // delivered that an answer could wait behind. Past the debounce and
    // the claim's lapse alike (150 ms and 400 ms), neither has happened.
    await new Promise(resolve => setTimeout(resolve, 600))
    expect(fitView).not.toHaveBeenCalled()
    expect(setViewport).not.toHaveBeenCalled()
  })

  it('refits on a resize that arrives long after a selection that moved nothing', async () => {
    const { wrapper, fitView } = await mountWithFrame()
    await wrapper.find('.vue-flow__node[data-id="9"]').trigger('click')
    await nextTick()

    // A tall, narrow viewport is the one place a selection moves the frame
    // not at all: below the 1024 px container the columns are one, and
    // both height clamps reach the same ceiling. No resize is delivered
    // here, standing for one; the claim such a selection puts on the next
    // resize lapses, so the reader's next window change is answered with
    // a fit again.
    //
    // Past the claim's 400 ms, with room for the handler's 150 ms debounce
    // behind it — raise the claim in the component and this test fails,
    // which is what ties the two numbers together.
    await new Promise(resolve => setTimeout(resolve, 450))
    deliverFrameResize(wrapper.find('[data-testid="graph-frame"]').element)
    await vi.waitFor(() => {
      expect(fitView).toHaveBeenCalledWith({ padding: 0.15, duration: 300 })
    })
  })

  /**
   * The pane's size with the whole width to itself and with the details
   * beside it, as measured at 1920 × 1080 for R1 of !330: 1104 and 690 px
   * wide. From a 1024 px container the height is the same either way.
   */
  const WHOLE_WIDTH = { width: 1104, height: 700 }
  const DETAILS_BESIDE = { width: 690, height: 700 }

  /**
   * Give the pane the size the browser gives it on mount. Under happy-dom it
   * has none until a test hands it one, and Vue Flow answers the first with a
   * `pane-ready` of its own, a timer later, which the canvas answers with a
   * fit: waited out here, so it is not read as the answer to anything else.
   */
  async function sizePane(flow: Pick<VueFlowStore, 'dimensions'>, size: { width: number, height: number }) {
    flow.dimensions.value = size
    // Vue Flow's watch sets its timer on the tick, this one fires after it,
    // and the fit is asked for on the tick after that.
    await nextTick()
    await new Promise(resolve => setTimeout(resolve))
    await nextTick()
  }

  /**
   * A resize of the frame delivered as the browser delivers one: the pane
   * learns its new size from Vue Flow's own observer, the frame's observer
   * hears of the same change, and the view's answer is waited out — past the
   * frame handler's 150 ms debounce.
   */
  async function resizeFrame(wrapper: { find: (selector: string) => { element: Element } }, flow: Pick<VueFlowStore, 'dimensions'>, size: { width: number, height: number }) {
    flow.dimensions.value = size
    deliverFrameResize(wrapper.find('[data-testid="graph-frame"]').element)
    await new Promise(resolve => setTimeout(resolve, 250))
  }

  /** The width of the pane each fit is asked at from now on, in order. */
  function recordFitWidths(flow: VueFlowStore) {
    const widths: number[] = []
    vi.spyOn(flow, 'fitView').mockImplementation(async () => {
      widths.push(flow.dimensions.value.width)
      return true
    })
    return widths
  }

  /**
   * R1 of !330. Leaving a level clears the selection, so the details go and
   * the frame gets its room back — but the new level is fitted a tick after
   * it is drawn, before the browser has delivered that room, so the fit is
   * taken at the details' size. The frame's growth then arrives inside the
   * claim the selection's going put on it, which answers it with nothing,
   * as it must after a close. The level was left in the left part of the
   * frame, at a zoom chosen for the smaller box.
   *
   * One test per way out of a level: they share one rule today, and a way
   * routed round it would pass the other two.
   */
  it.each([
    { way: 'Open in the step details', drilledInto: undefined, selected: '8', leave: '[data-testid="graph-open-subworkflow"]' },
    { way: 'the open button on a node', drilledInto: undefined, selected: '9', leave: '[data-testid="open-subworkflow-8"]' },
    { way: 'a crumb of the trail', drilledInto: '[data-testid="open-subworkflow-8"]', selected: '1', leave: '[data-testid="graph-trail-root"]' },
  ])('fits the level a reader goes to by $way with a step selected at the frame\'s settled size', async ({ drilledInto, selected, leave }) => {
    const { wrapper, flow } = await mountWithFrame()
    await sizePane(flow, WHOLE_WIDTH)
    if (drilledInto !== undefined) {
      await wrapper.find(drilledInto).trigger('click')
      await nextTick()
    }
    await wrapper.find(`.vue-flow__node[data-id="${selected}"]`).trigger('click')
    await nextTick()
    await resizeFrame(wrapper, flow, DETAILS_BESIDE)
    const fits = recordFitWidths(flow)

    await wrapper.find(leave).trigger('click')
    await nextTick()
    await nextTick()
    await resizeFrame(wrapper, flow, WHOLE_WIDTH)

    expect(fits.at(-1), `fits asked at ${fits.join(', ') || 'no'} px wide`).toBe(WHOLE_WIDTH.width)
  })

  it('fits a revision that arrives with a step selected at the frame\'s settled size', async () => {
    // The same staleness as leaving a level: another revision forgets the
    // reader's place, the selection included, so the details go and the
    // frame grows after the new graph has been fitted.
    const { wrapper, flow, setSteps } = await mountWithFrame()
    await sizePane(flow, WHOLE_WIDTH)
    await wrapper.find('.vue-flow__node[data-id="9"]').trigger('click')
    await nextTick()
    await resizeFrame(wrapper, flow, DETAILS_BESIDE)
    const fits = recordFitWidths(flow)

    // Another revision of the same shape: different uuids.
    setSteps(Object.fromEntries(
      Object.entries(describedSteps(FIXTURES.subworkflowNested)).map(([stepId, step]) => [stepId, { ...step, uuid: `other-${stepId}` }]),
    ))
    await nextTick()
    await nextTick()
    expect(wrapper.find('[data-testid="graph-detail-panel"]').exists(), 'the selection went with the revision').toBe(false)
    await resizeFrame(wrapper, flow, WHOLE_WIDTH)

    expect(fits.at(-1), `fits asked at ${fits.join(', ') || 'no'} px wide`).toBe(WHOLE_WIDTH.width)
  })

  it('owes a level no fit once a step of it is selected, so a resize the details claim is still panned', async () => {
    // A tall, narrow viewport, where a selection moves the frame not at all:
    // no resize is delivered for the first selection, for leaving the level
    // or for selecting on the next one. The level was fitted at the size the
    // frame really has. What must not happen is a fit staying owed and being
    // spent on the next resize the pane learns of — here the reader's window,
    // inside the claim the new selection put on the frame, which is the
    // pan's to answer: the reader has just chosen a step.
    const { wrapper, flow, fitView } = await mountWithFrame()
    await sizePane(flow, { width: 900, height: 900 })
    await wrapper.find('.vue-flow__node[data-id="8"]').trigger('click')
    await nextTick()
    await wrapper.find('[data-testid="graph-open-subworkflow"]').trigger('click')
    await nextTick()
    await nextTick()
    fitView.mockClear()

    await wrapper.find('.vue-flow__node[data-id="1"]').trigger('click')
    await nextTick()
    await resizeFrame(wrapper, flow, { width: 900, height: 700 })

    expect(fitView).not.toHaveBeenCalled()
  })

  it('spends the fit a level is owed on a change of size, not on the same size again', async () => {
    // R1 of !330, the owed fit's watch: Vue Flow rewrites the pane's size
    // on every window resize whether the pane changed or not, and a fit
    // spent on an unchanged size is spent at the size the level was already
    // fitted at — the growth the fit is owed for has not delivered yet.
    const { wrapper, flow } = await mountWithFrame()
    await sizePane(flow, WHOLE_WIDTH)
    await wrapper.find('.vue-flow__node[data-id="8"]').trigger('click')
    await nextTick()
    await resizeFrame(wrapper, flow, DETAILS_BESIDE)

    await wrapper.find('[data-testid="graph-open-subworkflow"]').trigger('click')
    await nextTick()
    await nextTick()
    const fits = recordFitWidths(flow)

    flow.dimensions.value = { ...DETAILS_BESIDE }
    await nextTick()
    expect(fits, 'an unchanged size answers nothing').toEqual([])
    await resizeFrame(wrapper, flow, WHOLE_WIDTH)
    expect(fits).toEqual([WHOLE_WIDTH.width])
  })

  it('answers a resize of the details that arrives late in the claim\'s window with the pan, not the fit', async () => {
    // R2 of !330: the claim was read in the answer the 150 ms debounce ran,
    // so a resize delivered 250 ms or more after the press was answered
    // with a fit — the zoom moved when a step was selected, which #333
    // forbids. The delay here is the re-render a slow device, a heavy
    // parameters form or a long job list costs: the resize is delivered
    // inside the claim's 400 ms, but past the 250 ms the old read earned it.
    //
    // Delivered on fake timers, 390 ms after the press — 10 inside the
    // 400 ms the claim lives. The steps before the delivery, the click's
    // ticks and the fit wait, spend the wall clock and never the timers,
    // so a loaded CI worker can no longer spend the claim's window the way
    // it spent the fixed 300 ms sleep this test once had (the post-merge
    // pipeline of !330, job 942002: the resize arrived past 400 ms, the
    // claim was dead, the view answered with the fit). The waits in between
    // still run, because `vi.waitFor` advances fake timers by its 50 ms
    // interval on every poll. 390 ms is past the 250 ms the old
    // read-in-the-answer earned the fit — had the claim been read there, it
    // would have been read 150 ms later still, 540 ms after the press,
    // where it has long lapsed — and a claim narrowed to 360 ms fails this
    // pin again: the window stays guarded at both ends.
    const { wrapper, flow, fitView, setViewport } = await mountWithFrame()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    try {
      const pressedAt = Date.now()
      await selectFarStep(wrapper, flow)
      await vi.waitFor(() => {
        expect(fitView).toHaveBeenCalled()
      })
      fitView.mockClear()

      vi.advanceTimersByTime(Math.max(0, 390 - (Date.now() - pressedAt)))
      deliverFrameResize(wrapper.find('[data-testid="graph-frame"]').element)
      await vi.waitFor(() => {
        expect(setViewport).toHaveBeenCalledWith({ x: -3136, y: 0, zoom: 1 }, { duration: 300 })
      })
      expect(fitView, 'a pan is never a fit').not.toHaveBeenCalled()
    }
    finally {
      vi.useRealTimers()
    }
  })
})

describe('galaxyWorkflowGraph, the wheel over it (#333)', () => {
  it('spends the wheel on scrolling the page, zooming by Ctrl+wheel, pinch and the buttons', async () => {
    // The wheel over the graph used to zoom, so the page could not be
    // scrolled past it — and at the zoom floor it did nothing at all.
    // `zoom-on-scroll` off hands the wheel back to the page and
    // `prevent-scrolling` off stops the canvas from swallowing it. Zoom
    // stays reachable: the buttons, the pinch, and Ctrl+wheel — which Vue
    // Flow's own zoom filter treats as the pinch, so `zoom-on-pinch` is
    // what keeps it open.
    const wrapper = await mountIn(Graph, { steps: describedSteps(FIXTURES.fanIn) })
    mounted = wrapper

    const vueFlow = wrapper.findComponent(VueFlow)
    expect(vueFlow.props('zoomOnScroll')).toBe(false)
    expect(vueFlow.props('preventScrolling')).toBe(false)
    expect(vueFlow.props('zoomOnPinch')).toBe(true)
  })
})
