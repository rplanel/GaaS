import type { BlendTypeConfig, BlendTypeLogger, GalaxyFetch, GalaxyServiceUnavailable, NoConfigError } from 'blendtype'
import type { EventHandlerRequest, H3Event } from 'h3'
import type { HandlerStatuses, TaggedFailure } from './httpError'
import { toGalaxyServiceUnavailable } from 'blendtype'
import { Effect, Exit } from 'effect'
import { runGalaxyEffect } from './evlog-effect'
import { useGalaxyLayer } from './galaxy'
import { toHttpError } from './httpError'

/**
 * Answer a request this server proxies to Galaxy: run the program under this
 * request's log, translate Galaxy being down into a 503, provide the Galaxy
 * layer, and fold the exit into an HTTP answer — the same envelope every
 * `/api/galaxy/*` handler ends in, in one place (#78) so that no handler can
 * forget the `toGalaxyServiceUnavailable` the shared statuses already promise
 * (`toHttpError` names the pair that forgot it, #40).
 *
 * `handler` names the endpoint in the 500 log, as in `toHttpError`.
 * `statuses` carries the tags only this endpoint can raise, typed against
 * the program's own error union; the shared ones are the helper's, not the
 * caller's to remap.
 *
 * The program arrives with every requirement but Galaxy's own provided:
 * anything else it needs — a database, the caller's Supabase client — the
 * handler provides before passing it, since only the handler knows which
 * layer that is.
 */
export async function answerGalaxyProxy<A, E extends TaggedFailure>(
  event: H3Event<EventHandlerRequest>,
  handler: string,
  program: Effect.Effect<A, E, BlendTypeLogger | BlendTypeConfig | GalaxyFetch>,
  options: {
    readonly statuses?: HandlerStatuses<E>
    readonly context?: Record<string, unknown>
  } = {},
): Promise<A> {
  const result = await runGalaxyEffect(event, program.pipe(
    toGalaxyServiceUnavailable,
    Effect.provide(useGalaxyLayer()),
    Effect.exit,
  ))

  return Exit.match(result, {
    // The Galaxy layer itself can fail (NoConfigError) and every Galaxy call
    // can answer 503, so the folded cause is wider than the program's own
    // error union — the caller's `statuses` stays typed against that alone,
    // the wider union is `toHttpError`'s to read.
    onFailure: cause => toHttpError<NoConfigError | GalaxyServiceUnavailable | E>(event, cause, handler, options),
    onSuccess: value => value,
  })
}
