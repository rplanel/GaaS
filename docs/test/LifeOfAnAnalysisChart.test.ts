// @vitest-environment nuxt
/**
 * The Life of an analysis chart's behaviour (#220, !225 review R1, R3–R7):
 * every arrow ends on a handle the chart draws, a node opens its
 * explanation and its link, Close and Escape close it, the focus goes back
 * to the node, a keyboard focus pans the chart and a click does not, each
 * node is one tab stop, and the chart stays read-only.
 *
 * Not covered: a focused node already in view does not pan. happy-dom lays
 * nothing out, so every node is out of view (docs/AGENTS.md).
 */
import type { VueWrapper } from '@vue/test-utils'
import { setFlagsFromString } from 'node:v8'
import { runInNewContext } from 'node:vm'
import { mountSuspended } from '@nuxt/test-utils/runtime'
import { useVueFlow } from '@vue-flow/core'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { nextTick } from 'vue'
import LifeOfAnAnalysisChart from '../app/components/content/LifeOfAnAnalysisChart.vue'
import { lifeOfAnAnalysisEdges, lifeOfAnAnalysisNodes } from '../app/utils/lifeOfAnAnalysisChart'
import { lifeOfAnAnalysisExplanations } from '../app/utils/lifeOfAnAnalysisExplanations'

const stepIds = lifeOfAnAnalysisNodes.filter(node => node.type === 'step').map(node => node.id)

let wrapper: VueWrapper

beforeEach(async () => {
  wrapper = await mountSuspended(LifeOfAnAnalysisChart, { attachTo: document.body })
  // <ClientOnly> draws the flow after mounting
  await vi.waitFor(() => expect(stepButton('form')).toBeTruthy())
})

/**
 * Without these two steps after each unmount, no unmounted chart was ever
 * freed: the heap grew by about 28 MB a test until CI's worker died
 * ("Worker exited unexpectedly"). Heap snapshots showed the charts held by
 * V8's list of WeakRef targets kept until the current job ends, put there by
 * @nuxt/test-utils's list of wrappers and happy-dom's query caches, which
 * dereference their WeakRefs again in every test. Ending the job releases
 * them, and a full GC then frees them before the next test can reach them
 * again. Either step alone still ran out of memory.
 */
setFlagsFromString('--expose-gc')
const collectGarbage = runInNewContext('gc') as () => void

afterEach(async () => {
  wrapper.unmount()
  await new Promise(resolve => setTimeout(resolve))
  collectGarbage()
})

function stepNode(id: string): HTMLElement {
  return document.querySelector<HTMLElement>(`.vue-flow__node[data-id="${id}"]`)!
}

function stepButton(id: string): HTMLButtonElement | null {
  return stepNode(id)?.querySelector<HTMLButtonElement>('.step-button') ?? null
}

function flow() {
  return useVueFlow('life-of-an-analysis')
}

function panel(): HTMLElement | null {
  return document.getElementById('life-of-an-analysis-explanation')
}

async function open(id: string) {
  stepButton(id)!.click()
  await vi.waitFor(() => expect(panel()).not.toBeNull())
}

describe('a node\'s explanation', () => {
  it.each(stepIds.map(id => [id]))('%s opens its own, and says so', async (id) => {
    await open(id)
    expect(panel()!.querySelector('h3')!.textContent!.trim()).toBe(stepButton(id)!.textContent!.trim())
    const explanation = lifeOfAnAnalysisExplanations[id as keyof typeof lifeOfAnAnalysisExplanations]
    expect(panel()!.textContent).toContain(explanation.text)
    // The link as drawn, anchor and all: the data's `to` is checked against
    // the generated site by docs:check
    expect(panel()!.querySelector('a')!.getAttribute('href')).toBe(explanation.to)
    expect(stepButton(id)!.getAttribute('aria-expanded')).toBe('true')
    expect(document.activeElement).toBe(panel())
  })

  it('closes on Close, and gives the focus back to the node', async () => {
    await open('invoke')
    panel()!.querySelector<HTMLButtonElement>('button[aria-label="Close"]')!.click()
    await nextTick()
    expect(panel()).toBeNull()
    expect(stepButton('invoke')!.getAttribute('aria-expanded')).toBe('false')
    expect(document.activeElement).toBe(stepButton('invoke'))
  })

  it('closes on Escape inside it, and gives the focus back to the node', async () => {
    await open('take-lock')
    panel()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    await nextTick()
    expect(panel()).toBeNull()
    expect(document.activeElement).toBe(stepButton('take-lock'))
  })

  it('closes on Escape on the node that opened it', async () => {
    await open('record')
    stepButton('record')!.focus()
    stepButton('record')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    await nextTick()
    expect(panel()).toBeNull()
  })

  it('opens nothing for a lane', async () => {
    document.querySelector<HTMLElement>('.vue-flow__node[data-id="lane-server"]')!.click()
    await nextTick()
    expect(panel()).toBeNull()
    // A positive control: the same click on a step opens its panel
    await open('check-user')
  })
})

