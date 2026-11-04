// @vitest-environment nuxt
/**
 * The Life of an analysis chart's behaviour (#220, !225 review R1, R3–R5,
 * R7): a node opens its explanation, Close and Escape close it, the focus
 * goes back to the node, each node is one tab stop, and the chart stays
 * read-only.
 *
 * Not covered: a keyboard focus pans the chart and a click does not (R6).
 * That needs `:focus-visible` and a measured layout, which happy-dom has
 * neither of, so it stays for review (docs/AGENTS.md).
 */
import type { VueWrapper } from '@vue/test-utils'
import { mountSuspended } from '@nuxt/test-utils/runtime'
import { useVueFlow } from '@vue-flow/core'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { nextTick } from 'vue'
import LifeOfAnAnalysisChart from '../app/components/content/LifeOfAnAnalysisChart.vue'
import { lifeOfAnAnalysisNodes } from '../app/utils/lifeOfAnAnalysisChart'
import { lifeOfAnAnalysisExplanations } from '../app/utils/lifeOfAnAnalysisExplanations'

const stepIds = lifeOfAnAnalysisNodes.filter(node => node.type === 'step').map(node => node.id)

let wrapper: VueWrapper

beforeEach(async () => {
  wrapper = await mountSuspended(LifeOfAnAnalysisChart, { attachTo: document.body })
  // <ClientOnly> draws the flow after mounting
  await vi.waitFor(() => expect(stepButton('form')).toBeTruthy())
})

afterEach(() => {
  wrapper.unmount()
})

function stepNode(id: string): HTMLElement {
  return document.querySelector<HTMLElement>(`.vue-flow__node[data-id="${id}"]`)!
}

function stepButton(id: string): HTMLButtonElement | null {
  return stepNode(id)?.querySelector<HTMLButtonElement>('.step-button') ?? null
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
    expect(panel()!.textContent).toContain(lifeOfAnAnalysisExplanations[id as keyof typeof lifeOfAnAnalysisExplanations].text)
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
    const flow = useVueFlow('life-of-an-analysis')
    expect(flow.nodesConnectable.value).toBe(false)
    expect(flow.edgesUpdatable.value).toBe(false)
    expect(flow.deleteKeyCode.value).toBeNull()
  })
})
