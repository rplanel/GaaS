import type { GalaxyEventStreamItem } from 'blendtype'
import type { GalaxyEventsState } from './galaxyEventsState'
import { GalaxyFetch } from 'blendtype'
import { Clock, Data, Duration, Effect, Predicate, Stream } from 'effect'

/**
 * **Galaxy events** wake the sync (#309, ADR 0012): the server holds one
 * connection to Galaxy's event stream, and each `history_update` naming the
 * history of an analysis whose last sync succeeded becomes a **Sync request**
 * on it. The sync does the reading, as before; an event only brings it
 * forward. The connection is held for as long as the server runs (#310): it
 * is opened again after every drop, and each connect sets a Sync request on
 * every unfinished analysis, since Galaxy resends nothing it sent while
 * GaaS was disconnected.
 */

/** The shortest gap between two wake-ups events give the sync task. */
export const GALAXY_EVENT_WAKE_INTERVAL_MS = 1000

/**
 * How long a connection may carry nothing, not even Galaxy's keepalive
 * (sent every 30 s), before it is taken for dead and replaced.
 */
export const GALAXY_EVENTS_STALL_MS = 90_000

/**
 * The wait before opening the connection again after a drop or a failed
 * attempt: the first, doubled after each attempt, up to the last. Only a
 * connection that held {@link GALAXY_EVENTS_HELD_MS} brings it back to the
 * first.
 */
export const GALAXY_EVENTS_RECONNECT_FIRST_MS = 1000
export const GALAXY_EVENTS_RECONNECT_MAX_MS = 60_000

/**
 * How long a connection must stay up, from Galaxy registering it, before its
 * end brings the reconnect wait back to the first: one keepalive interval.
 * A Galaxy that registers each connection and drops it at once (a crash
 * loop, a broken pub/sub) is then reconnected to at the backoff's pace, not
 * every second, and so caught up with no faster (R1 of !302).
 */
export const GALAXY_EVENTS_HELD_MS = 30_000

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
 * An answer that is no configuration at all fails instead: a front end's
 * maintenance page served with status 200 while Galaxy restarts comes back
 * as a string, and must not turn the events off for good (R4 of !302).
 */
export const galaxyOffersEvents: Effect.Effect<boolean, unknown, GalaxyFetch> = Effect.gen(function* () {
  const fetchApi = yield* GalaxyFetch
  // Keeps the failure itself, so the reason logged is Galaxy's (refused,
  // unreachable, 401…), not Effect's generic message (R1 of !301).
  const configuration = yield* Effect.tryPromise({
    try: signal => fetchApi<unknown>('api/configuration', { method: 'GET', signal }),
    catch: error => error,
  })
  if (!Predicate.isObject(configuration) || Array.isArray(configuration)) {
    return yield* Effect.fail(new Error('Galaxy answered with something other than its configuration'))
  }
  return Predicate.hasProperty(configuration, 'enable_sse_updates') && configuration.enable_sse_updates === true
})

/** The message of whatever a failure holds, never its stack or its request. */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** A connection that carried nothing for {@link GALAXY_EVENTS_STALL_MS}. */
class GalaxyEventsStalled extends Data.TaggedError('GalaxyEventsStalled')<{
  readonly message: string
}> {}

/**
 * How one attempt ended: Galaxy does not offer its events, so nothing is
 * tried again, or the connection could not be opened or was lost, for
 * `reason`, and is opened again.
 */
type AttemptEnd
  = | { readonly _tag: 'Off' }
    | { readonly _tag: 'Down', readonly reason: string }

/**
 * Follows Galaxy's events for as long as the server runs: answers each
 * `history_update` with `requestSync` for its histories, and wakes the sync
 * task when that made any request. Never fails, and ends only when Galaxy
 * does not offer its events, or when interrupted (the server closing).
 *
 * Each attempt reads first whether Galaxy offers its events, so an admin who
 * turns them off is heard at the next reconnect. A connection that drops,
 * that Galaxy closes, that carries nothing for 90 s, or that cannot be
 * opened (the configuration unreadable included) is opened again, after 1 s
 * doubling up to 60 s; the wait starts again at 1 s after a connection that
 * held 30 s ({@link GALAXY_EVENTS_HELD_MS}) from Galaxy registering it, so a
 * Galaxy that drops every connection at once is not reconnected to every
 * second. Each connect runs `catchUp`, since what Galaxy sent while GaaS was
 * disconnected is lost: a flapping Galaxy is caught up with at the
 * backoff's pace.
 *
 * - `offered`: whether Galaxy offers its events, read on every attempt.
 * - `events`: the stream (blendtype's `streamGalaxyEventsEffect`), one
 *   connection per subscription.
 * - `requestSync`: sets a Sync request on the analyses of the histories
 *   named, those whose last sync succeeded, and answers how many it set.
 * - `catchUp`: sets a Sync request on every unfinished analysis whose last
 *   sync succeeded, and answers how many it set.
 * - `wake`: wakes the sync task (a {@link createSyncWaker}).
 */
