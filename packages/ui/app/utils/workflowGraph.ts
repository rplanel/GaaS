/**
 * A workflow revision as a graph: the nodes and the edges the canvas draws,
 * laid out by `./graph/workflowGraphLayout` (#89, Q6).
 *
 * Pure, and outside the component on purpose. What has to be right here is
 * that **every** connection becomes an edge — a graph that silently omits one
 * is worse than no graph, which is the whole argument for reading the stored
 * definition rather than the live payload (Q12) — and that is a claim about a
 * function, testable without a canvas, a viewport or a browser.
 *
 * Nothing here knows whether the graph is being followed or invoked (Q2'):
 * what differs between those two is only which per-step marks are supplied,
 * and marks are #90's.
 */

import type { Position } from '@vue-flow/core'
import type { DescribedStep } from 'nuxt-galaxy'
import type { ConnectionRoute } from './graph/workflowGraphLayout'
import { inputStepLabel, isInputStep } from '#imports'
import { handleSides, layOut, stepHeight } from './graph/workflowGraphLayout'

export type { ConnectionPathParams, ConnectionRoute } from './graph/workflowGraphLayout'
export { anchorAlong, animatedEdges, connectionPath, dagreGraph, handleSides } from './graph/workflowGraphLayout'

/** Left to right by default, top to bottom on request (Q6). */
export type GraphDirection = 'LR' | 'TB'

/**
 * The width every step is drawn at.
 *
 * Dagre positions boxes, so it has to be told how big they are before they
 * exist. A node that grew past what dagre was told would overlap its
 * neighbour rather than push it away, so each node carries its own size and
 * Vue Flow draws it at exactly that (see `stepHeight`, in
 * `graph/workflowGraphLayout`). Not exported for the same reason: a step's size
 * is read off its node, never off this.
 */
const NODE_WIDTH = 260

/** What the node template renders, derived once here rather than in the template. */
export interface WorkflowGraphNodeData {
  /** The step's key at this level: its `order_index`, and a job row's `step_id` (#90). */
  readonly stepId: string
  readonly step: DescribedStep
  /** What to draw on the node. */
  readonly label: string
  /** The tool's short name and the version the revision pins, for a tool step. */
  readonly toolName: string | null
  readonly toolVersion: string | null
  readonly annotation: string | null
  /** Whether opening this node draws a workflow of its own (Q19). */
  readonly isSubworkflow: boolean
  /** Whether the step can be fed at all, which decides if it is given any target handle. */
  readonly acceptsInput: boolean
  /**
   * One anchor per output an edge leaves from, and one per input an edge
   * arrives at, in a stable order.
   *
   * **One anchor per node is not enough, and that is the whole of AC2.** Two
   * edges from one step into one input of another — `fan-in` step 19, fed by
   * step 14's `proviruses` and `viruses` — leave and arrive at the same point
   * if the node has a single handle: two edges in the DOM, one line on
   * screen, with the two labels stacked on top of each other. A reader cannot
   * tell that from a single connection, which is the failure reading the
   * stored definition exists to avoid.
   */
  readonly sourceHandles: string[]
  readonly targetHandles: string[]
}

export interface WorkflowGraphNode {
  readonly id: string
  readonly type: 'step'
  readonly position: { readonly x: number, readonly y: number }
  /**
   * Which side an edge leaves and arrives on — Vue Flow's own node
   * properties, and the one place this graph decides the answer.
   *
   * What actually routes an edge is the *handle's* measured position, not
   * these: `EdgeWrapper` reads `handleBounds`, and falls back to
   * bottom-and-top when a node has not been measured. So the canvas places
   * its handles from these fields rather than recomputing the direction, and
   * the two cannot disagree.
   */
  readonly sourcePosition: Position
  readonly targetPosition: Position
  /**
   * The size the step is drawn at, and the size dagre lays it out as — one
   * number for both, because Vue Flow applies a node's own `width` and
   * `height` as its style (#122).
   */
  readonly width: number
  readonly height: number
  readonly data: WorkflowGraphNodeData
}

/** What the canvas's own edge draws a connection with, beyond its two ends (#135). */
export interface WorkflowGraphEdgeData {
  /**
   * The name of the input this connection feeds, shown only while a reader
   * is on the connection.
   *
   * The same string as `targetHandle` today, and kept apart from it: that is
   * the anchor the edge arrives at, this is what a reader is shown, and #137
   * means to show the input's label instead.
   */
  readonly inputName: string
  /**
   * The way dagre laid this connection round the steps between its two
   * ends, or `null` where it has no usable route of its own and is drawn as
   * the bezier between its anchors (#136).
   */
  readonly route: ConnectionRoute | null
}

