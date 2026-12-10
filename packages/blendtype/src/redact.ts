import { Cause } from 'effect'

/**
 * What stands in for a secret taken out of a text.
 */
const REDACTED = '[redacted]'

/**
 * A query value shorter than this is left in place. A credential is long; a
 * short value (`download=1`) is not one, and replacing every `1` in a message
 * would leave nothing readable.
 */
const MIN_SECRET_LENGTH = 8

/**
 * How deep `withoutUrl` follows a cause chain before it stops copying.
 */
const MAX_CAUSE_DEPTH = 10

/**
 * The parts of `url` that are a credential: its query values (a signed URL's
 * `token`) and a password in its user info, each as the URL writes it,
 * decoded, and percent-encoded. A URL that does not parse is taken whole,
 * since which part of it is secret cannot be told.
 */
function secretsOf(url: string): string[] {
  let parsed: URL
  try {
    parsed = new URL(url)
  }
  catch {
    // the floor holds here too: an empty or one-letter "URL" taken whole
    // would replace every character, or every such letter, of the text
    return url.length >= MIN_SECRET_LENGTH ? [url] : []
  }
  const written = parsed.search
    .slice(1)
    .split('&')
    .map(pair => pair.slice(pair.indexOf('=') + 1))
  const values = [...written, ...parsed.searchParams.values()]
  if (parsed.password)
    values.push(parsed.password, decodedOrAsWritten(parsed.password))
  const secrets = values
    .filter(value => value.length >= MIN_SECRET_LENGTH)
    .flatMap(value => [value, encodeURIComponent(value)])
  // longest first, so a secret that contains another goes whole
  return [...new Set(secrets)].sort((a, b) => b.length - a.length)
}

/**
 * `value` percent-decoded, or as written when it does not decode: `new URL`
 * keeps a malformed `%` sequence, and a redaction must never throw, since it
 * runs inside the error mappers of the calls it protects.
 */
function decodedOrAsWritten(value: string): string {
  try {
    return decodeURIComponent(value)
  }
  catch {
    return value
  }
}

/**
 * `text` with the credentials `url` carries taken out: each query value and
 * any password, raw or percent-encoded. The rest of the URL is left, so a
 * message that quotes it still says which object it names.
 *
 * For a URL whose query string is an access token, such as a storage signed
 * URL: no log may hold one (`docs/LOGGING-SPEC.md`, "Do not put secrets into
 * wide events").
 */
export function redactUrl(text: string, url: string): string {
  return secretsOf(url).reduce((redacted, secret) => redacted.replaceAll(secret, REDACTED), text)
}

/**
 * `error` rebuilt as a plain `Error` with the credentials `url` carries taken
 * out (see {@link redactUrl}), for an error raised by a request to that URL,
 * or one that sent it on.
 *
 * The copy keeps what a log renders of an error — its name, its message, its
 * stack and its cause chain, each redacted — and the status
 * `extractStatusCode` reads. Every other field is left behind: a fetch error
 * also keeps the request it sent (`options.body`) and the body it got back
 * (`data`), and either can hold the URL. A thrown value that is not an error
 * becomes one, from its string form.
 *
 * A `TimeoutError` is returned as it is: it says only how long a call waited,
 * and a caller tells a timed-out call by its type.
 */
export function withoutUrl(error: unknown, url: string): Error {
  return copyWithout(error, text => redactUrl(text, url), new Set(), 0)
}

/**
 * `error` rebuilt as a plain `Error` that keeps what a log renders — its name,
 * its message, its stack, its cause chain and its status, as
 * {@link withoutUrl} keeps them — and leaves the request it sent behind. A
 * fetch error keeps that request's options, and their headers carry the
 * `x-api-key` Galaxy was called with; a call with nothing to redact from a
 * URL still has those to drop.
 */
export function withoutRequest(error: unknown): Error {
  return copyWithout(error, text => text, new Set(), 0)
}

/**
 * `value` as text, for a field a log renders. An error's fields are not
 * always strings — a host's fetch, or an error built with `message:
 * undefined`, can leave one null — and `String()` itself throws on a value
 * with no string form, so this never does (R10 on !268).
 */
function textOf(value: unknown): string {
  if (typeof value === 'string')
    return value
  try {
    return String(value)
  }
  catch {
    return '[value with no string form]'
  }
}

function copyWithout(error: unknown, redact: (text: string) => string, seen: Set<unknown>, depth: number): Error {
  if (Cause.isTimeoutError(error))
    return error
  if (!(error instanceof Error))
    return new Error(redact(textOf(error)))

  seen.add(error)
  const copy = new Error(redact(textOf(error.message)))
  copy.name = typeof error.name === 'string' ? redact(error.name) : 'Error'
  copy.stack = typeof error.stack === 'string' ? redact(error.stack) : undefined
  const { statusCode, status } = error as { statusCode?: unknown, status?: unknown }
  if (typeof statusCode === 'number')
    Object.assign(copy, { statusCode })
  if (typeof status === 'number')
    Object.assign(copy, { status })
  if (error.cause !== undefined && !seen.has(error.cause) && depth < MAX_CAUSE_DEPTH)
    copy.cause = copyWithout(error.cause, redact, seen, depth + 1)
  return copy
}
