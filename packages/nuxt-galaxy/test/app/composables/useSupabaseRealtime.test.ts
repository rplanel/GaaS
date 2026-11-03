import type { RealtimeChannel } from '@supabase/supabase-js'
import { mockNuxtImport, mountSuspended } from '@nuxt/test-utils/runtime'
import { log } from 'evlog/client'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { defineComponent, h } from 'vue'
import { useSupabaseRealtime } from '../../../src/runtime/app/composables/useSupabaseRealtime'

type MockChannel = Omit<RealtimeChannel, 'on' | 'subscribe'> & {
  on: ReturnType<typeof vi.fn>
  subscribe: ReturnType<typeof vi.fn>
  _triggerEvent: () => void
}

function createMockSupabase() {
  return {
    channel: vi.fn((_name: string): MockChannel => {
      const listeners: Array<() => void> = []
      const channel: MockChannel = {
        on: vi.fn((_event: string, _filter: unknown, callback: () => void) => {
          listeners.push(callback)
          return channel
        }),
        subscribe: vi.fn().mockReturnThis(),
        _triggerEvent: () => listeners.forEach(callback => callback()),
      } as unknown as MockChannel
      return channel
    }),
    removeChannel: vi.fn(),
  }
}

const mockSupabase = createMockSupabase()

mockNuxtImport('useSupabaseClient', () => () => mockSupabase)

const TestComponent = defineComponent({
  props: {
    table: { type: String, required: true },
    analysisId: { type: Number, required: false },
    handler: { type: Function, required: true },
  },
  setup(props) {
    useSupabaseRealtime(
      props.table as Parameters<typeof useSupabaseRealtime>[0],
      props.handler as () => void,
      props.analysisId === undefined ? {} : { analysisId: props.analysisId },
    )
    return () => h('div')
  },
})

/** Hands the composable the analysis id as a getter, so the id can change while mounted. */
const FollowingComponent = defineComponent({
  props: {
    table: { type: String, required: true },
    analysisId: { type: Number, required: false },
    handler: { type: Function, required: true },
  },
  setup(props) {
    useSupabaseRealtime(
      props.table as Parameters<typeof useSupabaseRealtime>[0],
      props.handler as () => void,
      { analysisId: () => props.analysisId },
    )
    return () => h('div')
  },
})

/** What the channel opened by the `index`th `channel(...)` call was asked to listen to. */
function bindingOf(index: number) {
  const channel = mockSupabase.channel.mock.results[index]?.value as MockChannel
  return channel.on.mock.calls[0]?.[1] as Record<string, unknown>
}

