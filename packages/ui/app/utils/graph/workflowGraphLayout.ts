/**
 * The layout of a workflow graph: where dagre puts each step, and the line
 * each connection is drawn along (ADR 0005).
 *
 * Pure, and outside the component on purpose. Given the nodes and the edges
 * `workflowGraph` described, it answers where each node sits, the way each
 * connection that has a route of its own runs, and the SVG path the canvas
 * draws one edge with — claims about the same graph whatever follows or
 * invokes the workflow, testable without a canvas, a viewport or a browser.
 */

import type { Edge, LayoutOptions } from '@dagrejs/dagre'
import type { XYPosition } from '@vue-flow/core'
import type { StepMark } from '../stepMarks'
import type { GraphDirection, WorkflowGraphEdge, WorkflowGraphNode } from '../workflowGraph'
import { layout as dagreLayout, Graph } from '@dagrejs/dagre'
import { getBezierPath, Position } from '@vue-flow/core'

/**
 * Which side of a node an edge leaves and arrives on, for one direction —
 * and so which of the node's dimensions its anchors are spread `along`: the
 * height when they sit on the left and right, the width when they sit on the
 * top and bottom.
 *
 * One function so the node's properties, the handles placed inside it, where
 * along its side each one sits and how tall a step is sized are the same
 * decision rather than ternaries that can drift.
 */
export function handleSides(direction: GraphDirection): { source: Position, target: Position, along: 'height' | 'width' } {
  return direction === 'LR'
    ? { source: Position.Right, target: Position.Left, along: 'height' }
    : { source: Position.Bottom, target: Position.Top, along: 'width' }
}

/**
 * How far along its side the *n*th of *m* anchors sits, from 0 to 1.
 *
 * Spread evenly, at `(n + 1) / (m + 1)` of the way along, which keeps a
 * single anchor centred. Here rather than in the template because
 * `stepHeight` sizes a step for exactly this spread — one gap more than
 * there are anchors — and a spread changed in one place only would crowd
 * the anchors again.
 */
export function anchorAlong(index: number, count: number): number {
  return (index + 1) / (count + 1)
}

/**
 * Where dagre routed one connection that spans more than one rank.
 *
 * Dagre routes every connection, through one point on each rank it crosses
 * and one between each two, and the canvas used to throw all of it away and
 * draw the bezier straight across whatever stood in between. A route is only
 * true of the layout it came from, so it carries where its two steps stood:
 * a reader who drags either of them away has left the route behind.
 */
export interface ConnectionRoute {
  /**
   * Dagre's points between the connection's two ends.
   *
   * Without its first and last, which dagre puts where the line meets the
   * step's border on its way to the centre: the anchors the connection
   * really leaves and arrives at stand in for them.
   */
  readonly through: readonly XYPosition[]
  /** Where the source step and the target step stood, by their top-left corners, when it was routed. */
  readonly sourceAt: XYPosition
  readonly targetAt: XYPosition
}

/**
 * The same edges, with the ones leaving a running step drawn as flowing.
 *
 * Read off the **source** step's mark: an edge *into* a running step is
 * carrying nothing yet, so animating that one would say the opposite of what
 * is happening.
 *
 * Separate from `workflowGraph` because the two are recomputed on different
 * clocks. An edge has no position for Vue Flow to overwrite, so rebuilding
 * the edge array as the jobs move costs nothing — rebuilding the node array
 * would cost a reader their drag (see `workflowGraph`).
 */
export function animatedEdges(
  edges: readonly WorkflowGraphEdge[],
  marks: Record<string, StepMark>,
): WorkflowGraphEdge[] {
  return edges.map(edge => ({ ...edge, animated: marks[edge.source]?.isRunning ?? false }))
}

/** What `connectionPath` draws one connection from: its two anchors as Vue Flow measured them, and its route. */
export interface ConnectionPathParams {
  readonly sourceX: number
  readonly sourceY: number
  readonly sourcePosition: Position
  readonly targetX: number
  readonly targetY: number
  readonly targetPosition: Position
  /** Vue Flow's own, for every bezier drawn: 0.25 where it is not given. */
  readonly curvature?: number
  readonly route: ConnectionRoute | null
  /** Where the source step and the target step stand now, which is where a reader dragged them to. */
  readonly sourceStepAt: XYPosition
  readonly targetStepAt: XYPosition
}

