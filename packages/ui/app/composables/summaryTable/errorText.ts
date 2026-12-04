/**
 * The message of `cause`, with the query string taken off every URL in it. A
 * failed range read names the signed URL it read, token included, and the
 * message is both logged and shown to the reader.
 */
export function errorText(cause: unknown): string {
  const message = cause instanceof Error ? cause.message : String(cause)
  return message.replace(/(\bhttps?:\/\/[^\s?#'"`]+)\?[^\s'"`]*/g, '$1?[redacted]')
}
