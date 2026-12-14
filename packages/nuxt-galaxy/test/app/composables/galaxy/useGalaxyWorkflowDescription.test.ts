import type { GalaxyTool } from 'blendtype'
import type { DescribedToolStep, WorkflowDescription } from '../../../../src/runtime/types/nuxt-galaxy'
import { mockNuxtImport } from '@nuxt/test-utils/runtime'
import { describe, expect, it, vi } from 'vitest'
import { defineComponent, h } from 'vue'
import { useGalaxyWorkflowDescription } from '../../../../src/runtime/app/composables/galaxy/useGalaxyWorkflowDescription'
import { flushPromises, mountWithPlugins } from '../../../utils/test-helpers'

const { requestFetch } = vi.hoisted(() => ({ requestFetch: vi.fn() }))

mockNuxtImport('useRequestFetch', () => () => requestFetch)

const Probe = defineComponent({
  setup() {
    const { description } = useGalaxyWorkflowDescription('0bd41bf44b0f6f7d', 1)
    return { description }
  },
  render: () => h('div'),
})

// #139. The analysis page reads the description while it is rendered on the
// server, where only the request's fetch carries the reader's session.
describe('useGalaxyWorkflowDescription', () => {
  it('asks for the description through the request\'s fetch', async () => {
    const description = { steps: {}, inputs: {}, tools: {}, unavailable: [] }
    requestFetch.mockResolvedValue(description)

    const wrapper = mountWithPlugins(Probe)
    await flushPromises()

    expect(requestFetch).toHaveBeenCalledWith('/api/galaxy/workflows/0bd41bf44b0f6f7d/revisions/1/description')
    expect(wrapper.vm.description).toEqual(description)
  })
})

/**
 * One tool step pinning `toolId` at `toolVersion`, with a data input `input`
 * that nothing feeds. Only what the composable reads is filled in.
 */
function toolStep(id: number, toolId: string, toolVersion: string): DescribedToolStep {
  return {
    id,
    type: 'tool',
    label: null,
    uuid: `00000000-0000-0000-0000-00000000000${id}`,
    annotation: null,
    tool_id: toolId,
    tool_version: toolVersion,
    tool_inputs: { input: { __class__: 'RuntimeValue' } },
    input_connections: {},
    input_defaults: {},
    outputs: [],
    subworkflow: null,
  }
}

// #109. A step is marked by its own pin, `<toolId>@<version>`, never by its
// tool id alone. A toolshed guid ends in its version, so two versions of one
// toolshed tool already have two ids and cannot tell the two apart; a
// built-in tool's id carries no version, so a workflow pinning `Cut1` at two
// versions has two steps sharing one id, and only one of them may be marked.
describe('a built-in tool pinned at two versions, one of them unavailable', () => {
  const CUT = 'Cut1'
  const cut102 = { id: CUT, version: '1.0.2', inputs: [{ name: 'input', label: 'File to cut', type: 'data', optional: false, multiple: false }] } as unknown as GalaxyTool
  const description: WorkflowDescription = {
    steps: { 1: toolStep(1, CUT, '1.0.2'), 2: toolStep(2, CUT, '1.0.1') },
    inputs: {},
    workflowParameters: {},
    tools: { [`${CUT}@1.0.2`]: cut102 },
    unavailable: [{ toolId: CUT, toolVersion: '1.0.1', reason: 'version_mismatch', servedVersion: '1.0.2' }],
  }

  const SharedIdProbe = defineComponent({
    setup() {
      return useGalaxyWorkflowDescription('5f1c2a9e0b7d4e3a', 2)
    },
    render: () => h('div'),
  })

  async function described() {
    requestFetch.mockResolvedValue(description)
    const wrapper = mountWithPlugins(SharedIdProbe)
    await flushPromises()
    return wrapper.vm
  }

  it('marks only the step that pins the unavailable version', async () => {
    const { unavailableByStep } = await described()
    expect(unavailableByStep).toEqual({
      2: { toolId: CUT, toolVersion: '1.0.1', reason: 'version_mismatch', servedVersion: '1.0.2' },
    })
  })

  it('judges only the step whose pin was served, by that pin\'s definition', async () => {
    // Step 2 has no definition of its own; read through its tool id alone it
    // would borrow 1.0.2's and be reported here as well as marked.
    const { stepToTool, toolsObj, unconnectedInputsByStep } = await described()
    expect(stepToTool).toEqual({ 1: `${CUT}@1.0.2`, 2: `${CUT}@1.0.1` })
    expect(Object.keys(toolsObj)).toEqual([`${CUT}@1.0.2`])
    expect(unconnectedInputsByStep).toEqual({ 1: [{ name: 'input', label: 'File to cut', optional: false }] })
  })
})
