/**
 * What a number box says under itself when its value lies outside the range
 * the tool declares, or `undefined` when there is nothing to say: no value,
 * no bound, or a value within the bounds (which are themselves in range).
 *
 * The box never clamps (#244): Galaxy refuses a submitted value out of range
 * (`InRangeValidator`, run at invocation on both releases), so the value
 * stays what the revision saved or the reader typed, and this sentence says
 * ahead of the submission what Galaxy will answer. A bound Galaxy sends as
 * `null` is one the tool does not declare.
 */
export function describeOutOfRange(
  value: number | null,
  min: number | null | undefined,
  max: number | null | undefined,
): string | undefined {
  if (value === null || Number.isNaN(value))
    return undefined
  const hasMin = typeof min === 'number'
  const hasMax = typeof max === 'number'
  const below = hasMin && value < min
  const above = hasMax && value > max
  if (!below && !above)
    return undefined
  if (hasMin && hasMax)
    return `Must be between ${min} and ${max}`
  return hasMin ? `Must be at least ${min}` : `Must be at most ${max}`
}