describe('a node that gets the focus', () => {
  /**
   * happy-dom never matches `:focus-visible`, so the button says it does,
   * as a keyboard focus would make it. Its zero layout puts every node out
   * of view, so a focus that pans moves the viewport.
   */
  async function focus(id: string, { keyboard }: { keyboard: boolean }) {
    const button = stepButton(id)!
    const matches = button.matches.bind(button)
    button.matches = (selector: string) => selector === ':focus-visible' ? keyboard : matches(selector)
    const before = { ...flow().getViewport() }
    button.dispatchEvent(new FocusEvent('focus'))
    return before
  }

  it('pans the chart to it on a keyboard focus', async () => {
    const before = await focus('release-lock', { keyboard: true })
    await vi.waitFor(() => expect(flow().getViewport()).not.toEqual(before))
  })

  it('leaves the chart where it is on a click\'s focus', async () => {
    const before = await focus('release-lock', { keyboard: false })
    await new Promise(resolve => setTimeout(resolve, 400))
    expect(flow().getViewport()).toEqual(before)
  })
})

describe('every arrow ends on a handle the chart draws', () => {
  // The data test checks each edge names a handle in the data; this one
  // that the component draws it, and a lane draws none
  it.each(lifeOfAnAnalysisEdges.map(edge => [edge.id, edge] as const))('%s', (_, edge) => {
    for (const [node, handle] of [[edge.source, edge.sourceHandle], [edge.target, edge.targetHandle]]) {
      expect(stepNode(node!)?.querySelector(`.vue-flow__handle[data-handleid="${handle}"]`), `${handle} on ${node}`).not.toBeNull()
    }
  })
})

describe('the failure nodes', () => {
  it('draws the failure nodes as failures, and no other', () => {
    const failures = lifeOfAnAnalysisNodes.filter(node => node.data?.failure).map(node => node.id)
    expect(failures.length).toBeGreaterThan(0)
    for (const id of stepIds) {
      expect(stepNode(id).querySelector('.step')!.classList.contains('failure'), id).toBe(failures.includes(id))
    }
  })
})

describe('the chart stays read-only', () => {
  it.each(stepIds.map(id => [id]))('%s is one tab stop, its button', (id) => {
    const node = stepNode(id)
    expect(node.getAttribute('tabindex'), 'the node wrapper is not a tab stop').toBeNull()
    const stops = [...node.querySelectorAll<HTMLElement>('button, a[href], [tabindex]')]
      .filter(element => element.getAttribute('tabindex') !== '-1')
    expect(stops).toEqual([stepButton(id)])
  })

  it('cannot drag or select a node', () => {
    for (const id of stepIds) {
      expect(stepNode(id).classList.contains('draggable'), id).toBe(false)
      expect(stepNode(id).classList.contains('selectable'), id).toBe(false)
    }
  })

  it('cannot connect, update or delete', () => {
    expect(flow().nodesConnectable.value).toBe(false)
    expect(flow().edgesUpdatable.value).toBe(false)
    expect(flow().deleteKeyCode.value).toBeNull()
  })

  it('makes no arrow a tab stop', () => {
    expect(flow().edgesFocusable.value).toBe(false)
    const edges = document.querySelectorAll('.vue-flow__edge')
    expect(edges.length).toBe(lifeOfAnAnalysisEdges.length)
    expect([...edges].filter(edge => edge.getAttribute('tabindex') !== null)).toEqual([])
  })
})
