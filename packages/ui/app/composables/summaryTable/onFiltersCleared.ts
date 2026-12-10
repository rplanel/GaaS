import type { SelectionClause } from '@uwdata/mosaic-core'
import { Selection } from '@uwdata/mosaic-core'

/**
 * Call `cleared` each time `selection.reset()` clears every filter of
 * `selection`, as "Clear filters" does, and not when
 * `selection.reset(clauses)` takes out some of them. Answers the function
 * that stops it.
 *
 * `Selection.reset()` resets the source of each clause the selection holds,
 * so a filter on its way, with no clause yet, is not told. Mosaic relays
 * every update and reset to the selections that include the one changed: a
 * selection including `selection` hears them all. Which clauses a reset takes
 * out cannot tell the two apart (a sibling taking out the one filter there
 * is takes out all of them), but the array it relays can: `reset()` relays
 * the very array `selection` held its clauses in.
 */
export function onFiltersCleared(selection: Selection, cleared: () => void): () => void {
  const listener = new ResetListener(selection, cleared)
  // Mosaic has no call to stop including a selection.
  return () => selection._relay.delete(listener)
}

class ResetListener extends Selection {
  /** The array the selection listened to holds its clauses in. */
  private resolved: SelectionClause[]

  constructor(private readonly upstream: Selection, private readonly cleared: () => void) {
    super(upstream.resolver, [upstream])
    this.resolved = upstream._resolved
  }

  // Relayed after the selection listened to has changed its array: nothing
  // is filtered by this one.
  override update(): this {
    this.resolved = this.upstream._resolved
    return this
  }

  override reset(clauses?: SelectionClause[]): this {
    const all = clauses === this.resolved
    this.resolved = this.upstream._resolved
    if (all)
      this.cleared()
    return this
  }
}
