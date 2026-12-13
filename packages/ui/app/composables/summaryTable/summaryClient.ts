import type { Coordinator, Selection } from '@uwdata/mosaic-core'
import type { FilterExpr, Query } from '@uwdata/mosaic-sql'
import type { Ref } from 'vue'
import { MosaicClient, QueryError } from '@uwdata/mosaic-core'
import { log } from 'evlog/client'
import { computed, readonly, ref } from 'vue'
import { errorText } from './errorText'

/** The part of a Mosaic query result, a Flechette table, read by a summary table. */
export interface FlechetteTable {
  toArray: () => Record<string, unknown>[]
}

/** What a column summary's table asks of it, whichever its kind. */
export interface SummaryConnection {
  /**
   * Whether the filters changed while the summary was paused, and it has
   * not drawn what they leave yet: its filtered layer is of before.
   */
  redrawing: Readonly<Ref<boolean>>
  /** Why the summary's total, or the rows the filters leave, could not be read. */
  error: Readonly<Ref<Error | undefined>>
  /** Stop querying while the summary is not drawn; its filter stays. */
  pause: () => void
  /** Query again once the summary is drawn, reading what changed while it was not. */
  resume: () => void
  /** Say whether its header is in view: out of it, it sends no query (#305). */
  showInView: (inView: boolean) => void
  destroy: () => void
}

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

  // A failed read of the total leaves nothing to count, so the queries after
  // it succeed with nothing: only a query's error is cleared by the next answer.
  readonly #totalError = ref<Error>()
  readonly #filteredError = ref<Error>()
  readonly error = computed(() => this.#totalError.value ?? this.#filteredError.value)

  /**
   * `page`: the page's Coordinator, which the client is connected to by its
   * maker. `logged`: what a failure of the summary is logged as.
   */
  constructor(selection: Selection, private readonly page: Coordinator, private readonly logged: { action: string, tag: string, table: string, column: string }) {
    super(selection)
  }

  /** Read the column's total, once: what the summary draws in grey. */
  protected abstract readTotal(): Promise<void>

  /** The summary's counts, of the rows `filter` leaves. */
  abstract override query(filter?: FilterExpr | null): Query

  /** Draw the counts `query` asked for. */
  protected abstract draw(data: FlechetteTable): void

  // Mosaic does not catch a failed `prepare()`. One that fails after the
  // table is gone, its summary unmounted, has nothing to tell anyone.
  override async prepare() {
    try {
      await this.readTotal()
    }
    catch (cause) {
      if (!this.destroyed)
        this.#fail(this.#totalError, cause as Error)
    }
  }

  override queryResult(data: unknown) {
    this.draw(data as FlechetteTable)
    this.#filteredError.value = undefined
    return this
  }

  // A failed pre-aggregated query is followed by the standard one.
  override queryError(cause: Error) {
    if (!isRetriedByMosaic(this.page, cause))
      this.#fail(this.#filteredError, cause)
    return this
  }

  #fail(into: Ref<Error | undefined>, cause: Error) {
    const message = errorText(cause)
    into.value = new Error(message)
    log.error({ ...this.logged, error: message })
  }

  /** The summary's connection to its table, less what its kind adds. */
  connection(): Omit<SummaryConnection, 'destroy'> {
    return {
      redrawing: readonly(this.redrawing),
      error: this.error,
      pause: () => this.pause(),
      resume: () => this.resume(),
      showInView: inView => this.showInView(inView),
    }
  }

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