export function followGalaxyEvents<EO, E, ER, RO, R, RR, EC, RC>(options: {
  offered: Effect.Effect<boolean, EO, RO>
  events: Stream.Stream<GalaxyEventStreamItem, E, R>
  requestSync: (galaxyHistoryIds: ReadonlyArray<string>) => Effect.Effect<number, ER, RR>
  catchUp: Effect.Effect<number, EC, RC>
  wake: () => void
  state: GalaxyEventsState
}): Effect.Effect<void, never, RO | R | RR | RC> {
  const { state } = options

  return Effect.suspend(() => {
    let retryInMs = GALAXY_EVENTS_RECONNECT_FIRST_MS
    /** When Galaxy registered the current attempt's connection, if it did. */
    let connectedAt: number | undefined

    /** Counts the requests made and wakes the sync task when there are any. */
    const requested = (count: number) => Effect.sync(() => {
      if (count > 0) {
        state.countRequests(count)
        options.wake()
      }
    })

    const connected = Clock.currentTimeMillis.pipe(
      Effect.flatMap(now => Effect.sync(() => {
        state.status = 'connected'
        connectedAt = now
      })),
      Effect.andThen(Effect.logInfo('galaxy events connected')),
      Effect.andThen(options.catchUp),
      Effect.flatMap(requested),
      // The same line as an event's, with no history ids: one failure, a
      // Sync request Galaxy events wanted that could not be written.
      Effect.catch(error => Effect.logError('galaxy event sync request failed').pipe(
        Effect.annotateLogs({ errorMessage: messageOf(error) }),
      )),
    )

    const onItem = (item: GalaxyEventStreamItem): Effect.Effect<void, never, RR | RC> => {
      switch (item._tag) {
        case 'Ready':
          return connected
        case 'HistoryUpdate':
          return options.requestSync(item.historyIds).pipe(
            Effect.flatMap(requested),
            Effect.catch(error => Effect.logError('galaxy event sync request failed').pipe(
              Effect.annotateLogs({ historyIds: [...item.historyIds], errorMessage: messageOf(error) }),
            )),
          )
        default:
          return Effect.void
      }
    }

    const attempt: Effect.Effect<AttemptEnd, never, RO | R | RR | RC> = Effect.gen(function* () {
      const offered = yield* options.offered.pipe(
        // The read has no timeout of its own: one Galaxy never answers would
        // hold the loop, down, with nothing logged.
        Effect.timeoutOrElse({
          duration: Duration.millis(GALAXY_EVENTS_STALL_MS),
          orElse: () => Effect.fail(new Error(`no answer in ${GALAXY_EVENTS_STALL_MS / 1000} s`)),
        }),
        Effect.map(isOffered => isOffered ? null : { _tag: 'Off' } as const),
        Effect.catch(error => Effect.succeed({
          _tag: 'Down',
          reason: `Galaxy's configuration could not be read: ${messageOf(error)}`,
        } as const)),
      )
      if (offered !== null) {
        return offered
      }
      return yield* options.events.pipe(
        // Timed per pull, so each item, keepalives included, restarts it.
        Stream.timeoutOrElse({
          duration: Duration.millis(GALAXY_EVENTS_STALL_MS),
          orElse: () => Stream.fail(new GalaxyEventsStalled({
            message: `the connection carried nothing, not even a keepalive, for ${GALAXY_EVENTS_STALL_MS / 1000} s`,
          })),
        }),
        Stream.runForEach(onItem),
        Effect.match({
          onFailure: (error): AttemptEnd => ({ _tag: 'Down', reason: messageOf(error) }),
          onSuccess: (): AttemptEnd => ({ _tag: 'Down', reason: 'Galaxy closed the stream' }),
        }),
      )
    })

    return Effect.gen(function* () {
      while (true) {
        connectedAt = undefined
        const end = yield* attempt
        if (end._tag === 'Off') {
          state.status = 'off'
          return yield* Effect.logInfo('galaxy events off').pipe(
            Effect.annotateLogs({ reason: 'Galaxy does not offer them (enable_sse_updates is not set)' }),
          )
        }
        state.status = 'down'
        const endedAt = yield* Clock.currentTimeMillis
        if (connectedAt !== undefined && endedAt - connectedAt >= GALAXY_EVENTS_HELD_MS) {
          retryInMs = GALAXY_EVENTS_RECONNECT_FIRST_MS
        }
        const waitMs = retryInMs
        retryInMs = Math.min(retryInMs * 2, GALAXY_EVENTS_RECONNECT_MAX_MS)
        yield* Effect.logWarning('galaxy events disconnected').pipe(
          Effect.annotateLogs({ reason: end.reason, retryInMs: waitMs }),
        )
        yield* Effect.sleep(Duration.millis(waitMs))
      }
    }).pipe(
      Effect.onInterrupt(() => Effect.sync(() => {
        state.status = 'off'
      }).pipe(Effect.andThen(Effect.logInfo('galaxy events disconnected').pipe(
        Effect.annotateLogs({ reason: 'the server is closing' }),
      )))),
    )
  })
}