/**
 * The line the canvas draws for one connection, as an SVG path, and the
 * point its name is shown at.
 *
 * One function, and the only one: the canvas's own edge draws every
 * connection with it, and the count of crossings and of connections run
 * through a step measures what it draws, so the count is of the line
 * a reader sees.
 *
 * **A connection with no usable route draws the live bezier between its
 * anchors**, as Vue Flow's default edge always did: a connection between
 * adjacent ranks, where nothing can stand in between; a connection on a
 * level laid out from one edge per pair of steps, whose routes are shared by
 * every connection of a pair; and a connection whose source or target step
 * a reader has dragged off where the route was laid out.
 *
 * **A routed one is a chain of Vue Flow's beziers**, from its source anchor
 * through each point of its route to its target anchor. Each piece leaves
 * and arrives along the way the ranks run, as the bezier between two anchors
 * does, so the chain bends between ranks and runs straight through them.
 */
export function connectionPath(params: ConnectionPathParams): [path: string, labelX: number, labelY: number] {
  const { route, sourceStepAt, targetStepAt, ...ends } = params
  const followed = route !== null && samePosition(route.sourceAt, sourceStepAt) && samePosition(route.targetAt, targetStepAt)
  if (!followed) {
    const [path, labelX, labelY] = getBezierPath(ends)
    return [path, labelX, labelY]
  }

  const points = [{ x: ends.sourceX, y: ends.sourceY }, ...route.through, { x: ends.targetX, y: ends.targetY }]
  const pieces = points.slice(1).map((to, index) => getBezierPath({
    ...ends,
    sourceX: points[index]!.x,
    sourceY: points[index]!.y,
    targetX: to.x,
    targetY: to.y,
  }))
  // One `M` and the cubics after it, so the chain is one line: a path
  // restarted at each point would restart a flowing connection's dashes.
  const path = pieces.map(([piece], index) => (index === 0 ? piece : piece.replace(/^M\S+ /, ''))).join(' ')

  // Halfway along: at the point between the two middle pieces, or inside
  // the middle one, where Vue Flow names a piece.
  const middle = pieces.length / 2
  if (Number.isInteger(middle)) {
    const { x, y } = points[middle]!
    return [path, x, y]
  }
  const [, labelX, labelY] = pieces[Math.floor(middle)]!
  return [path, labelX, labelY]
}

function samePosition(a: XYPosition, b: XYPosition): boolean {
  return a.x === b.x && a.y === b.y
}

/** The least height a step is drawn at, whatever its anchors. */
const NODE_MIN_HEIGHT = 96

/** How far apart two anchors on one side of a step are kept, at the least. */
const ANCHOR_MIN_SPACING = 20

/**
 * How tall a step is drawn: as tall as its anchors need, and never shorter
 * than a step always was.
 *
 * The anchors are spread evenly down a side, so at one fixed height the
 * more a step had the closer they sat — ccqtl-today's step 2 put ten 8.7 px
 * apart, 6 px handles with 2.7 px between them, and ten edges left it as one
 * smear. Galaxy's editor sizes a step by how many inputs and outputs it has
 * for the same reason. The fuller side decides, with one gap more than it
 * has anchors.
 *
 * Only where the anchors run along the height, which is left to right. Top
 * to bottom they run along the width, which stays fixed so that a rank of
 * steps lines up, and a taller step would spread nothing.
 */
export function stepHeight(anchors: { source: string[], target: string[] } | undefined, along: 'height' | 'width'): number {
  if (along === 'width') {
    return NODE_MIN_HEIGHT
  }
  const anchorsOnFullerSide = Math.max(anchors?.source.length ?? 0, anchors?.target.length ?? 0)
  return Math.max(NODE_MIN_HEIGHT, ANCHOR_MIN_SPACING * (anchorsOnFullerSide + 1))
}

/**
 * The graph dagre lays one level out from: every step, at the size the
 * template draws it, and every connection as an edge of its own.
 *
 * A multigraph, with each edge named by `edgeId`. graphlib keys an edge of a
 * plain graph by its two steps alone, so a second connection between the
 * same pair overwrites the first — `ccqtl-today` joins ten pairs of steps
 * with twenty connections and was laid out from ten. The name is the
 * one Vue Flow keys the same edge by, and for the same reason.
 *
 * No edge is given a label size, either way it is keyed. Nothing names a
 * connection at rest, so the layout has no label to keep clear, and one
 * sized here would push the ranks apart for a name drawn only on hover.
 *
 * Keyed by `'pair'`, one edge per pair of steps instead, weighted by the
 * connections it stands for: what `layOut` falls back to on a level dagre
 * cannot lay out the first way. The weights keep every connection in the
 * ranking — dagre's ranker sums parallel edges into exactly this — but not
 * the room each would have been given: in dagre's own order, every
 * recording is laid out exactly as the same per-pair graph without weights
 * is. The weights also count in `anchorOrder`, which orders this graph's
 * ranks as it does the other's, and this is the only graph whose weights
 * are not all 1.
 */
