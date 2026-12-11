import type { GalaxyEventStreamItem } from 'blendtype'
import type { GalaxyEventsState } from './galaxyEventsState'
import { GalaxyFetch } from 'blendtype'
import { Effect, Predicate, Stream } from 'effect'

/**
 * **Galaxy events** wake the sync (#309, ADR 0012): the server holds one
 * connection to Galaxy's event stream, and each `history_update` naming the
 * history of an analysis whose last sync succeeded becomes a **Sync request**
 * on it. The sync does the reading, as before; an event only brings it
 * forward. Reconnecting after a drop is #310: a connection that drops here
 * stays down, logged, until the server restarts.
 */

/** The shortest gap between two wake-ups events give the sync task. */
export const GALAXY_EVENT_WAKE_INTERVAL_MS = 1000

/**
 * A wake-up for the sync task that fires at most once every
 * `minIntervalMs`, however many events ask for one: the requests are on the
 * rows, so one run takes up every request made before its page query.
 *
 * `schedule` is `scheduleTaskWake` (taskRunRegistry), which holds the
 * wake-up until no run is in flight, since Nitro folds a `runTask` into the
 * run in flight, whose page query may predate the request. A wake-up asked
 * for while one is still to fire is that one; it answers false once the
 * server is closing, and then nothing waits on it.
 */
export function createSyncWaker(options: {
  schedule: (delayMs: number, wake: () => Promise<unknown> | void) => boolean
  wake: () => Promise<unknown> | void
  now: () => number
  minIntervalMs?: number
}): () => void {
  const minIntervalMs = options.minIntervalMs ?? GALAXY_EVENT_WAKE_INTERVAL_MS
  let pending = false
  let lastFiredAt = Number.NEGATIVE_INFINITY
  return () => {
    if (pending) {
      return
    }
    const delayMs = Math.max(0, lastFiredAt + minIntervalMs - options.now())
    pending = options.schedule(delayMs, () => {
      pending = false
      lastFiredAt = options.now()
      return options.wake()
    })
  }
}

/**
 * Whether Galaxy offers its events: `GET /api/configuration` reports
 * `enable_sse_updates: true` (Galaxy 26.1 and later, when its admin set it).
 * A Galaxy before 26.1 does not report the key, which reads as not offered.
 */
export const galaxyOffersEvents: Effect.Effect<boolean, unknown, GalaxyFetch> = Effect.gen(function* () {
  const fetchApi = yield* GalaxyFetch
  // Keeps the failure itself, so the reason logged is Galaxy's (refused,
  // unreachable, 401…), not Effect's generic message (R1 of !301).
  const configuration = yield* Effect.tryPromise({
    try: signal => fetchApi<unknown>('api/configuration', { method: 'GET', signal }),
    catch: error => error,
  })
  return Predicate.hasProperty(configuration, 'enable_sse_updates') && configuration.enable_sse_updates === true
})

/** The message of whatever a failure holds, never its stack or its request. */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Follows Galaxy's events for as long as the connection lasts: answers each
 * `history_update` with `requestSync` for its histories, and wakes the sync
 * task when that made any request. Never fails: a request that cannot be
 * written is logged and the connection kept, and the connection's end is
 * logged with its reason.
 *
 * - `offered`: whether Galaxy offers its events. When it does not, or it
 *   cannot be read, no connection is opened and the status stays `off`.
 * - `events`: the stream (blendtype's `streamGalaxyEventsEffect`), opened
 *   only when Galaxy offers it.
 * - `requestSync`: sets a Sync request on the analyses of the histories
 *   named, those whose last sync succeeded, and answers how many it set.
 * - `wake`: wakes the sync task (a {@link createSyncWaker}).
 */
export function followGalaxyEvents<EO, E, ER, RO, R, RR>(options: {
  offered: Effect.Effect<boolean, EO, RO>
  events: Stream.Stream<GalaxyEventStreamItem, E, R>
  requestSync: (galaxyHistoryIds: ReadonlyArray<string>) => Effect.Effect<number, ER, RR>
  wake: () => void
  state: GalaxyEventsState
}): Effect.Effect<void, never, RO | R | RR> {
  const { state } = options

  const onItem = (item: GalaxyEventStreamItem): Effect.Effect<void, never, RR> => {
    switch (item._tag) {
      case 'Ready':
        return Effect.sync(() => {
          state.status = 'connected'
        }).pipe(Effect.andThen(Effect.logInfo('galaxy events connected')))
      case 'HistoryUpdate':
        return options.requestSync(item.historyIds).pipe(
          Effect.tap(count => Effect.sync(() => {
            if (count > 0) {
              state.countRequests(count)
              options.wake()
            }
          })),
          Effect.asVoid,
          Effect.catch(error => Effect.logError('galaxy event sync request failed').pipe(
            Effect.annotateLogs({ historyIds: [...item.historyIds], errorMessage: messageOf(error) }),
          )),
        )
      default:
        return Effect.void
    }
  }

  const disconnected = (level: 'Info' | 'Warn', reason: string) =>
    (level === 'Info' ? Effect.logInfo : Effect.logWarning)('galaxy events disconnected').pipe(
      Effect.annotateLogs({ reason }),
    )

  return Effect.gen(function* () {
    const offered = yield* options.offered.pipe(
      Effect.map(isOffered => isOffered
        ? null
        : { level: 'Info' as const, reason: 'Galaxy does not offer them (enable_sse_updates is not set)' }),
      Effect.catch(error => Effect.succeed({
        level: 'Warn' as const,
        reason: `Galaxy's configuration could not be read: ${messageOf(error)}`,
      })),
    )
    if (offered !== null) {
      state.status = 'off'
      return yield* (offered.level === 'Info' ? Effect.logInfo : Effect.logWarning)('galaxy events off').pipe(
        Effect.annotateLogs({ reason: offered.reason }),
      )
    }

    yield* options.events.pipe(
      Stream.runForEach(onItem),
      Effect.onInterrupt(() => Effect.sync(() => {
        state.status = 'off'
      }).pipe(Effect.andThen(disconnected('Info', 'the server is closing')))),
      Effect.matchEffect({
        onFailure: error => Effect.sync(() => {
          state.status = 'down'
        }).pipe(Effect.andThen(disconnected('Warn', messageOf(error)))),
        onSuccess: () => Effect.sync(() => {
          state.status = 'down'
        }).pipe(Effect.andThen(disconnected('Warn', 'Galaxy closed the stream'))),
      }),
    )
  })
}
