import { useRuntimeConfig } from '#imports'
import { streamGalaxyEventsEffect } from 'blendtype'
import { Cause, Effect, Fiber, Layer } from 'effect'
import { defineNitroPlugin } from 'nitropack/runtime'
import { runTask } from 'nitropack/runtime/task'
import { Drizzle } from '../utils/drizzle'
import { withEvlogGlobalLogger } from '../utils/evlog-effect'
import { useGalaxyLayer } from '../utils/galaxy'
import { createSyncWaker, followGalaxyEvents, galaxyOffersEvents } from '../utils/galaxyEvents'
import { galaxyEventsState } from '../utils/galaxyEventsState'
import { requestSyncForGalaxyHistories, requestSyncForUnfinishedAnalyses } from '../utils/grizzle/analyses'
import { scheduleTaskWake } from '../utils/taskRunRegistry'

/**
 * Holds the server's one connection to Galaxy's event stream for its
 * lifetime (#309, ADR 0012), when the `galaxyEvents` module option is on
 * and Galaxy offers its events, and closes it when Nitro closes. GaaS runs
 * as one process, so nothing elects a holder. The connection is opened in
 * the background: the server does not wait for Galaxy to start, and the
 * connection is opened again after every drop (#310).
 */
export default defineNitroPlugin((nitroApp) => {
  if (import.meta.prerender) {
    return
  }

  const program = useRuntimeConfig().galaxy.events.enabled === false
    ? Effect.sync(() => {
        galaxyEventsState.status = 'off'
      }).pipe(Effect.andThen(Effect.logInfo('galaxy events off').pipe(
        Effect.annotateLogs({ reason: 'turned off by the galaxyEvents module option' }),
      )))
    : followGalaxyEvents({
        offered: galaxyOffersEvents,
        events: streamGalaxyEventsEffect(),
        requestSync: requestSyncForGalaxyHistories,
        // Each connect, since what Galaxy sent while disconnected is lost (#310)
        catchUp: requestSyncForUnfinishedAnalyses,
        // A payload naming no analysis takes up the stored requests alone,
        // not every running analysis: only the batch overdue by a tick, which
        // a woken run may have folded in, widens it (#308). A woken run that
        // crashes has already emitted its own event saying so.
        wake: createSyncWaker({
          schedule: scheduleTaskWake,
          wake: () => runTask('galaxy:sync-analyses', { payload: { analysisIds: [] } }).catch(() => {}),
          now: Date.now,
        }),
        state: galaxyEventsState,
      }).pipe(
        Effect.provide(Layer.mergeAll(useGalaxyLayer(), Drizzle.layer)),
        // A layer that cannot be built (an empty database URL) dies rather
        // than fails; the connection is then never opened, and says why.
        Effect.catchCause(cause => Effect.sync(() => {
          galaxyEventsState.status = 'off'
        }).pipe(Effect.andThen(Effect.logError('galaxy events off').pipe(
          Effect.annotateLogs({ reason: `the connection could not start: ${messageOfCause(cause)}` }),
        )))),
      )

  const fiber = Effect.runFork(withEvlogGlobalLogger(program))

  nitroApp.hooks.hook('close', async () => {
    await Effect.runPromise(Fiber.interrupt(fiber))
  })
})

/** The first error's message in a cause, never its stack. */
function messageOfCause(cause: Cause.Cause<unknown>): string {
  const error = Cause.squash(cause)
  return error instanceof Error ? error.message : String(error)
}
