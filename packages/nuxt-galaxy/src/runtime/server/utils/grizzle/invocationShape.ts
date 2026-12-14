import * as bt from 'blendtype'

/**
 * Whether what Galaxy answered reads as an invocation.
 *
 * Galaxy behind maintenance, a proxy or an error page can answer the request
 * with something else — an HTML page above all — which ofetch hands over
 * parsed, and which a cast to `GalaxyInvocation` once accepted wholesale.
 * The sync then read `undefined` off `state` and `steps` and wrote the page
 * into `analyses.invocation`, where every later sync of that analysis
 * stumbled on it (#260); the start wrote it there itself, on the fresh row
 * (#261). An answer that does not carry a `state` Galaxy sends and a `steps`
 * array is refused before anything is read or written.
 *
 * Both reads carry `steps`, with or without `step_details`: Galaxy serves the
 * `element` view by default, on 22.05 and 26.1, and that view always sets
 * it — empty right after the invoke, before the steps are scheduled.
 * Measured on galaxy.pasteur.fr (26.1.2) on 2026-12-14: ten invocations read
 * without `step_details` each answered a known `state` and a `steps` array.
 */
export function isGalaxyInvocation(value: unknown): value is bt.GalaxyInvocation {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false
  }
  const { state, steps } = value as { state?: unknown, steps?: unknown }
  return typeof state === 'string'
    && (bt.InvocationStates as readonly string[]).includes(state)
    && Array.isArray(steps)
}

/**
 * A bounded, one-line piece of a value for a failure's message: whitespace
 * collapsed, cut at `max` characters, ended on the ellipsis when cut —
 * enough to recognise what came back, short enough for a log line, and
 * never the whole body (LOGGING-SPEC: short sanitized strings).
 */
function boundedSnippet(value: string, max: number): string {
  const collapsed = value.replace(/\s+/g, ' ').trim()
  return collapsed.length > max ? `${collapsed.slice(0, max)}…` : collapsed
}

/**
 * What an answer that is not an invocation was, for the failure's message:
 * the kind, and for a text body a bounded one-line snippet — enough to
 * recognise a maintenance page, short enough for a log line, and never the
 * whole body (LOGGING-SPEC: short sanitized strings).
 */
export function describeNotAnInvocation(value: unknown): string {
  if (typeof value === 'string') {
    return `a text body of ${value.length} characters: "${boundedSnippet(value, 100)}"`
  }
  if (value === null) {
    return 'null'
  }
  if (Array.isArray(value)) {
    return `an array of ${value.length} elements`
  }
  if (typeof value === 'object') {
    const { state, steps } = value as { state?: unknown, steps?: unknown }
    const stateDesc = state === undefined
      ? 'none'
      : typeof state === 'string' ? `"${boundedSnippet(state, 40)}"` : `a ${typeof state}`
    const stepsDesc = steps === undefined ? 'none' : Array.isArray(steps) ? 'an array' : `a ${typeof steps}`
    return `an object whose state is ${stateDesc} and whose steps are ${stepsDesc}`
  }
  return `a ${typeof value}`
}
