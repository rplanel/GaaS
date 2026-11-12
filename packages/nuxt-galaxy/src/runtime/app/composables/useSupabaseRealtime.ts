import type { RealtimeChannel } from '@supabase/supabase-js'
import type { MaybeRefOrGetter } from 'vue'
import type { Database } from '../../types/database'
import { onMounted, onUnmounted, toValue, useSupabaseClient, watch } from '#imports'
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
 * analysis (the analysis names its history), and nothing listens to it. On
 * each tick the sync writes the analysis row first, then the `jobs` and
 * `analysis_outputs` rows, which a listener tied to the analysis hears, then
 * the history row (#205; !213, R4). Once the analysis has ended, the
 * analysis row's synced mark follows the history row (#262), so the
 * analysis row's listener also hears the tick's end.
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
   *
   * A ref or a getter is followed: when its value changes while the caller is
   * mounted, the listener leaves its channel for the new analysis's, and while
   * its value is `undefined` it hears nothing (!213, R2).
   */
  analysisId?: MaybeRefOrGetter<number | undefined>
}

/** The channel a listener joins, and the rows it asks Supabase for. */
interface ChannelBinding {
  channelName: string
  filter: string | undefined
}

/**
 * The channel for a table and an analysis, or none: when the caller is tied to
 * an analysis not known yet, or to an id that names no analysis. A filter on
 * `NaN`, as `/analyses/abc` hands the page, matches no row, and Supabase may
 * refuse the channel (!213, R3).
 */
function bindingFor(table: RealtimeTable, analysisId: number | undefined, tied: boolean): ChannelBinding | undefined {
  if (!tied)
    return { channelName: `galaxy:${table}`, filter: undefined }
  if (analysisId === undefined)
    return undefined
  if (!Number.isInteger(analysisId) || analysisId <= 0) {
    log.warn({
      action: 'realtime:invalid_analysis_id',
      message: 'no realtime channel for an id that names no analysis',
      tag: 'useSupabaseRealtime',
      tableName: table,
      analysisId: String(analysisId),
    })
    return undefined
  }
  return { channelName: `galaxy:${table}:${analysisId}`, filter: `${analysisColumn[table]}=eq.${analysisId}` }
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
 * which column to match (`analysisColumn`). An id that is not a positive
 * integer names no analysis: the listener joins no channel and logs a warning.
 * A channel Supabase refuses or never answers is logged as an error.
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
 * @param options.analysisId - The analysis whose rows to hear, as a number, a ref or a getter; left out, the whole table.
 */
export function useSupabaseRealtime(
  table: RealtimeTable,
  eventHandler: () => void,
  { analysisId }: SupabaseRealtimeOptions = {},
) {
  const supabase = useSupabaseClient<Database>()
  const tied = analysisId !== undefined
  /** The channel this caller has joined, if any. */
  let joined: ChannelBinding | undefined
  let mounted = false

  /** Joins the channel the analysis id names now, leaving the one joined before. */
  function follow() {
    const next = bindingFor(table, toValue(analysisId), tied)
    if (next?.channelName === joined?.channelName)
      return
    if (joined)
      unsubscribe(joined)
    joined = next
    if (joined)
      subscribe(joined)
  }

  function subscribe({ channelName, filter }: ChannelBinding) {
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
        // Supabase answers a channel it cannot open here and nowhere else.
        .subscribe((status, error) => {
          if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') {
            log.error({
              action: 'realtime:subscribe_failed',
              message: 'Supabase did not open a realtime channel',
              tag: 'useSupabaseRealtime',
              channelName,
              tableName: table,
              filter,
              status,
              error: error?.message,
            })
          }
        })
    }
    const channelData = channels[channelName]
    channelData.count++
    // Add the event handler to the channel only if not already registered
    if (!channelData.eventHandlers.includes(eventHandler)) {
      channelData.eventHandlers.push(eventHandler)
    }
  }

  function unsubscribe({ channelName }: ChannelBinding) {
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
  if (tied) {
    watch(() => toValue(analysisId), () => {
      if (mounted)
        follow()
    })
  }

  onMounted(() => {
    mounted = true
    follow()
  })

  onUnmounted(() => {
    mounted = false
    if (joined)
      unsubscribe(joined)
    joined = undefined
  })
}
