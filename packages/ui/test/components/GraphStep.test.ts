/**
 * One step as the canvas draws it (#334): what `GraphStep` puts on a node
 * beyond what `WorkflowGraph.test.ts` already reads — where its anchors sit
 * in either direction and on either side, its tool line, its kind badge and
 * the colour of its job counts.
 *
 * Mounted through the canvas rather than alone, because a Vue Flow handle
 * needs the node it sits in. Vue Flow never measures under happy-dom, so
 * what is read is what the node is told: the offsets and the classes, never
 * the drawing.
 */

import type { DescribedStep } from 'nuxt-galaxy'
import type { StepMark } from '../../app/utils/stepMarks'
import type { GraphDirection } from '../../app/utils/workflowGraph'
import { UApp } from '#components'
import { mountSuspended } from '@nuxt/test-utils/runtime'
import { afterEach, describe, expect, it } from 'vitest'
import { defineComponent, h } from 'vue'
import { FIXTURES } from '../../../nuxt-galaxy/test/characterisation/fixtures'
import { aStep, describedSteps } from '../../../nuxt-galaxy/test/describedSteps'
import Graph from '../../app/components/galaxy/workflow/Graph.vue'
import { stepKind } from '../../app/utils/stepKind'
import { stepMarks } from '../../app/utils/stepMarks'

let mounted: { unmount: () => void } | undefined

afterEach(() => {
  mounted?.unmount()
  mounted = undefined
})

async function mountGraph(props: { steps: Record<string, DescribedStep>, direction?: GraphDirection, marks?: Record<string, StepMark> }) {
  const wrapper = await mountSuspended(defineComponent({
    setup: () => () => h(UApp, () => h(
      'div',
      { style: 'width: 1200px; height: 800px' },
      [h(Graph, props)],
    )),
  }))
  mounted = wrapper
  return wrapper
}

/** The offsets, in percent, of one side's anchors on one node. */
function offsetsOf(wrapper: Awaited<ReturnType<typeof mountGraph>>, stepId: string, side: 'source' | 'target', along: 'top' | 'left'): number[] {
  return wrapper.findAll<HTMLElement>(`.vue-flow__node[data-id="${stepId}"] .vue-flow__handle.${side}`)
    .map(handle => Number.parseFloat(handle.element.style[along]))
}

/** An input read three times by one tool step, through three of its inputs. */
const fannedIn = {
  0: aStep(0, { type: 'data_input', tool_id: null, tool_version: null, annotation: 'Reads to align' }),
  1: aStep(1, {
    input_connections: {
      first: { id: 0, output_name: 'output' },
      second: { id: 0, output_name: 'output' },
      third: { id: 0, output_name: 'output' },
    },
  }),
}

describe('graphStep', () => {
  it.each<[GraphDirection, 'top' | 'left']>([['LR', 'top'], ['TB', 'left']])(
    'spreads a step\'s anchors along its side in the %s layout (R1)',
    async (direction, along) => {
      // ccqtl-today's step 2 has ten outputs. Left to right they sit down the
      // node's right side, top to bottom along its bottom edge: written on the
      // wrong axis they all stack at one point and ten edges leave as one.
      const wrapper = await mountGraph({ steps: describedSteps(FIXTURES.ccqtlToday), direction })

      const offsets = offsetsOf(wrapper, '2', 'source', along)
      expect(offsets).toHaveLength(10)
      expect(new Set(offsets).size).toBe(10)
      for (const offset of offsets) {
        expect(offset).toBeGreaterThan(0)
        expect(offset).toBeLessThan(100)
      }
    },
  )

  it('spaces a step\'s input anchors by how many inputs it has, inside the node (R2)', async () => {
    // Three fed inputs and one output: spaced by the output count, the inputs
    // would sit at 50, 100 and 150 % — mostly off the node.
    const wrapper = await mountGraph({ steps: fannedIn })

    const offsets = offsetsOf(wrapper, '1', 'target', 'top')
    expect(offsets).toEqual([25, 50, 75])
  })

  it('names a tool step\'s tool and version, and an input step by its annotation (R3)', async () => {
    const wrapper = await mountGraph({ steps: fannedIn })

    const tool = wrapper.find('[data-testid="workflow-node-1"]').text()
    expect(tool).toMatch(/foo\s*·\s*1\.2\.3/)

    const input = wrapper.find('[data-testid="workflow-node-0"]').text()
    expect(input).toContain('Reads to align')
    expect(input).not.toContain('·')
  })

  it('badges a step with the glossary\'s word for its kind, never Galaxy\'s identifier (R4)', async () => {
    const wrapper = await mountGraph({ steps: fannedIn })

    const input = wrapper.find('[data-testid="workflow-node-0"]').text()
    expect(input).toContain(stepKind('data_input').word)
    expect(input).not.toContain('data_input')
  })

  it('colours a step\'s job counts as its step state is coloured (R5)', async () => {
    // Two jobs succeeded and one failed: the step is Failed, and the counts
    // beside it carry Failed's colour rather than a neutral one.
    const marks = stepMarks(fannedIn, [
      { step_id: 1, state: 'ok' },
      { step_id: 1, state: 'ok' },
      { step_id: 1, state: 'error' },
    ])
    const wrapper = await mountGraph({ steps: fannedIn, marks })

    const badge = wrapper.find('[data-testid="node-count-1"]')
    expect(badge.exists()).toBe(true)
    expect(badge.classes()).toContain('text-error')
  })
})