export function dagreGraph(
  nodes: readonly Pick<WorkflowGraphNode, 'id' | 'width' | 'height'>[],
  edges: readonly WorkflowGraphEdge[],
  direction: GraphDirection,
  keying: 'connection' | 'pair' = 'connection',
): Graph {
  const graph = new Graph({ multigraph: keying === 'connection' })
  graph.setGraph({ rankdir: direction, nodesep: 32, ranksep: 90, marginx: 16, marginy: 16 })
  for (const node of nodes) {
    graph.setNode(node.id, { width: node.width, height: node.height })
  }
  for (const edge of edges) {
    if (keying === 'connection') {
      graph.setEdge(edge.source, edge.target, {}, edge.id)
    }
    else {
      const weight = (graph.edge(edge.source, edge.target)?.weight ?? 0) + 1
      graph.setEdge(edge.source, edge.target, { weight })
    }
  }
  return graph
}

/**
 * Where each node sits, computed rather than stored.
 *
 * The export does carry the coordinates Galaxy's editor last used, in
 * `position`, and they are deliberately not read: a graph laid out by
 * whatever the author dragged things to in another application is not
 * readable here.
 *
 * From one edge per connection wherever dagre can place that, and from one
 * per pair of steps on a level where it cannot (see `tryLayOut`): a layout
 * that gives the connections between two steps no room of their own still
 * draws every one of them, and a layout that throws draws nothing.
 *
 * With the route of each connection that has one of its own, by its id.
 * None from the layout per pair, where every connection between two steps
 * shares one route, and through one point would pinch them all.
 */
export function layOut(
  nodes: Omit<WorkflowGraphNode, 'position'>[],
  edges: WorkflowGraphEdge[],
  direction: GraphDirection,
): { nodes: WorkflowGraphNode[], routes: Map<string, ConnectionRoute> } {
  const options = { customOrder: anchorOrder(nodes, edges) }
  const perConnection = tryLayOut(dagreGraph(nodes, edges, direction), options)
  const graph = perConnection ?? dagreLayout(dagreGraph(nodes, edges, direction, 'pair'), options)

  const laidOut = nodes.map((node) => {
    const { x, y } = graph.node(node.id)
    // Dagre positions a node by its centre, Vue Flow by its top-left corner.
    return { ...node, position: { x: x - node.width / 2, y: y - node.height / 2 } }
  })
  if (perConnection === undefined) {
    return { nodes: laidOut, routes: new Map() }
  }

  const at = new Map(laidOut.map(node => [node.id, node.position]))
  const routes = new Map(edges.flatMap((edge) => {
    const through = routeThrough(perConnection.edge(edge.source, edge.target, edge.id)?.points)
    return through === undefined
      ? []
      : [[edge.id, { through, sourceAt: { ...at.get(edge.source)! }, targetAt: { ...at.get(edge.target)! } }] as const]
  }))
  return { nodes: laidOut, routes }
}

/**
 * The points of a route between its two ends, or `undefined` where the
 * connection has no usable route of its own.
 *
 * None between adjacent ranks. To make way for edge labels, dagre puts a
 * rank of its own halfway between every two (it halves `ranksep` and doubles
 * every edge's `minlen`), so between its ends a route has one point on every
 * rank it crosses and one halfway between each two: between adjacent ranks
 * that is the single point halfway, round nothing.
 *
 * None either where any point is not finite. Dagre 3.1.1 was seen to return
 * a `NaN` inside a route while placing every step (see `tryLayOut`), and the
 * layout is kept, so only that connection is drawn as the bezier between
 * its anchors rather than as a path that draws nothing.
 */
function routeThrough(points: readonly XYPosition[] | undefined): XYPosition[] | undefined {
  const through = (points ?? []).slice(1, -1)
  if (through.length < 2 || !through.every(({ x, y }) => Number.isFinite(x) && Number.isFinite(y))) {
    return undefined
  }
  return through.map(({ x, y }) => ({ x, y }))
}