export interface WorkflowGraphEdge {
  readonly id: string
  /**
   * Drawn by the canvas's own edge, `GraphConnection`, never by Vue Flow's,
   * which draws an edge's `label` all the time (#135). So the edge carries no
   * `label`, and its input name travels in `data` for that edge to show only
   * while a reader is on the connection.
   */
  readonly type: 'connection'
  readonly source: string
  readonly target: string
  /** The output it leaves from and the input it arrives at, by name — the anchors on each node. */
  readonly sourceHandle: string
  readonly targetHandle: string
  readonly data: WorkflowGraphEdgeData
  /**
   * Whether the edge is drawn as flowing, which is Vue Flow's own
   * `animated`. Always `false` here; `animatedEdges` is what sets it.
   */
  readonly animated: boolean
}

export interface WorkflowGraph {
  // Not `readonly` arrays: Vue Flow's `:nodes` and `:edges` are typed
  // mutable, and a readonly array is not assignable to one.
  readonly nodes: WorkflowGraphNode[]
  readonly edges: WorkflowGraphEdge[]
  /**
   * Connections naming a step this level does not hold.
   *
   * Vue Flow drops an edge whose `source` matches no node, and says nothing.
   * A definition Galaxy exported cannot contain one — `input_connections[].id`
   * is an upstream step's `order_index`, which is the key `steps` is under —
   * so reaching this means the definition disagrees with itself, and the one
   * thing that must not happen is drawing the remaining edges as if they were
   * all of them. Named so the canvas can say so.
   */
  readonly dangling: string[]
}

/**
 * What to draw on a step's node.
 *
 * The author's own label first, as Galaxy's editor shows it, then whatever
 * the step is: the tool it runs, the workflow it embeds, or Galaxy's own
 * naming of an input step — which comes from `shared/stepLabel` so that the
 * node and the datamap cannot disagree about what one input is called.
 *
 * `step.label ||` rather than `??` throughout: Galaxy writes the empty string
 * for a step nobody named as readily as it writes nothing.
 */
export function stepNodeLabel(step: DescribedStep): string {
  if (step.label) {
    return step.label
  }
  if (isInputStep(step)) {
    return inputStepLabel(step)
  }
  if (step.type === 'tool' && step.tool_id) {
    return toolDisplayName(step.tool_id)
  }
  if (step.subworkflow?.name) {
    return step.subworkflow.name
  }
  return `Step ${step.id}`
}

/** One edge feeding a step: which input, from which step's which output. */
export interface StepConnection {
  /** The name of the input this connection feeds. */
  readonly inputName: string
  /** The upstream step's key, which is its `order_index`. */
  readonly from: string
  readonly outputName: string
}

/**
 * The identity of the edge one connection draws into one step.
 *
 * The output's name is in it, not only the two steps and the input: one
 * upstream step can feed one input from two of its outputs — `fan-in` step 19
 * does — and without it the two collide and Vue Flow draws one of them. One
 * function because the panel keys its list of the same edges by it, and
 * dagre the graph it lays them out from (#121).
 */
export function edgeId(connection: StepConnection, intoStepId: string): string {
  return `${connection.from}:${connection.outputName}->${intoStepId}:${connection.inputName}`
}

/**
 * Every incoming connection of a step, whichever of the two shapes the export
 * wrote.
 *
 * Exported because the panel lists the same edges the canvas draws, and
 * walked twice the two could disagree about how many there are — which is the
 * one thing a graph must not be wrong about.
 */
export function connectionsOf(step: DescribedStep): StepConnection[] {
  return Object.entries(step.input_connections ?? {}).flatMap(([inputName, value]) =>
    // One input may be fed by several outputs. A singleton list is collapsed
    // to a bare object on the way out of Galaxy — a back-compat hack its own
    // comment says must never be removed — so both shapes arrive and both
    // have to be read (#82).
    (Array.isArray(value) ? value : [value]).map(connection => ({
      inputName,
      from: String(connection.id),
      outputName: connection.output_name,
    })),
  )
}

