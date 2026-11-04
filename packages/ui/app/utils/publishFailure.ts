import { describeVersionActionFailure } from './versionActionFailure'

/**
 * What an administrator is told when publishing a version was refused.
 */
export interface PublishFailure {
  readonly title: string
  readonly description: string
}

/**
 * A publish that failed without the server saying anything the administrator
 * can act on: a 500, a status with no words of its own, or no status at all.
 */
export const unexplainedPublishFailure: PublishFailure = {
  title: 'Could not publish the version',
  description: 'Something went wrong on our side. Please try again.',
}

/**
 * Turn the failure `POST /api/db/workflows` rejected with into words for the
 * administrator, read in the publish dialog.
 *
 * Every refusal the endpoint answers names what the administrator can change
 * in the dialog: a name or a label that cannot name a results view directory
 * (400), a label already used for the name, a revision already published or a
 * name that differs from the lineage (409, ADR 0004). Publishing is also the
 * one version act that reaches Galaxy before the database, so a Galaxy that
 * is down is refused before anything else happens — and is read as that
 * rather than as this server's own failure.
 *
 * The rest of the refusal is read through the shared reader
 * (`describeVersionActionFailure`, #78), which says why the statuses whose
 * words would mislead get their own wording and why the HTTP reason phrase
 * is never read (#63).
 */
export function describePublishFailure(error: unknown): PublishFailure {
  return describeVersionActionFailure(error, {
    act: 'publish this version',
    permission: 'publish versions',
    refusedTitle: 'Version not published',
    unexplained: unexplainedPublishFailure,
    galaxyUnavailable: {
      title: 'Galaxy is unavailable right now',
      description: 'Nothing was published. Try again in a few minutes.',
    },
  })
}
