/**
 * Which of Galaxy's refusals of a tool the recorder writes down (#109).
 *
 * Apart from `record-workflow-fixtures.mts`, which runs on import, so that
 * `pnpm test:scripts` can reach the decision: nothing else runs it, and a
 * re-recording is the only moment it is exercised against Galaxy.
 */

/** A non-2xx answer, carrying its status so a caller can tell a 404 from the rest. */
export class GalaxyRefused extends Error {
  status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

/**
 * A tool Galaxy answered 404 for, as `manifest.json` records it under
 * `<toolId>@<version>`: Galaxy holds no version of the tool, so there is no
 * definition to write.
 */
export interface RefusedTool {
  askedVersion: string
  status: 404
}

/**
 * The record for a tool fetch that failed with `error`, or `error` rethrown.
 *
 * A 404 is Galaxy holding no version of the tool at all, which is a fact
 * about this Galaxy and the one answer the description endpoint reads as
 * `not_installed`. It is recorded rather than fatal, so a revision whose
 * tools are not all installed can be recorded. Anything else — a 503, a
 * network error — says nothing about the tool, and a fixture that froze it
 * would replay a passing outage as `not_installed`, so it still stops the
 * recording.
 */
export function refusedToolOrThrow(error: unknown, askedVersion: string): RefusedTool {
  if (error instanceof GalaxyRefused && error.status === 404) {
    return { askedVersion, status: 404 }
  }
  throw error
}