/**
 * The graph laid out, or `undefined` where dagre could not place every step.
 *
 * Not hypothetical, and not ours. While dagre 3.1.0 and 3.1.1 ordered a rank
 * (`sortSubgraph`), they paired the dummy nodes of parallel edges up in a
 * record keyed by one of the two, so a third parallel edge overwrote the
 * second's entry and that dummy dropped out of the sort. It kept the order
 * it had before, which another node of its rank could now hold as well, and
 * the layering dagre positions from keeps one node per order: whichever
 * lost the slot was never placed, and where it was an edge's end dagre
 * threw "Not possible to find intersection inside of the rectangle".
 * `conditional-repeat-runtime` was enough to set it off — step 1 feeds step
 * 2 three times and step 3 twice, and both feed step 4.
 *
 * Fixed from dagre 3.1.2 (dagrejs/dagre#521). Over 40 000 random layouts,
 * 3.1.3's own order threw on none, where 3.1.1's threw on 91%, and every
 * recorded level is laid out exactly as before. Since the order by anchor
 * numbered each rank afresh, which already stopped 3.1.1 throwing, no
 * recorded level has reached the fallback, and the fallback stays all the
 * same: the catalog's caret hands an app on this layer any later 3.x, which
 * no test here has run, and parallel edges are the code dagre has broken
 * once.
 *
 * Where the node left unplaced was not an edge's end, dagre 3.1.1 returned
 * normally with a `NaN` inside that edge's route. Such a layout is kept:
 * every step is placed, and only that connection is drawn without its
 * route (see `routeThrough`). The steps are checked all the same, because a
 * step at `NaN` is one Vue Flow would silently leave out — though dagre
 * has not been seen to put one there without throwing.
 *
 * Any throw falls back, not only this one. The fallback puts the same steps
 * through the same dagre and the same order, with no two edges between the
 * same steps, so it catches a failure that needs parallel edges, and one it
 * shares still throws.
 */
function tryLayOut(graph: Graph, options: LayoutOptions): Graph | undefined {
  try {
    dagreLayout(graph, options)
  }
  catch {
    return undefined
  }
  const placed = graph.nodes().every((id) => {
    const { x, y } = graph.node(id)
    return Number.isFinite(x) && Number.isFinite(y)
  })
  return placed ? graph : undefined
}

/** How many times `anchorOrder` sweeps the ranks, alternately down and up: the design spike's eight. */
const ORDER_SWEEPS = 8

type CustomOrder = NonNullable<LayoutOptions['customOrder']>

/**
 * The order dagre lays each rank out in, counting each connection at its
 * anchor rather than at its step's centre.
 *
 * Dagre orders a rank by where the steps it joins stand, as if every
 * connection left and arrived at a step's middle. A step's anchors are
 * spread down its side in the order of their names, so two connections
 * whose steps are in the right order can still leave in the wrong one and
 * cross just outside the step. Drawn through dagre's routes, those legs
 * fanned across each other: the design spike counted 245 crossings over
 * the recorded levels, against 154 drawn straight, and 66 ordered by
 * anchor.
 *
 * Dagre's own order comes first, and then every rank is numbered 0 to n − 1
 * in that order. Dagre keeps one node per place in a rank and never places
 * the other, so every node must be handed a place of its own. Dagre 3.1.1
 * could leave two nodes on one place itself, and the numbering alone stopped
 * it throwing (see `tryLayOut`). Then the ranks are swept, down and up in
 * turn: each step or dummy is placed at the mean of where the
 * connections meeting it come from, each counted at its anchor, as an
 * offset of up to half a place either side of its step. Whichever ordering
 * crosses fewest connections counted that way is kept, dagre's included.
 *
 * **This reads labels private to dagre's layout graph**: each node's `rank`
 * and `order`, and a dummy's `dummy` and `edgeObj`, which is how a dummy is
 * traced back to its connection — under one edge per connection the edge's
 * name is the connection's id. A dagre bump can break any of it, which is
 * one of the reasons ADR 0005 gives for reopening ELK. On the layout per
 * pair, whose edges name no connection, a pair's connections are counted at
 * the middle of their anchors.
 */
