import { describeVersionActionFailure } from './versionActionFailure'

/**
 * What an administrator is told when deleting a version was refused.
 */
export interface DeleteVersionFailure {
  readonly title: string
  readonly description: string
}

/**
 * Turn the failure `DELETE /api/db/workflows/:id` rejected with into words
 * for the administrator, read in the confirmation dialog (#72).
 *
 * The refusal that matters here is the 409: the version has analyses, and the
 * server's sentence already points at retiring, so it is shown as written.
 * Every other 4xx that comes with words is shown as written too (a version
 * that no longer exists, 404).
 *
 * The rest of the refusal is read through the shared reader
 * (`describeVersionActionFailure`, #78), which says why the statuses whose
 * words would mislead get their own wording and why the HTTP reason phrase
 * is never read (#63).
 */
export function describeDeleteVersionFailure(error: unknown): DeleteVersionFailure {
  return describeVersionActionFailure(error, {
    act: 'delete this version',
    permission: 'delete versions',
    refusedTitle: 'Version not deleted',
    unexplained: { title: 'Version not deleted', description: 'Something went wrong on our side. Please try again.' },
  })
}
