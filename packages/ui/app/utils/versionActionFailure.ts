import { serverWordsOf, statusCodeOf } from '#imports'

/**
 * What an administrator is told when one of the three version actions —
 * publishing, retiring or deleting a version — was refused (#78). The three
 * readers are one refusal with the act's own words in it, so they read
 * through here, each naming its words: `publishFailure`,
 * `activeSwitchFailure` and `deleteVersionFailure` keep their names and
 * their tests.
 */
export interface VersionActionFailure {
  readonly title: string
  readonly description: string
}

/**
 * The act's words, for the refusal the act's request was answered with.
 */
export interface VersionActionWords {
  /** What was attempted, to end the 401's sentence: "publish this version". */
  readonly act: string
  /** Who is refused, for the 403's title: "publish versions". */
  readonly permission: string
  /** The title when the server named what the administrator can change. */
  readonly refusedTitle: string
  /** What nothing the administrator can act on reads as, for every other failure. */
  readonly unexplained: VersionActionFailure
  /** What Galaxy being unavailable reads as, when the act reaches Galaxy first. */
  readonly galaxyUnavailable?: VersionActionFailure
}

/**
 * Turn the failure a version action's request rejected with into words for
 * the administrator, in the act's words (#78).
 *
 * Every refusal the endpoints answer with a sentence names something the
 * administrator can read as is — a label already used, a revision already
 * published, a version with analyses — so every 4xx that comes with words
 * is shown as the server wrote it, and only the statuses whose message would
 * mislead, a bare "Unauthorized" or a database "Permission denied", get
 * their own wording. The words are the ones in the JSON body, read through
 * `serverWordsOf`; the rejection's own `statusMessage`, the HTTP reason
 * phrase, is never read (#63), so a 4xx with no words in the body falls to
 * the act's fixed copy.
 */
export function describeVersionActionFailure(error: unknown, words: VersionActionWords): VersionActionFailure {
  const statusCode = statusCodeOf(error)
  if (statusCode === 401) {
    return {
      title: 'Your session expired',
      description: `Sign in again to ${words.act}.`,
    }
  }
  if (statusCode === 403) {
    return {
      title: `You are not allowed to ${words.permission}`,
      description: 'Ask an administrator for the permission.',
    }
  }
  if (words.galaxyUnavailable !== undefined && statusCode === 503) {
    return words.galaxyUnavailable
  }
  const serverWords = serverWordsOf(error)
  if (statusCode !== undefined && statusCode >= 400 && statusCode < 500 && serverWords !== undefined) {
    return { title: words.refusedTitle, description: serverWords }
  }
  return words.unexplained
}
