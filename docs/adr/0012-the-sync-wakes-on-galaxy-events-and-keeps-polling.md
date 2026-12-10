---
status: accepted
date: 2026-12-10
---

# The sync wakes on Galaxy events and keeps polling

The sync learns what changed in Galaxy only by asking: every 30 s, every unfinished analysis is read again, whether anything happened or not. Galaxy 26.1 added an event stream (`GET /api/events/stream`), off unless its admin sets `enable_sse_updates`, and Pasteur runs 26.1.2. The research note `docs/research/2026-12-10-galaxy-server-sent-events.md` read it in Galaxy's source and measured three workflow runs on galaxy-dev: on 26.1 the stream sends `history_update` with history ids only, 0.4 to 2.8 s after the change, sometimes twice, and **nothing when an invocation completes**; delivery is at most once, with no replay after a reconnect.

We decided that a **Galaxy event wakes the sync and never replaces it**:

- An event becomes a **Sync request** on the analysis whose history it names, and the sync does the reading as before. Requests are idempotent, so doubled and bursty events cost nothing; the task is woken at most once a second; a history GaaS does not know is ignored.
- An event makes a request only for an analysis whose last sync succeeded. A failing analysis keeps its backoff; the analysis page's request still overrides it.
- The schedule stays, slower: while the stream is healthy an unfinished analysis that synced is read again after 5 min (a module option) instead of at every 30 s tick. With the stream down, turned off, or not offered by Galaxy, the sync is exactly what it was.
- Every connect and reconnect makes a request for every unfinished analysis, since what was sent while disconnected is lost. A connection is dead after 90 s without Galaxy's 30 s keepalive; reconnects back off from 1 s to 60 s.
- **The 26.1 workaround:** when a sync finds every job finished and the invocation not, it schedules its own follow-up 5 s later, because no event will announce the completion.
- The stream is used only when `GET /api/configuration` reports `enable_sse_updates: true`, and a module option turns it off.
- blendtype gets the stream as an operation of its own: an Effect `Stream` of typed events and an async-iterator twin, parsed by blendtype itself rather than Effect's unstable `Sse` decoder, with no retry, no per-call timeout and no reconnect. Reconnecting, and knowing what a gap means, belong to the caller; in GaaS that is one connection held by nuxt-galaxy's server, which runs as one process.

## Considered options

- **Replace polling with events.** Rejected: an event is lost on a reconnect, a full per-connection queue (64) or an expired control task (10 s), and 26.1 does not announce an invocation completing. A sync driven only by events would leave analyses unfinished with no error to show for it.
- **Wait for Galaxy 27.0**, whose `invocation_update` and `job_update` (merged 2026-11-23, galaxyproject/galaxy#25003) name the invocation and its state. Rejected for now: 27.0 is not released, and a design on `history_update` works on 26.1 and 26.2 and does not break on 27.0. The 5 s follow-up is the price.
- **Let events cancel a backoff.** Rejected: on 26.1 every job state change of a running workflow is an event, so a persistently failing analysis would be retried at each one.
- **Forward Galaxy's stream to the browser.** Rejected: the browser already hears of synced rows through Supabase realtime, the stream carries every GaaS user's histories on the one service account, and a browser `EventSource` cannot send the key in a header.

## Consequences

- `CONTEXT.md` widens **Sync request** and **Sync**, and adds **Galaxy event**.
- The Life of an analysis chart and the sync contract page show the event-triggered request, the 5 min safety net and the follow-up; the module docs list the new options and what Galaxy's admin must set up (the flag, an unbuffered proxy, the event monitor process).
- Each sync run's wide event says whether events were `connected`, `down` or `off`, and how many requests they made.
- **Revisit trigger:** Galaxy 27.0 at Pasteur. `invocation_update` then announces completion, the 5 s follow-up can go, and an event can carry the invocation's state; the scope (only waking the sync) is re-opened with it.
