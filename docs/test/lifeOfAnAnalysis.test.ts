/**
 * The Life of an analysis chart and page against the code they describe
 * (#220). Each check here stands for an edit a review made by hand, which
 * lint, typecheck and generate all let through: the cases are listed in #220
 * and its notes.
 *
 * The start endpoint and the sync task are read as text. A renamed call fails
 * the test, which names the marker it looked for, so the table below is
 * updated with the code rather than drifting from it.
 */
import type { Edge, Node } from '@vue-flow/core'
import type { LifeOfAnAnalysisStepData } from '../app/utils/lifeOfAnAnalysisChart'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  LIFE_OF_AN_ANALYSIS_FAILURE_COLOUR,
  lifeOfAnAnalysisDefaultEdgeOptions,
  lifeOfAnAnalysisEdges,
  lifeOfAnAnalysisNodes,
  lifeOfAnAnalysisStepHandles
} from '../app/utils/lifeOfAnAnalysisChart'
import { lifeOfAnAnalysisExplanations } from '../app/utils/lifeOfAnAnalysisExplanations'

const ROOT = join(import.meta.dirname, '..', '..')
const SERVER = join(ROOT, 'packages/nuxt-galaxy/src/runtime/server')

function read(path: string): string {
  return readFileSync(path, 'utf8')
}

const startHandler = read(join(SERVER, 'api/db/analyses.post.ts'))
const httpError = read(join(SERVER, 'utils/httpError.ts'))
const syncSource = (() => {
  const source = read(join(SERVER, 'utils/grizzle/sync/analysis.ts'))
  const start = source.indexOf('export function syncAnalysisEffect(')
  expect(start, 'syncAnalysisEffect in utils/grizzle/sync/analysis.ts').toBeGreaterThan(-1)
  return source.slice(start)
})()
const page = read(join(ROOT, 'docs/content/2.concepts/2.life-of-an-analysis.md'))
const chartComponent = read(join(ROOT, 'docs/app/components/content/LifeOfAnAnalysisChart.vue'))
const keepItTrue = (() => {
  const agents = read(join(ROOT, 'packages/nuxt-galaxy/AGENTS.md'))
  const start = indexOfMarker(agents, '## Keep the Life of an analysis page true', 'packages/nuxt-galaxy/AGENTS.md')
  const end = agents.indexOf('\n## ', start + 1)
  return agents.slice(start, end > -1 ? end : undefined)
})()

type StepNode = Node<LifeOfAnAnalysisStepData>

const stepNodes = lifeOfAnAnalysisNodes.filter((node): node is StepNode => node.type === 'step')
const nodeById = new Map(lifeOfAnAnalysisNodes.map(node => [node.id, node]))

function chartNode(id: string): StepNode {
  const node = nodeById.get(id)
  expect(node, `node ${id}`).toBeDefined()
  return node as StepNode
}

function nodeWidth(node: Node): number {
  return Number.parseFloat(String((node.style as Record<string, string>).width))
}

function edgesFrom(source: string, target: string): Edge[] {
  return lifeOfAnAnalysisEdges.filter(edge => edge.source === source && edge.target === target)
}

/** The step nodes of one lane, as a reader sees them: left to right. */
function lane(id: string): StepNode[] {
  return stepNodes
    .filter(node => node.parentNode === `lane-${id}`)
    .sort((a, b) => a.position.x - b.position.x)
}

/**
 * The start endpoint's steps, in the order the chart's GaaS server lane and
 * the page's list give them. `marker` is the text in `analyses.post.ts` that
 * does the step; `error` is the cause it refuses with, whose status is the
 * handler's `statuses` map, or 401 for a missing user (`utils/httpError.ts`).
 * `list` is the page's list item for the step.
 */
const SERVER_STEPS = [
  { id: 'check-user', marker: 'getSupabaseUser(event)', error: 'GetSupabaseUserError', list: 'checks that a user is signed in' },
  { id: 'check-galaxy', marker: 'checkGalaxyHealthEffect()', error: 'CheckGalaxyHealthError', list: 'checks that Galaxy is up' },
  { id: 'resolve-workflow', marker: 'getWorkflowEffect(workflowId)', error: 'WorkflowNotFoundError', list: 'resolves the workflow' },
  { id: 'refuse-retired', marker: 'if (!workflow.active)', error: 'WorkflowRetiredError', list: 'refuses a version that is retired' },
  { id: 'check-datamap', marker: 'requireDatamapDeclaresInputs(', error: 'DatamapMismatchError', list: 'checks the datamap' },
  { id: 'create-history', marker: 'addHistoryEffect(', error: 'CreateGalaxyHistoryError', list: 'creates a history on Galaxy' },
  { id: 'upload-inputs', marker: 'uploadDatasetsEffect(', list: 'uploads the input datasets' },
  { id: 'invoke', marker: 'runAnalysis(', list: 'invokes the revision' },
  { id: 'record', marker: 'runAnalysis(', list: 'records the analysis' }
] as const