/**
 * The graph of one level of one revision, laid out.
 *
 * Nodes are keyed by the **record key** rather than by `step.id`, because
 * that is the key a connection names, a job row carries and the graph's
 * consumers look a mark up by. The two are the same integer in anything
 * Galaxy exported; keeping to one of them means a definition where they are
 * not cannot half-draw.
 *
 * **Takes no marks, and that is deliberate.** The layout is a function of
 * the steps and the direction and of nothing else, so a canvas following an
 * invocation hands Vue Flow the *same* nodes however the jobs move. Vue Flow
 * re-parses whenever the array changes and
 * `Object.assign(existingNode, node)` writes the laid-out position back
 * (`vue-flow-core.mjs:3573`) — so a mark carried inside the node data would
 * snap every dragged node home on each refetch, which is Q6's "dragging is
 * allowed" undone on the one screen that refetches. What each step is doing
 * reaches the node template directly, and reaches the edges through
 * `animatedEdges`.
 */
export function workflowGraph(
  steps: Record<string, DescribedStep>,
  direction: GraphDirection = 'LR',
): WorkflowGraph {
  const entries = Object.entries(steps)
  const known = new Set(entries.map(([stepId]) => stepId))
  const anchors = anchorsOf(entries)

  const sides = handleSides(direction)
  const nodes = entries.map(([stepId, step]) => ({
    id: stepId,
    type: 'step' as const,
    sourcePosition: sides.source,
    targetPosition: sides.target,
    width: NODE_WIDTH,
    height: stepHeight(anchors[stepId], sides.along),
    data: {
      stepId,
      step,
      label: stepNodeLabel(step),
      toolName: step.tool_id === null ? null : toolDisplayName(step.tool_id),
      toolVersion: step.tool_version,
      annotation: step.annotation,
      isSubworkflow: step.subworkflow !== null,
      // An input step is where a workflow starts, so it can never be fed and
      // is drawn without a target handle. Decided by type rather than by
      // whether this particular step happens to have a connection: a tool
      // step with nothing feeding it is a step waiting for an edge (#97), not
      // a step that takes none.
      acceptsInput: !isInputStep(step),
      sourceHandles: anchors[stepId]?.source ?? [],
      targetHandles: anchors[stepId]?.target ?? [],
    },
  }))

  const dangling: string[] = []
  const unrouted = entries.flatMap(([stepId, step]) =>
    connectionsOf(step).flatMap((connection) => {
      if (!known.has(connection.from)) {
        dangling.push(`${connection.from} → ${stepId}.${connection.inputName}`)
        return []
      }
      return [{
        id: edgeId(connection, stepId),
        type: 'connection' as const,
        source: connection.from,
        target: stepId,
        // Named anchors, so two edges between one pair of steps through one
        // input leave from the two different outputs they really come from
        // rather than from one point on top of each other.
        sourceHandle: connection.outputName,
        targetHandle: connection.inputName,
        data: { inputName: connection.inputName, route: null },
        animated: false,
      }]
    }),
  )

  const layout = layOut(nodes, unrouted, direction)
  const edges = unrouted.map((edge) => {
    const route = layout.routes.get(edge.id)
    return route === undefined ? edge : { ...edge, data: { ...edge.data, route } }
  })
  return { nodes: layout.nodes, edges, dangling }
}

/**
 * Which outputs and inputs of each step an edge can meet, by step key.
 *
 * The outputs are the step's own declared list **union every output name a
 * downstream connection reads from it**, and the union is not belt and
 * braces. Galaxy writes `outputs: []` on a subworkflow step whatever the
 * workflow inside it produces, naming the real ones in `workflow_outputs`
 * instead, so a subworkflow feeding a downstream step declares no output for
 * the edge to leave from. Read only from the connections and an output
 * nothing consumes would have no anchor, which is harmless now and would
 * matter the moment an output handle is shown.
 *
 * The inputs are the names something actually feeds. An input with no
 * connection gets no anchor: there is no edge to meet it, and #97's mark is
 * how a reader is told about one that should have had one.
 *
 * Sorted, so the anchors keep their places between renders rather than
 * reordering with whatever order the export happened to list them in.
 */
function anchorsOf(entries: [string, DescribedStep][]): Record<string, { source: string[], target: string[] }> {
  const anchors: Record<string, { source: Set<string>, target: Set<string> }> = {}
  const of = (stepId: string) => {
    anchors[stepId] ??= { source: new Set(), target: new Set() }
    return anchors[stepId]
  }

  for (const [stepId, step] of entries) {
    const own = of(stepId)
    for (const output of step.outputs) {
      own.source.add(output.name)
    }
    for (const connection of connectionsOf(step)) {
      own.target.add(connection.inputName)
      of(connection.from).source.add(connection.outputName)
    }
  }

  return Object.fromEntries(
    Object.entries(anchors).map(([stepId, { source, target }]) => [
      stepId,
      { source: [...source].sort(), target: [...target].sort() },
    ]),
  )
}

