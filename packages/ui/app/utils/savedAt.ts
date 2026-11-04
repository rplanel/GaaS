/**
 * When something was saved, as the admin pages read it: the day, the month
 * and the time, no year — "Nov 4, 14:30".
 *
 * One wording for every moment an administrator reads (#78), so the stored
 * workflow's create time the admin page lists and the revision's save time
 * the publish dialog lists cannot start reading differently. Galaxy declares
 * the one a `Date` and the other a string; both are read as they arrive.
 */
export function savedAt(when: string | number | Date): string {
  return new Date(when).toLocaleString('en-US', {
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  })
}
