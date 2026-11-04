import { describeVersionActionFailure } from './versionActionFailure'

/**
 * What an administrator is told when retiring a version, or making it active
 * again, was refused.
 */
export interface ActiveSwitchFailure {
  readonly title: string
  readonly description: string
}

/** What was attempted, in the glossary's words, for the title and the copy. */
function attempt(active: boolean) {
  return active
    ? { title: 'Version not made active again', act: 'make this version active again' }
    : { title: 'Version not retired', act: 'retire this version' }
}

/**
 * Turn the failure `PATCH /api/db/workflows/:id` rejected with into words for
 * the administrator, read in a toast beside the Active switch (#71).
 *
 * Every refusal the endpoint answers with a sentence names something the
 * administrator can read as is: a version that no longer exists (404), a body
 * the switch could not have sent (400). The permission is one and the same
 * for both directions of the switch — retiring — so the 403 names that
 * whichever way the switch was flipped.
 *
 * The rest of the refusal is read through the shared reader
 * (`describeVersionActionFailure`, #78), which says why the statuses whose
 * words would mislead get their own wording and why the HTTP reason phrase
 * is never read (#63).
 */
export function describeActiveSwitchFailure(error: unknown, active: boolean): ActiveSwitchFailure {
  const { title, act } = attempt(active)
  return describeVersionActionFailure(error, {
    act,
    permission: 'retire versions',
    refusedTitle: title,
    unexplained: { title, description: 'Something went wrong on our side. Please try again.' },
  })
}