describe('useSupabaseRealtime', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  // The name and the filter come from one id, so one name always goes with
  // one table and one filter (#189, #205).
  it.each([
    ['jobs', 42, 'galaxy:jobs:42', 'analysis_id=eq.42'],
    ['analysis_outputs', 43, 'galaxy:analysis_outputs:43', 'analysis_id=eq.43'],
    ['analyses', 44, 'galaxy:analyses:44', 'id=eq.44'],
  ])('names the channel after %s and analysis %i, and listens to that analysis\'s rows only', async (table, analysisId, channelName, filter) => {
    const wrapper = await mountSuspended(TestComponent, {
      props: { table, analysisId, handler: vi.fn() },
    })

    expect(mockSupabase.channel).toHaveBeenCalledExactlyOnceWith(channelName)
    expect(bindingOf(0)).toEqual({ event: '*', schema: 'galaxy', table, filter })

    await wrapper.unmount()
  })

  // `/analyses/abc` hands the page NaN. A filter on it names no row, and
  // Supabase may refuse the channel, so none is opened (!213, R3).
  it.each([[Number.NaN], [0], [-1], [1.5]])('opens no channel for %s, which names no analysis, and warns', async (analysisId) => {
    const wrapper = await mountSuspended(TestComponent, {
      props: { table: 'jobs', analysisId, handler: vi.fn() },
    })

    expect(mockSupabase.channel).not.toHaveBeenCalled()
    expect(log.warn).toHaveBeenCalledWith(expect.objectContaining({
      action: 'realtime:invalid_analysis_id',
      tag: 'useSupabaseRealtime',
      tableName: 'jobs',
      analysisId: String(analysisId),
    }))

    await wrapper.unmount()
    expect(mockSupabase.removeChannel).not.toHaveBeenCalled()
  })

  // Supabase answers a channel it cannot open through the subscribe callback
  // alone, so a refusal reached nobody (!213, R3).
  it.each(['CHANNEL_ERROR', 'TIMED_OUT'])('logs a channel Supabase answers with %s', async (status) => {
    const wrapper = await mountSuspended(TestComponent, {
      props: { table: 'jobs', analysisId: 6, handler: vi.fn() },
    })
    const channel = mockSupabase.channel.mock.results[0]?.value as MockChannel
    const onStatus = channel.subscribe.mock.calls[0]?.[0] as (status: string, error?: Error) => void

    onStatus('SUBSCRIBED')
    expect(log.error).not.toHaveBeenCalled()
    onStatus(status, new Error('invalid filter'))

    expect(log.error).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      action: 'realtime:subscribe_failed',
      tag: 'useSupabaseRealtime',
      channelName: 'galaxy:jobs:6',
      filter: 'analysis_id=eq.6',
      status,
      error: 'invalid filter',
    }))

    await wrapper.unmount()
  })

  // A component whose analysis id changes without a remount kept hearing the
  // first analysis's rows (!213, R2).
  it('follows an analysis id that changes while mounted', async () => {
    const handler = vi.fn()
    const wrapper = await mountSuspended(FollowingComponent, {
      props: { table: 'jobs', analysisId: 21, handler },
    })

    await wrapper.setProps({ analysisId: 22 })

    expect(mockSupabase.channel.mock.calls).toEqual([['galaxy:jobs:21'], ['galaxy:jobs:22']])
    expect(bindingOf(1)).toMatchObject({ filter: 'analysis_id=eq.22' })
    expect(mockSupabase.removeChannel).toHaveBeenCalledExactlyOnceWith(mockSupabase.channel.mock.results[0]?.value)
    const channel = mockSupabase.channel.mock.results[1]?.value as MockChannel
    channel._triggerEvent()
    expect(handler).toHaveBeenCalledTimes(1)

    await wrapper.unmount()
    expect(mockSupabase.removeChannel).toHaveBeenCalledTimes(2)
  })

  // An id given but not known yet is not the whole table.
  it('hears nothing while the analysis id it is given is still undefined', async () => {
    const wrapper = await mountSuspended(FollowingComponent, {
      props: { table: 'jobs', handler: vi.fn() },
    })

    expect(mockSupabase.channel).not.toHaveBeenCalled()
    expect(log.warn).not.toHaveBeenCalled()

    await wrapper.setProps({ analysisId: 23 })

    expect(mockSupabase.channel).toHaveBeenCalledExactlyOnceWith('galaxy:jobs:23')
    await wrapper.unmount()
  })

  it('listens to the whole table under the table\'s name when tied to no analysis', async () => {
    const wrapper = await mountSuspended(TestComponent, {
      props: { table: 'analyses', handler: vi.fn() },
    })

    expect(mockSupabase.channel).toHaveBeenCalledExactlyOnceWith('galaxy:analyses')
    expect(bindingOf(0)).toEqual({ event: '*', schema: 'galaxy', table: 'analyses' })

    await wrapper.unmount()
  })

  it('shares one channel across multiple subscribers', async () => {
    const handler1 = vi.fn()
    const handler2 = vi.fn()

    const wrapper1 = await mountSuspended(TestComponent, {
      props: { table: 'jobs', analysisId: 1, handler: handler1 },
    })
    const wrapper2 = await mountSuspended(TestComponent, {
      props: { table: 'jobs', analysisId: 1, handler: handler2 },
    })

    expect(mockSupabase.channel).toHaveBeenCalledExactlyOnceWith('galaxy:jobs:1')
    expect(log.info).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'realtime:subscribe',
        tag: 'useSupabaseRealtime',
        message: expect.stringContaining('subscribing'),
        channelName: 'galaxy:jobs:1',
        tableName: 'jobs',
        filter: 'analysis_id=eq.1',
      }),
    )

    await wrapper1.unmount()
    await wrapper2.unmount()
  })

  it('removes channel only after last subscriber unsubscribes', async () => {
    const handler1 = vi.fn()
    const handler2 = vi.fn()

    const wrapper1 = await mountSuspended(TestComponent, {
      props: { table: 'jobs', analysisId: 2, handler: handler1 },
    })
    const wrapper2 = await mountSuspended(TestComponent, {
      props: { table: 'jobs', analysisId: 2, handler: handler2 },
    })

    expect(mockSupabase.channel).toHaveBeenCalledTimes(1)

    await wrapper1.unmount()
    expect(mockSupabase.removeChannel).not.toHaveBeenCalled()

    await wrapper2.unmount()
    expect(mockSupabase.removeChannel).toHaveBeenCalledTimes(1)
    expect(log.info).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'realtime:unsubscribe',
        tag: 'useSupabaseRealtime',
        message: expect.stringContaining('unsubscribing'),
        channelName: 'galaxy:jobs:2',
      }),
    )
  })

  it('broadcasts postgres_changes events to all registered handlers', async () => {
    const handler1 = vi.fn()
    const handler2 = vi.fn()

    const wrapper1 = await mountSuspended(TestComponent, {
      props: { table: 'jobs', analysisId: 3, handler: handler1 },
    })
    const wrapper2 = await mountSuspended(TestComponent, {
      props: { table: 'jobs', analysisId: 3, handler: handler2 },
    })

    const channel = mockSupabase.channel.mock.results[0]?.value as MockChannel
    channel._triggerEvent()

    expect(handler1).toHaveBeenCalledTimes(1)
    expect(handler2).toHaveBeenCalledTimes(1)

    await wrapper1.unmount()
    await wrapper2.unmount()
  })

  // Two analyses never share a channel, so neither hears the other's rows.
  it('keeps the channels of two analyses apart', async () => {
    const wrapper1 = await mountSuspended(TestComponent, {
      props: { table: 'jobs', analysisId: 4, handler: vi.fn() },
    })
    const wrapper2 = await mountSuspended(TestComponent, {
      props: { table: 'jobs', analysisId: 5, handler: vi.fn() },
    })

    expect(mockSupabase.channel.mock.calls).toEqual([['galaxy:jobs:4'], ['galaxy:jobs:5']])
    expect(bindingOf(0)).toMatchObject({ filter: 'analysis_id=eq.4' })
    expect(bindingOf(1)).toMatchObject({ filter: 'analysis_id=eq.5' })

    await wrapper1.unmount()
    await wrapper2.unmount()
  })
})
