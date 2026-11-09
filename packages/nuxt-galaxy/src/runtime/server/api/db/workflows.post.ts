import type { PublishVersionBody } from '../../utils/publishBody'
import { useRuntimeConfig } from '#imports'
import { toGalaxyServiceUnavailable } from 'blendtype'
import { Effect, Exit, Layer } from 'effect'
import { defineEventHandler, readBody } from 'h3'
import { Drizzle } from '../../utils/drizzle'
import { runGalaxyEffect } from '../../utils/evlog-effect'
import { useGalaxyLayer } from '../../utils/galaxy'
import { ServerSupabaseClaims, ServerSupabaseClient } from '../../utils/grizzle/supabase'
import { publishVersion } from '../../utils/grizzle/workflows'
import { toHttpError } from '../../utils/httpError'
import { readPublishVersionBody } from '../../utils/publishBody'

/**
 * Publish a version (ADR 0004): label one revision of a Galaxy stored
 * workflow for the web application, the one the body names or the latest
 * when it names none (#73). The admin page's publish dialog calls it,
 * but the dialog is not the only client, so what it accepts and refuses is
 * written down in the server docs rather than left to be read off the dialog.
 */
export default defineEventHandler<{ body: PublishVersionBody }>(
  async (event) => {
    // read and checked before any work is done, so a body nobody can act on
    // costs a round trip and nothing more. `readBody` throws on a body it
    // cannot parse, which is the same class of mistake and gets the same
    // answer, in this handler's words rather than h3's.
    const body = await readBody(event).catch(() => undefined)
    const version = readPublishVersionBody(body)

    const { public: { galaxy: { url } }, galaxy: { email } } = useRuntimeConfig()
    const finalLayer = Layer.mergeAll(
      ServerSupabaseClient.layer,
      ServerSupabaseClaims.layer,
      Drizzle.layer,
    )

    const result = await runGalaxyEffect(
      event,
      publishVersion(version, url, email, event).pipe(
        toGalaxyServiceUnavailable,
        Effect.provide(finalLayer),
        Effect.provide(useGalaxyLayer()),
        Effect.exit,
      ),
    )

    return Exit.match(result, {
      onFailure: cause => toHttpError(event, cause, 'publish version', {
        statuses: {
          // The request was well formed; what it asks for conflicts with a
          // version that exists, or with the lineage this stored workflow
          // already has. Each carries its own sentence, which the dialog
          // shows as written, since it names what the administrator can
          // change.
          VersionLabelTakenError: 409,
          RevisionAlreadyPublishedError: 409,
          WorkflowNameLockedError: 409,
          ConcurrentPublishError: 409,
          // The same shape (#75): the request was well formed and the caller
          // may publish, but Galaxy lacks a tool of the revision at its
          // pinned version, which the administrator changes by installing it
          // or choosing another revision. A 409 rather than a 422 or 400,
          // because every publish refusal the dialog shows as written is one,
          // and nothing in the body was wrong.
          WorkflowToolsMissingError: 409,
          // The body named a revision Galaxy has no such index for, or a
          // stored workflow Galaxy no longer has: what does not exist is
          // 404, as `analyses.post` answers a workflow id naming nothing,
          // with the sentence saying which. It used to fall to the 500.
          RevisionNotFoundError: 404,
        },
      }),
      onSuccess: value => value,
    })
  },
)
