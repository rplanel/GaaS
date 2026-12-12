import type { Query } from '@uwdata/mosaic-sql'
import { MosaicClient } from '@uwdata/mosaic-core'
import { ref } from 'vue'

/**
 * A column summary's Mosaic client, paused while its summary is not drawn
 * or is out of view (#305), and destroyed with its table.
 *
 * A paused client answers no filter change: Mosaic keeps its request and
 * sends it once the client is enabled again. Until that answer is drawn,
 * the summary shows the filters of before, and says it is updating.
 */
export class SummaryClient extends MosaicClient {
  destroyed = false

  /** Whether a filter changed while the summary was paused, and its answer is not drawn yet. */
  readonly updating = ref(false)

  // Mosaic calls it for every filter change, and keeps it while paused.
  override requestQuery(query?: Query) {
    if (!this.enabled && !this.destroyed)
      this.updating.value = true
    return super.requestQuery(query)
  }

  /** Stop answering filter changes; the summary's own filter stays. */
  pause() {
    this.enabled = false
  }

  /** Answer filter changes again, reading at once one that came while paused. */
  resume() {
    if (this.destroyed || this.enabled)
      return
    // Sends the request kept while paused, whose answer `pending` is then.
    this.enabled = true
    if (this.updating.value)
      this.#settle()
  }

  /**
   * Clear `updating` once the latest query has answered: a later one sent
   * meanwhile is waited for in turn. Paused again first, the summary is not
   * current, and the next `resume` waits instead.
   */
  #settle() {
    const pending = this.pending
    void pending.then(() => {
      if (!this.enabled)
        return
      if (this.pending !== pending)
        return this.#settle()
      this.updating.value = false
    })
  }

  override destroy() {
    this.destroyed = true
    super.destroy()
  }
}