/** The steps that refuse a request, and the ones after the history exists, which discard it. */
const REFUSING = SERVER_STEPS.filter(step => 'error' in step)
const DISCARDING = SERVER_STEPS.filter(step => !('error' in step))

/**
 * The sync task's steps, in the order `syncAnalysisEffect` runs them.
 * The lock is a scoped resource (#238): `Effect.acquireRelease` takes it
 * uninterruptibly and registers its release with it, so the release runs
 * after the work — and on an interruption too — while its marker comes
 * first in the source.
 */
const SYNC_STEPS = [
  { id: 'take-lock', marker: 'acquireSyncLock(' },
  { id: 'read-invocation', marker: 'fetchInvocationEffect(analysis.galaxy_id' },
  { id: 'set-outcome', marker: 'updateAnalysisMonitoringOutcome(' },
  { id: 'update-inputs', marker: 'syncInputDatasetsEffect(' },
  { id: 'update-jobs', marker: 'syncJobEffect(' },
  { id: 'copy-outputs', marker: 'syncOutputDatasetEffect(' },
  { id: 'write-history', marker: '.from(\'histories\')' }
] as const

function indexOfMarker(source: string, marker: string, file: string): number {
  const index = source.indexOf(marker)
  expect(index, `"${marker}" in ${file}`).toBeGreaterThan(-1)
  return index
}

/** The handler's `statuses` map, with the 401 every handler answers a missing user with. */
function refusalStatus(error: string): string {
  if (error === 'GetSupabaseUserError') {
    expect(httpError).toMatch(/GetSupabaseUserError[\s\S]{0,120}statusCode: 401/)
    return '401'
  }
  const status = startHandler.match(new RegExp(`\\b${error}: (\\d{3})`))?.[1]
  expect(status, `${error} in the start endpoint's statuses`).toBeDefined()
  return status!
}

/** The page's numbered list, item by item, without the numbers. */
const listItems = [...page.matchAll(/^(\d+)\. (.+)$/gm)].map(([, number, text]) => ({ number: Number(number), text: text! }))

function listNumber(phrase: string): number {
  const matching = listItems.filter(item => item.text.includes(phrase))
  expect(matching.map(item => item.text), `one list item saying "${phrase}"`).toHaveLength(1)
  return matching[0]!.number
}

describe('the chart is wired', () => {
  const handleIds = new Set(lifeOfAnAnalysisStepHandles.map(handle => handle.id))

  function handlesOf(node: StepNode): Set<string> {
    return new Set([...handleIds, ...(node.data.bottomHandles ?? []).map(handle => handle.id)])
  }

  it.each(lifeOfAnAnalysisEdges.map(edge => [edge.id, edge] as const))('%s joins handles that exist', (_, edge) => {
    const source = chartNode(edge.source)
    const target = chartNode(edge.target)
    expect(handlesOf(source), `${edge.id}'s source handle`).toContain(edge.sourceHandle)
    expect(handlesOf(target), `${edge.id}'s target handle`).toContain(edge.targetHandle)
  })

  it('has no two edges with one id', () => {
    const ids = lifeOfAnAnalysisEdges.map(edge => edge.id)
    expect(new Set(ids).size).toBe(ids.length)
  })

  it('puts every lane before the steps inside it', () => {
    for (const node of stepNodes) {
      const parent = lifeOfAnAnalysisNodes.findIndex(candidate => candidate.id === node.parentNode)
      expect(parent, `${node.id}'s lane`).toBeGreaterThan(-1)
      expect(parent).toBeLessThan(lifeOfAnAnalysisNodes.indexOf(node))
    }
  })

  it.each(stepNodes.map(node => [node.id]))('%s has an arrow in or out', (id) => {
    expect(lifeOfAnAnalysisEdges.some(edge => edge.source === id || edge.target === id)).toBe(true)
  })

  it('draws the three sync triggers into the lock, and Realtime to the analysis page', () => {
    expect(edgesFrom('schedule', 'take-lock')).toHaveLength(1)
    expect(edgesFrom('check-again', 'take-lock')).toHaveLength(1)
    expect(edgesFrom('sync-request', 'take-lock')).toHaveLength(1)
    expect(edgesFrom('page', 'sync-request')).toHaveLength(1)
    expect(edgesFrom('realtime', 'page')).toHaveLength(1)
  })

  it('leaves the record step from its side to the analysis page, clear of History discarded', () => {
    // From a top handle, the arrow climbs through the History discarded node
    // above the record step (!224 review)
    expect(edgesFrom('record', 'page').map(edge => edge.sourceHandle)).toEqual(['r'])
  })
})

