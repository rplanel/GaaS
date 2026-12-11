/**
 * Where the server's **Galaxy events** connection stands, and how many Sync
 * requests its events made, for each sync run's wide event to report (#309,
 * ADR 0012). It holds no connection itself and imports nothing, so the sync
 * task reads it without loading the connection's code.
 */

/**
 * `connected` once Galaxy registered the connection; `down` once it dropped,
 * Galaxy closed it, it stalled, or it or Galaxy's configuration could not be
 * read, while the server waits to try again (#310); `off` before the first
 * connect, and when the server stopped trying (Galaxy does not offer events,
 * the module option turns them off, the connection could not start) or the
 * server closed it.
 */
export type GalaxyEventsStatus = 'connected' | 'down' | 'off'

/** What a sync run's wide event says about Galaxy events. */
export interface GalaxyEventsSnapshot {
  galaxyEvents: GalaxyEventsStatus
  /**
   * The Sync requests events and each connect (#310) set or
   * refreshed since the last run took a snapshot: an analysis named again
   * before its request is spent counts again.
   */
  galaxyEventRequests: number
}

export class GalaxyEventsState {
  status: GalaxyEventsStatus = 'off'
  private requests = 0

  /** Counts the Sync requests one event, or one connect, made. */
  countRequests(count: number): void {
    this.requests += count
  }

  /** The status and the requests counted since the last call, which it resets. */
  take(): GalaxyEventsSnapshot {
    const snapshot = { galaxyEvents: this.status, galaxyEventRequests: this.requests }
    this.requests = 0
    return snapshot
  }
}

/** The server's one connection's state: GaaS runs as one process (ADR 0012). */
export const galaxyEventsState = new GalaxyEventsState()
