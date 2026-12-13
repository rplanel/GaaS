import type { Coordinator } from '@uwdata/mosaic-core'
import type { FilterExpr, Query } from '@uwdata/mosaic-sql'
import { MosaicClient, QueryError } from '@uwdata/mosaic-core'
import { ref } from 'vue'

/**
 * A column summary's Mosaic client, which queries only while its summary is
 * drawn and its header in view (#305), and is destroyed with its table.
 *
 * A paused client answers no filter change: Mosaic keeps its request and
 * sends it once the client is enabled again. Until that answer is drawn,
 * the summary shows the filters of before, and says it is redrawing.
 */
export abstract class SummaryClient extends MosaicClient {
  destroyed = false

  /** Whether a filter changed while the summary was paused, and its answer is not drawn yet. */
  readonly redrawing = ref(false)

  /** Whether the summary is drawn: a hidden column's is not. */
  #drawn = true
  /** Whether the summary's header is in view, as last told. */
  #inView = true

  /** The summary's counts, of the rows `filter` leaves. */
  abstract override query(filter?: FilterExpr | null): Query

  // Mosaic calls it for every filter change, and keeps it while paused.
  override requestQuery(query?: Query) {
    if (!this.enabled && !this.destroyed)
      this.redrawing.value = true
    // Mosaic's own default reads no filter at all when the newest is the
    // summary's: it skips the change rather than querying while in view, but
    // resumed, the summary must read the other columns' filters (!312 R1).
    if (!query && this.enabled)
      return super.requestQuery(this.query(this.filterBy?.predicate(this, true)))
    return super.requestQuery(query)
  }

  /** Stop answering filter changes while the summary is not drawn; its own filter stays. */
  pause() {
    this.#drawn = false
    this.#apply()
  }

  /** The summary is drawn again: it answers filter changes while its header is in view. */
  resume() {
    this.#drawn = true
    this.#apply()
  }

  /** Say whether the summary's header is in view: out of it, it answers no filter change. */
  showInView(inView: boolean) {
    this.#inView = inView
    this.#apply()
  }

  /** Enable the client while the summary is drawn and in view, reading at once a filter change that came while it was not. */
  #apply() {
    const enabled = this.#drawn && this.#inView
    if (this.destroyed || this.enabled === enabled)
      return
    // Enabled, it sends the request kept while paused, whose answer
    // `pending` is then.
    this.enabled = enabled
    if (enabled && this.redrawing.value)
      this.#settle()
  }

  /**
   * Clear `redrawing` once the latest query has answered: a later one sent
   * meanwhile is waited for in turn. Paused again first, the summary is not
   * current, and it waits again once enabled.
   */
  #settle() {
    const pending = this.pending
    void pending.then(() => {
      if (!this.enabled)
        return
      if (this.pending !== pending)
        return this.#settle()
      this.redrawing.value = false
    })
  }

  override destroy() {
    this.destroyed = true
    super.destroy()
  }
}

/**
 * Whether `cause` is the failure of a query Mosaic sent to a table it
 * pre-aggregated. Mosaic logs it and sends the client's own query in its
 * place, so it is no failure of the client's.
 */
export function isRetriedByMosaic(coordinator: Coordinator, cause: Error) {
  return cause instanceof QueryError && cause.sql.includes(`FROM "${coordinator.preaggregator.schema}".`)
}