describe('every step has an explanation', () => {
  it('matches the step nodes, one for one', () => {
    expect(Object.keys(lifeOfAnAnalysisExplanations).sort()).toEqual(stepNodes.map(node => node.id).sort())
  })

  it.each(stepNodes.map(node => [node.id, node] as const))('%s names its explanation by its own id', (id, node) => {
    expect(node.data.stepId).toBe(id)
  })
})

describe('the GaaS server lane follows the start endpoint', () => {
  it('runs the steps in the handler\'s order', () => {
    const indices = SERVER_STEPS.map(step => indexOfMarker(startHandler, step.marker, 'api/db/analyses.post.ts'))
    expect(indices).toEqual([...indices].sort((a, b) => a - b))
  })

  it('draws them left to right in that order', () => {
    expect(lane('server').map(node => node.id)).toEqual(SERVER_STEPS.map(step => step.id))
  })

  it('chains each to the next', () => {
    for (const [index, step] of SERVER_STEPS.slice(1).entries()) {
      const previous = SERVER_STEPS[index]!.id
      expect(edgesFrom(previous, step.id), `${previous} -> ${step.id}`).toHaveLength(1)
    }
  })

  it('invokes before it records, inside runAnalysis', () => {
    // runAnalysis does both; the chart and the list split them
    const analyses = read(join(SERVER, 'utils/grizzle/analyses.ts'))
    const body = analyses.slice(indexOfMarker(analyses, 'export function runAnalysis(', 'utils/grizzle/analyses.ts'))
    const end = body.indexOf('\nexport function ', 1)
    const runAnalysis = end > -1 ? body.slice(0, end) : body
    expect(indexOfMarker(runAnalysis, 'invokeWorkflowEffect(', 'runAnalysis')).toBeLessThan(indexOfMarker(runAnalysis, 'insertAnalysis(', 'runAnalysis'))
  })
})

describe('the start endpoint\'s failure paths', () => {
  const failureEdges = lifeOfAnAnalysisEdges.filter(edge => edge.target === 'refused' || edge.target === 'discarded')

  it.each(REFUSING.map(step => [step.id, step.error] as const))('%s is refused with its %s status', (id, error) => {
    expect(edgesFrom(id, 'refused').map(edge => edge.label)).toEqual([refusalStatus(error)])
  })

  it('discards the history for every step after it exists', () => {
    expect(DISCARDING.map(step => edgesFrom(step.id, 'discarded').length)).toEqual(DISCARDING.map(() => 1))
  })

  it('has no other failure arrows', () => {
    expect(failureEdges).toHaveLength(SERVER_STEPS.length)
  })

  it('draws every failure arrow dashed, in the error colour', () => {
    expect(LIFE_OF_AN_ANALYSIS_FAILURE_COLOUR).toBe('var(--ui-error)')
    for (const edge of failureEdges) {
      expect(edge.style, edge.id).toMatchObject({ stroke: LIFE_OF_AN_ANALYSIS_FAILURE_COLOUR, strokeDasharray: expect.stringMatching(/^\d+(?:[ ,]+\d+)+$/) })
      expect(edge.markerEnd, edge.id).toMatchObject({ color: LIFE_OF_AN_ANALYSIS_FAILURE_COLOUR })
    }
  })

  it('marks the two failure nodes as failures, and no other', () => {
    expect(stepNodes.filter(node => node.data.failure).map(node => node.id).sort()).toEqual(['discarded', 'refused'])
  })

  it.each(failureEdges.map(edge => [edge.id, edge] as const))('%s runs straight up to the failure node', (_, edge) => {
    // The source leaves from the middle of its top (`t2`); the target's
    // bottom handle must sit right above it
    const source = chartNode(edge.source)
    const target = chartNode(edge.target)
    expect(edge.sourceHandle).toBe('t2')
    const handle = target.data.bottomHandles?.find(candidate => candidate.id === edge.targetHandle)
    expect(handle, `${edge.targetHandle} on ${target.id}`).toBeDefined()
    expect(target.position.x + handle!.left).toBe(source.position.x + nodeWidth(source) / 2)
  })
})

