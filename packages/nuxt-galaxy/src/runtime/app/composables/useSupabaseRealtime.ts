import type { RealtimeChannel } from '@supabase/supabase-js'
import type { Database } from '../../types/database'
import { onMounted, onUnmounted, useSupabaseClient } from '#imports'
import { log } from 'evlog/client'

interface ChannelData {
  count: number
  channel: RealtimeChannel
  eventHandlers: Array<() => void>
}

const channels: Record<string, ChannelData> = {}

/**
 * The column of each table that names the analysis a row belongs to.
 *
 * `histories` is published to realtime but left out: a history row names no
 * analysis (the analysis names its history), and nothing listens to it. The
 * sync writes it right after the analysis row on every tick, so a listener on
 * `analyses` hears the same moment (#205).
 */
const analysisColumn = {
  analyses: 'id',
  jobs: 'analysis_id',
  analysis_outputs: 'analysis_id',
} as const satisfies {
  [Table in 'analyses' | 'jobs' | 'analysis_outputs']: keyof Database['galaxy']['Tables'][Table]['Row']
}

/** A table `useSupabaseRealtime` listens to. */
type RealtimeTable = keyof typeof analysisColumn

/** Which rows of the table to listen to. */
interface SupabaseRealtimeOptions {
  /**
   * The analysis whose rows to hear: its own row in `analyses`, its rows in
   * `jobs` and `analysis_outputs`. Left out, the whole table.
   */
  analysisId?: number
}

/**
 * Runs `eventHandler` when a row of a `galaxy` table changes, for as long as
 * the calling component is mounted.
 *
 * This composable refreshes displayed Supabase rows only and must not trigger
 * Galaxy sync state mutations. The `galaxy:sync-analyses` scheduled task is the
 * sole owner of sync-state changes.
 *
 * Given an `analysisId`, the listener hears that analysis's rows only. The
 * channel is named `galaxy:<table>:<analysisId>`, and `galaxy:<table>` without
 * one. Callers with the same table and analysis share one channel: each change
 * runs every handler registered on it, and the channel is removed when its last
 * caller unmounts. The name is built here, from the same id as the filter, so
 * one name always goes with one table and one filter (#189): the first caller
 * sets the channel's listener, and a later one adds only its handler.
 *
 * The id is an analysis id, never a free key, because the filter needs to know
 * which column to match (`analysisColumn`).
 *
 * A filtered listener on `jobs` or `analysis_outputs` never hears a delete. Row
 * level security is on, so Supabase sends a deleted row's primary key alone,
 * and a filter on another column drops the event. Those rows are deleted only
 * with their analysis, which a listener on `analyses` does hear (#205).
 *
 * Without an `analysisId` the listener hears the inserts and updates of the
 * rows the user may see, and the deletes of every user's rows, primary key
 * only: Supabase applies no row level security to a delete.
 *
 * @param table - The `galaxy` table to listen to.
 * @param eventHandler - Called on every insert, update or delete heard.
 * @param options - Which rows of the table to hear.
 * @param options.analysisId - The analysis whose rows to hear; left out, the whole table.
 */
export function useSupabaseRealtime(
  table: RealtimeTable,
  eventHandler: () => void,
  { analysisId }: SupabaseRealtimeOptions = {},
) {
  const supabase = useSupabaseClient<Database>()
  const channelName = analysisId === undefined ? `galaxy:${table}` : `galaxy:${table}:${analysisId}`
  const filter = analysisId === undefined ? undefined : `${analysisColumn[table]}=eq.${analysisId}`

  function subscribe() {
    // Initialize the channel if it doesn't exist
    if (!channels[channelName]) {
      const channel = supabase.channel(channelName)
      channels[channelName] = {
        channel,
        count: 0,
        eventHandlers: [],
      }
      log.info({
        action: 'realtime:subscribe',
        message: 'subscribing to Supabase realtime channel',
        tag: 'useSupabaseRealtime',
        channelName,
        tableName: table,
        filter,
      })
      channel
        .on(
          'postgres_changes',
          {
            event: '*',
            schema: 'galaxy',
            table,
            ...(filter === undefined ? {} : { filter }),
          },
          () => {
            channels[channelName]?.eventHandlers.forEach(handler => handler())
          },
        )
        .subscribe()
    }
    const channelData = channels[channelName]
    channelData.count++
    // Add the event handler to the channel only if not already registered
    if (!channelData.eventHandlers.includes(eventHandler)) {
      channelData.eventHandlers.push(eventHandler)
    }
  }

  function unsubscribe() {
    log.info({
      action: 'realtime:unsubscribe',
      message: 'unsubscribing from Supabase realtime channel',
      tag: 'useSupabaseRealtime',
      channelName,
    })
    const channelData = channels[channelName]
    if (!channelData) {
      return
    }
    channelData.count--
    channelData.eventHandlers = channelData.eventHandlers.filter(h => h !== eventHandler)
    if (channelData.count <= 0) {
      supabase.removeChannel(channelData.channel)
      delete channels[channelName]
    }
  }
  onMounted(() => {
    subscribe()
  })

  onUnmounted(() => {
    unsubscribe()
  })
}