function anchorOrder(nodes: readonly Pick<WorkflowGraphNode, 'id' | 'data'>[], edges: readonly WorkflowGraphEdge[]): CustomOrder {
  const data = new Map(nodes.map(node => [node.id, node.data]))
  /** How far from the middle of its step's side each end of a connection is, from −0.5 to 0.5. */
  const offsets = new Map(edges.map((edge) => {
    const source = data.get(edge.source)!
    const target = data.get(edge.target)!
    return [edge.id, {
      source: anchorAlong(source.sourceHandles.indexOf(edge.sourceHandle), source.sourceHandles.length) - 0.5,
      target: anchorAlong(target.targetHandles.indexOf(edge.targetHandle), target.targetHandles.length) - 0.5,
    }]
  }))
  const pairOf = (source: string, target: string): string => `${source}\0${target}`
  const pairs = new Map<string, { source: number, target: number, count: number }>()
  for (const edge of edges) {
    const pair = pairs.get(pairOf(edge.source, edge.target)) ?? { source: 0, target: 0, count: 0 }
    const offset = offsets.get(edge.id)!
    pairs.set(pairOf(edge.source, edge.target), { source: pair.source + offset.source, target: pair.target + offset.target, count: pair.count + 1 })
  }
  const offsetsOf = ({ v, w, name }: Edge): { source: number, target: number } => {
    const own = name === undefined ? undefined : offsets.get(name)
    if (own !== undefined) {
      return own
    }
    const pair = pairs.get(pairOf(v, w))
    return pair === undefined ? { source: 0, target: 0 } : { source: pair.source / pair.count, target: pair.target / pair.count }
  }

  return (graph, order) => {
    order(graph)

    // Each piece of a connection between two neighbouring ranks, with where
    // it meets each of the two as an offset off that one's place. A dummy is
    // a point on the connection's way and has no anchor to be off.
    const pieces = graph.edges().map((piece) => {
      const from = graph.node(piece.v)
      const to = graph.node(piece.w)
      const connection = to.edgeObj ?? from.edgeObj
      const offset = connection === undefined ? { source: 0, target: 0 } : offsetsOf(connection)
      return {
        v: piece.v,
        w: piece.w,
        offV: from.dummy ? 0 : offset.source,
        offW: to.dummy ? 0 : offset.target,
        weight: graph.edge(piece).weight ?? 1,
      }
    })
    const into = grouped(pieces, piece => piece.w)
    const outOf = grouped(pieces, piece => piece.v)

    const byRank = grouped(graph.nodes(), v => graph.node(v).rank!)
    const ranks = [...byRank.keys()].sort((a, b) => a - b).map(rank =>
      byRank.get(rank)!.sort((a, b) => graph.node(a).order! - graph.node(b).order!))
    const place = new Map(ranks.flatMap(rank => rank.map((v, index) => [v, index] as const)))

    const crossed = (): number => {
      let count = 0
      for (const between of grouped(pieces, piece => graph.node(piece.v).rank!).values()) {
        const spans = between.map(piece => ({ from: place.get(piece.v)! + piece.offV, to: place.get(piece.w)! + piece.offW, weight: piece.weight }))
        spans.forEach((one, index) => {
          for (const other of spans.slice(index + 1)) {
            if ((one.from - other.from) * (one.to - other.to) < 0) {
              count += one.weight * other.weight
            }
          }
        })
      }
      return count
    }

    let best = new Map(place)
    let fewest = crossed()
    for (let sweep = 0; sweep < ORDER_SWEEPS; sweep++) {
      const down = sweep % 2 === 0
      for (const rank of down ? ranks.slice(1) : [...ranks].reverse().slice(1)) {
        const centres = rank.map((v) => {
          const meeting = (down ? into.get(v) : outOf.get(v)) ?? []
          if (meeting.length === 0) {
            return { v, centre: place.get(v)! }
          }
          const sum = meeting.reduce((total, piece) => total + piece.weight * (down
            ? place.get(piece.v)! + piece.offV - piece.offW
            : place.get(piece.w)! + piece.offW - piece.offV), 0)
          return { v, centre: sum / meeting.reduce((total, piece) => total + piece.weight, 0) }
        })
        centres.sort((a, b) => a.centre - b.centre || place.get(a.v)! - place.get(b.v)!)
        centres.forEach(({ v }, index) => place.set(v, index))
        rank.splice(0, rank.length, ...centres.map(({ v }) => v))
      }
      const count = crossed()
      if (count < fewest) {
        fewest = count
        best = new Map(place)
      }
    }
    for (const [v, index] of best) {
      graph.node(v).order = index
    }
  }
}

/** `items` by `key`, each group in the order its items came. */
function grouped<T, K>(items: readonly T[], key: (item: T) => K): Map<K, T[]> {
  const groups = new Map<K, T[]>()
  for (const item of items) {
    const group = groups.get(key(item))
    if (group === undefined) {
      groups.set(key(item), [item])
    }
    else {
      group.push(item)
    }
  }
  return groups
}