/**
 * The steps at one level of a drill-down, or `undefined` for a path that
 * names no subworkflow.
 *
 * `path` is the subworkflow step ids walked into, outermost first. An empty
 * path is the workflow itself, which is the only level whose step ids join to
 * anything outside the definition — our job rows key by the *outer* step's
 * order index, so a nested step has no row of its own (#90).
 */
export function stepsAtPath(
  steps: Record<string, DescribedStep>,
  path: readonly string[],
): Record<string, DescribedStep> | undefined {
  let level: Record<string, DescribedStep> | undefined = steps
  for (const stepId of path) {
    // Annotated because `DescribedStep` holds its own steps: left to
    // inference the walk refers to itself and reads as `any`.
    const nested: Record<string, DescribedStep> | undefined = level?.[stepId]?.subworkflow?.steps
    if (nested === undefined) {
      return undefined
    }
    level = nested
  }
  return level
}

/**
 * What identifies a selection: the step's id at the level it was made on, and
 * the subworkflow steps drilled into to reach that level. This is all the
 * selection state there is (#322) — the step itself and the steps of its
 * level are read from the current `steps` by `resolveSelection`, never
 * carried along: a copy made at the press would outlive the revision it
 * described, and the details beside the graph would go on describing it.
 */
export interface SelectionIdentity {
  /** The step's key at the level it was selected on: its `order_index`. */
  readonly stepId: string
  /**
   * The subworkflow steps drilled into, outermost first; empty for a step of
   * the workflow itself.
   *
   * Only an empty path names a step anything outside the definition can be
   * joined to: a job row's `step_id` is the *outer* step's order index, so a
   * nested step has no row of its own and nothing to mark (#90).
   */
  readonly path: readonly string[]
}

/** Whether two drill-down paths name the same level. */
export function samePath(one: readonly string[], other: readonly string[]): boolean {
  return one.length === other.length && one.every((stepId, index) => other[index] === stepId)
}

/**
 * The selection as the current steps hold it: the step and every step of its
 * level as the steps in hand hold them, read again whenever they change, so
 * a revision that arrives while a step is selected is described the moment
 * it lands — and a step the new revision no longer declares selects nothing
 * (#322).
 */
export interface ResolvedSelection extends SelectionIdentity {
  /** The step, as the current steps hold it. */
  readonly step: DescribedStep
  /** Every step of the level the selection was made on, as the current steps hold them. */
  readonly level: Record<string, DescribedStep>
}

/**
 * The selection as the current steps hold it, or nothing once they no longer
 * hold the step it names: a path that no longer resolves, or an id the level
 * it names is without, is no selection at all.
 */
export function resolveSelection(
  steps: Record<string, DescribedStep>,
  selection: SelectionIdentity | undefined,
): ResolvedSelection | undefined {
  if (selection === undefined) {
    return undefined
  }
  const level = stepsAtPath(steps, selection.path)
  const step = level?.[selection.stepId]
  if (level === undefined || step === undefined) {
    return undefined
  }
  return { stepId: selection.stepId, path: selection.path, step, level }
}

/** One crumb of the trail into a subworkflow: the step walked into, and what it is called. */
export interface SubworkflowCrumb {
  readonly stepId: string
  readonly label: string
  /** The path that leads back to this level, for the crumb to navigate to. */
  readonly path: readonly string[]
}

/**
 * The trail of subworkflows a path has been walked into, so a reader can get
 * back out.
 *
 * A path that no longer resolves — the description was refetched and the
 * revision it describes declares different steps — stops the trail where it
 * stops resolving, which is also the deepest level still drawable.
 */
export function subworkflowTrail(
  steps: Record<string, DescribedStep>,
  path: readonly string[],
): SubworkflowCrumb[] {
  const crumbs: SubworkflowCrumb[] = []
  let level: Record<string, DescribedStep> | undefined = steps
  const walked: string[] = []
  for (const stepId of path) {
    const step: DescribedStep | undefined = level?.[stepId]
    if (step?.subworkflow === undefined || step.subworkflow === null) {
      break
    }
    walked.push(stepId)
    crumbs.push({ stepId, label: stepNodeLabel(step), path: [...walked] })
    level = step.subworkflow.steps
  }
  return crumbs
}