describe('the sync task lane follows syncAnalysisEffect', () => {
  it('runs the steps in that order', () => {
    const indices = SYNC_STEPS.map(step => indexOfMarker(syncSource, step.marker, 'syncAnalysisEffect'))
    expect(indices).toEqual([...indices].sort((a, b) => a - b))
  })

  it('marks the analysis synced after the history row, as the history node says (#262)', () => {
    // The mark is the attempt's last sync-state write, so a sync stopped
    // before it leaves the row for a later sync to take up again
    const history = indexOfMarker(syncSource, SYNC_STEPS.at(-1)!.marker, 'syncAnalysisEffect')
    expect(indexOfMarker(syncSource, '.update({ is_sync: true })', 'syncAnalysisEffect')).toBeGreaterThan(history)
    expect(chartNode('write-history').data.label).toMatch(/then mark the analysis synced/)
    expect(edgesFrom('write-history', 'analysis-row').map(edge => edge.label)).toEqual(['synced'])
  })

  it('releases the lock as its scoped resource\'s finalizer, so last', () => {
    // The lock is a scoped resource (#238): `Effect.acquireRelease` takes it
    // uninterruptibly and registers the release with it, so the release
    // marker follows the acquisition's.
    expect(syncSource).toMatch(/Effect\.acquireRelease\(/)
    expect(syncSource).toMatch(/acquireSyncLock\(\s*[\s\S]*releaseSyncLock\(/)
  })

  it('draws them left to right in that order, after its three triggers', () => {
    const triggers = ['sync-request', 'schedule', 'check-again']
    const steps = lane('sync').filter(node => !triggers.includes(node.id))
    expect(steps.map(node => node.id)).toEqual([...SYNC_STEPS.map(step => step.id), 'release-lock'])
    for (const trigger of triggers) {
      expect(chartNode(trigger).position.x).toBeLessThan(steps[0]!.position.x)
    }
  })

  it('returns from copying a step\'s outputs to the next step\'s jobs, as its loop does', () => {
    // Inside the loop, each step's jobs are recorded, then its outputs copied
    const loop = indexOfMarker(syncSource, 'for (const step of invocation.steps', 'syncAnalysisEffect')
    const body = syncSource.slice(loop)
    expect(indexOfMarker(body, 'recordStepJob(', 'the per-step loop')).toBeLessThan(indexOfMarker(body, 'syncOutputDatasetEffect(', 'the per-step loop'))
    expect(edgesFrom('copy-outputs', 'update-jobs').map(edge => edge.label)).toEqual(['next step'])
  })

  it('chains the steps, ending on the release', () => {
    const ids = [...SYNC_STEPS.map(step => step.id), 'release-lock']
    for (const [index, id] of ids.slice(1).entries()) {
      expect(edgesFrom(ids[index]!, id), `${ids[index]} -> ${id}`).toHaveLength(1)
    }
  })
})

describe('the chart takes its colours from the theme', () => {
  /** Every string in a value, at any depth. */
  function strings(value: unknown): string[] {
    if (typeof value === 'string') {
      return [value]
    }
    return value && typeof value === 'object' ? Object.values(value).flatMap(strings) : []
  }

  const COLOUR_KEYS = new Set(['stroke', 'fill', 'color', 'background', 'borderColor'])

  function colours(value: unknown): string[] {
    if (!value || typeof value !== 'object') {
      return []
    }
    return Object.entries(value).flatMap(([key, inner]) =>
      COLOUR_KEYS.has(key) && typeof inner === 'string' ? [inner] : colours(inner)
    )
  }

  it('uses theme tokens on every node and edge', () => {
    const used = [...lifeOfAnAnalysisNodes, ...lifeOfAnAnalysisEdges, lifeOfAnAnalysisDefaultEdgeOptions].flatMap(colours)
    expect(used.length).toBeGreaterThan(0)
    for (const colour of used) {
      expect(colour).toMatch(/^var\(--ui-[a-z-]+\)$/)
    }
  })

  it('writes no literal colour in the data', () => {
    const literal = /#[0-9a-f]{3,8}\b|\b(?:rgb|hsl|oklch)a?\(/i
    for (const value of [...lifeOfAnAnalysisNodes, ...lifeOfAnAnalysisEdges].flatMap(strings)) {
      expect(value).not.toMatch(literal)
    }
  })

  it('writes no literal colour in the component, but the panel\'s shadow', () => {
    // Template and style alike: a colour can sit in an attribute (`pattern-color`)
    const literals = [...chartComponent.matchAll(/#[0-9a-f]{3,8}\b|\b(?:rgb|hsl|oklch)a?\([^)]*\)/gi)].map(([match]) => match)
    expect(literals).toEqual(['rgb(0 0 0 / 0.12)'])
  })

  it('gives every colour in the component as a theme token, named colours included', () => {
    // Each colour-bearing CSS declaration, and each `*-color` attribute
    const declarations = [
      ...[...chartComponent.matchAll(/^\s*([a-z-]+)\s*:\s*([^;{]+);/gm)]
        .filter(([, property]) => /^(?:color|background(?:-color)?|fill|stroke|border(?:-(?:top|right|bottom|left))?(?:-color)?|outline(?:-color)?|box-shadow)$/.test(property!)),
      ...chartComponent.matchAll(/\s([a-z-]*color)="([^"]*)"/g)
    ].map(([, property, value]) => ({ property: property!, value: value!.trim() }))
    expect(declarations.length).toBeGreaterThan(10)
    const COLOURLESS = new Set(['solid', 'dashed', 'dotted', 'transparent', 'inherit', 'currentcolor', 'none'])
    // A Nuxt UI component's `color` prop takes the theme's semantic colours
    const NUXT_UI_COLOURS = new Set(['primary', 'secondary', 'success', 'info', 'warning', 'error', 'neutral'])
    for (const { property, value } of declarations) {
      if (property === 'color' && NUXT_UI_COLOURS.has(value)) {
        continue
      }
      const words = value
        .replace(/var\(--ui-[a-z-]+\)/g, '')
        .replace(/rgb\(0 0 0 \/ 0\.12\)/g, '')
        .replace(/-?\d*\.?\d+(?:px|%|rem|em)?/g, '')
        .match(/[a-z]+/gi) ?? []
      expect(words.filter(word => !COLOURLESS.has(word.toLowerCase())), `${property}: ${value}`).toEqual([])
    }
  })
})

describe('nuxt-galaxy\'s AGENTS.md sends a change here', () => {
  // Its keep-it-true section is what tells someone changing the handler or
  // the sync to update the page; it must name what this test reads
  it.each([
    'api/db/analyses.post.ts',
    '`statuses` map',
    'the 401',
    'utils/httpError.ts',
    'utils/grizzle/sync/analysis.ts',
    'docs/content/2.concepts/2.life-of-an-analysis.md',
    'docs/app/utils/lifeOfAnAnalysisChart.ts',
    'docs/app/components/content/LifeOfAnAnalysisChart.vue',
    'docs/app/utils/lifeOfAnAnalysisExplanations.ts'
  ].map(name => [name]))('names %s', (name) => {
    expect(keepItTrue).toContain(name)
  })
})

describe('the page tells the same story', () => {
  it('is titled Life of an analysis', () => {
    expect(page).toMatch(/^title: "Life of an analysis"$/m)
  })

  it('numbers the list from 1, without gaps', () => {
    expect(listItems.map(item => item.number)).toEqual(listItems.map((_, index) => index + 1))
  })

  it('lists the server steps in the handler\'s order', () => {
    const numbers = SERVER_STEPS.map(step => listNumber(step.list))
    expect(numbers).toEqual([...numbers].sort((a, b) => a - b))
  })

  it('gives each refusal the chart\'s step number and status', () => {
    const refusals = [...page.matchAll(/^- Step (\d+), [^:]+: (\d{3})\./gm)].map(([, step, status]) => ({ step: Number(step), status }))
    const expected = REFUSING.map(step => ({ step: listNumber(step.list), status: refusalStatus(step.error) }))
    expect(refusals).toEqual(expected)
  })

  it('names the step ranges each failure path covers', () => {
    const numbers = (steps: readonly { list: string }[]) => steps.map(step => listNumber(step.list))
    const refused = numbers(REFUSING)
    const discarded = numbers(DISCARDING)
    expect(page).toContain(`steps ${Math.min(...refused)} to ${Math.max(...refused)} of the list above can refuse`)
    expect(page).toContain(`an error in steps ${Math.min(...discarded)} to ${Math.max(...discarded)}`)
  })

  it('lists the sync task\'s steps in the chart\'s order', () => {
    const phrases = ['takes the sync lock', 'reads the invocation and its jobs', 'writes the analysis\'s state', 'updates that job\'s row', 'copies them into storage', 'writes the history row', 'marks the analysis row synced', 'releases the lock']
    const numbers = phrases.map(listNumber)
    expect(numbers).toEqual([...numbers].sort((a, b) => a - b))
  })
})
