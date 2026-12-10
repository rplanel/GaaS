# Galaxy's server-sent events, and what they change for the sync

Research note, 2026-12-10. A read-only investigation, so nothing here is decided.

**The question.** "The latest version of Galaxy seems to provide SSE (server-sent events). Check that please. If so, research how this impacts GaaS, especially the sync process, and what we can get from this new Galaxy feature."

Citation conventions:

- Galaxy code is cited as `path:line @ branch (sha)`. It was read without checking anything out, from the local clone `~/projects/galaxy/galaxy.org` (`git fetch origin` on 2026-12-10, then `git show origin/<branch>:<path>`). The branch heads read:

  | Ref | Commit | What it is |
  |---|---|---|
  | `release_26.1` | `9b04eb601d` (2026-12-10) | The 26.1 line; `v26.1.0` is `88a871b769` (2026-08-02), `v26.1.2` is `391641a4e1` (2026-10-25) |
  | `release_26.2` | `5232a03ea0` (2026-12-10) | `VERSION_MAJOR = "26.2"`, `VERSION_MINOR = "rc1"` (`lib/galaxy/version/__init__.py:1-2`); no `v26.2.0` tag exists |
  | `dev` | `8dfca037ce` (2026-12-10) | `VERSION_MAJOR = "27.0"`, `VERSION_MINOR = "dev0"` |

  Line numbers drift with every commit, so each is tied to the branch and sha above.
- GaaS code is cited as `path:line` from the repository root, at `329e9f6ce7`.
- Effect v4 is cited as `repos/effect/packages/effect/src/...:line`, the copy `pnpm repos` fetched (`packages/effect/package.json` reads `4.1.2`, the version the lockfile installs).
- Pull requests are cited as `galaxyproject/galaxy#N`, read with `gh pr view`.
- **Verified** marks a claim read in the primary source. **Inferred** marks a conclusion drawn from source that was read but never run. **Unverified** marks a claim nothing primary settled. Sections 1 to 3 hold verified facts; sections 4 and 5 are mostly inference and say so.

## 1. Short answer

**Yes, Galaxy has SSE, from 26.1, but 26.1 pushes less than the sync needs, and what the sync needs is only on `dev` (27.0).**

1. **The endpoint is `GET /api/events/stream`, first in release 26.1** (tag `v26.1.0`). Bisected over every `release_*` branch from 16.01 to 26.2 and `dev`: no branch before `release_26.1` has the route, and the commit that introduced it (`06cdb3a444`, 2026-04-16) is not an ancestor of `v26.0.0` or `v26.0.2`, but is one of `v26.1.0` and `v26.1.2`. The earlier note's claim holds.
2. **It is off by default.** `enable_sse_updates: false` (`lib/galaxy/config/schemas/config_schema.yml:4547-4549 @ release_26.1 (9b04eb601d)`). The route still answers when the option is off, but nothing produces events (section 3.1). An admin must turn it on, and put the right proxy settings in front of it.
3. **What 26.1 and 26.2 send is about histories, not invocations or jobs.** The event types are `history_update` (ids of changed histories), `entry_point_update`, `notification_update`, `broadcast_update`, `notification_status`. There is no `invocation_update` and no `job_update` in `release_26.1` or `release_26.2`.
4. **`invocation_update` and `job_update` exist only on `dev`** (27.0): merged 2026-11-23 as `galaxyproject/galaxy#25003`, milestone "27.0" due 2027-02-15. `release_26.2` does not contain them (`git merge-base --is-ancestor` on `4efd6a9d19` and `9b003ca976` answers no).
5. **The events are wake-up signals, not data.** They carry ids and, from 27.0, a state. Galaxy's own contract says the client refetches the object through the normal API, and that events sent while it was disconnected are lost (section 2.5).
6. **For GaaS the fit is a wake-up for the sync, not a replacement.** The stored Sync request (`analyses.sync_requested_at`, #237) is already the right primitive; an SSE event can set it. Polling has to stay as the safety net, for lost events, restarts, a Galaxy without the option, and any Galaxy older than 26.1 (section 4). Pasteur runs 26.1.2 (Rémi, 2026-12-10), so `history_update` is available there once `enable_sse_updates` is on.
7. **Do not forward Galaxy's stream to browsers.** GaaS's service key owns every user's histories, so the stream is not per GaaS user, and the UI's source of truth is Postgres, which Supabase realtime already pushes (section 4.7).

## 2. What Galaxy provides

### 2.1 The endpoints

All in `lib/galaxy/webapps/galaxy/api/events.py @ release_26.1 (9b04eb601d)`:

| Endpoint | Lines | What it does |
|---|---|---|
| `GET /api/events/stream` | `:45-73` | Opens the SSE connection. `Content-Type: text/event-stream`, headers `Cache-Control: no-cache`, `Connection: keep-alive`, `X-Accel-Buffering: no` (`:65-72`). Reads a `Last-Event-ID` request header (`:54`). |
| `POST /api/events/history-subscriptions` | `:75-91` | Body `{"history_ids": [...]}`. Asks every web worker to also route `history_update` for histories the caller does not own. 204. |
| `DELETE /api/events/history-subscriptions` | `:93-103` | Cancels those subscriptions. |

There is one stream per user and the same route serves every event type. The `/api/notifications/stream` route of the first iteration was folded into it (`galaxyproject/galaxy#22513` body: "new unified `GET /api/events/stream`"). `plugins.py` also has a `text/event-stream` response, but that is a visualisation plugin's own stream (`lib/galaxy/webapps/galaxy/api/plugins.py:295 @ release_26.0 (dcfa451f16)`), not this feature; it exists on 26.0 and is unrelated.

### 2.2 Which release first, and how that was found

- `git grep -E "events/stream|text/event-stream|EventSourceResponse|sse_starlette|new EventSource"` over `lib client/src` on every `release_*` branch from 16.01 to 26.2, and `dev`. `release_26.0` has one hit, the unrelated `plugins.py:295`. `release_26.1` has the route, the manager, the client and an admin guide.
- `git merge-base --is-ancestor 06cdb3a444 <tag>`: `v26.0.0` no, `v26.0.2` no, `v26.1.0` yes, `v26.1.2` yes.
- The 26.1 release notes list `enable_sse_updates`, `enable_sse_connection_metrics` and `history_audit_monitor_poll_interval` as new options (`doc/source/releases/26.1_announce.rst:51 @ release_26.1 (9b04eb601d)`, and the text at `:181`).
- The feature's PR is `galaxyproject/galaxy#22513` "Server-Sent Events for history + notification updates", merged 2026-04-30 into `dev`, milestone "26.1", labelled `highlight` and `release-testing-26.1`. Its flag was first named `enable_sse_history_updates` and became `enable_sse_updates` before release.

### 2.3 Is it on, and what it needs

**Configuration (verified).**

- `enable_sse_updates` (bool, default `false`) switches on the three SSE producers: history, entry-point and notifications (`config_schema.yml:4547-4562 @ release_26.1 (9b04eb601d)`; the same at `release_26.2` `:4761-4763` and `dev` `:4800-4802`). Off means polling stays the source of updates (`doc/source/admin/sse_updates.md:108-130 @ release_26.1 (9b04eb601d)`).
- `history_audit_monitor_poll_interval` (default 2 s) matters only for the polling fallback of the history monitor, on SQLite or without PostgreSQL `LISTEN/NOTIFY` (`config_schema.yml:4564-4572`).
- `enable_sse_connection_metrics` (default `false`) adds a statsd gauge of open connections (`:2599-2608`).
- `enable_notification_system` is independent and gates only the notification events (`sse_updates.md:116-129`).
- **The flag is readable through the API.** `enable_sse_updates` is in the configuration the server serializes (`lib/galaxy/managers/configuration.py:234 @ release_26.1 (9b04eb601d)`), so `GET /api/configuration` tells a client whether events will flow. Galaxy's own client and tests decide this way and not by whether the socket opens (`client/src/stores/historyStore.ts:456-482 @ release_26.1 (9b04eb601d)`, comment at `:456-462`; `lib/galaxy_test/base/sse.py:321-323 @ dev (8dfca037ce)`, "Servers that predate SSE updates do not report the option"). The dev guide says the same: "Clients therefore choose between the stream and polling by the `enable_sse_updates` value in `/api/configuration`, not by whether the connection opens" (`doc/source/dev/sse_events.md:18-20 @ dev (8dfca037ce)`).

**Deployment (verified).**

- **Web tier:** Galaxy runs Gunicorn with `uvicorn.workers.UvicornWorker` (Gravity's default), so a worker is async and holds many idle streams; the guide says to budget "a few KB per connection plus one fd per connection per worker" (`sse_updates.md:198-205`).
- **The message bus is Galaxy's existing control queue.** Every event travels as a Kombu control task to every web worker (`sse_updates.md:71-75`; `sse_dispatch.py:95-123 @ release_26.1 (9b04eb601d)`). With no `amqp_internal_connection`, Galaxy uses its database through the SQLAlchemy transport (`config_schema.yml:4152-4164`), so no broker has to be installed. Celery is not required for the stream itself; the standalone monitor needs only the database and the bus (`sse_updates.md:92-94`).
- **History events need database triggers.** Triggers on `history`, `history_dataset_association` and `history_dataset_collection_association`, on `INSERT` and `UPDATE` (not `DELETE`), write `history_audit` and `pg_notify('galaxy_history_update', <history id>)` (`lib/galaxy/model/triggers/update_audit_table.py:7-14`, `:143-149 @ release_26.1 (9b04eb601d)`). Existing installs get the `pg_notify` through the migration `b8d5e2f9a1c7` (`lib/galaxy/model/migrations/alembic/versions_gxy/b8d5e2f9a1c7_add_pg_notify_to_history_audit_triggers.py:1-20`).
- **One elected process produces them.** `HistoryAuditMonitor` runs in one process, elected through `DatabaseHeartbeat`; a standalone `galaxy-sse-monitor` daemon always wins and is recommended in production (`lib/galaxy/app/__init__.py:1059-1067`; `sse_updates.md:82-105`). It listens with `LISTEN`, debounces 0.2 s per history (`lib/galaxy/managers/history_audit_monitor.py:42`, `:169-218`), and falls back to polling the audit table (`:222-244`).
- **Proxies:** Galaxy sets `X-Accel-Buffering: no` itself. Behind nginx the guide adds a `location /api/events/stream` with `proxy_buffering off`, `proxy_http_version 1.1` and 1 h read and send timeouts (`sse_updates.md:209-250`). Without that "events will arrive in batched bursts (or not at all until the connection times out)" (`:211-213`). CDNs often buffer chunked responses (`:276-282`).
- **Several Gunicorn masters on one host need distinct `server_name`s.** Workers that share a control queue compete for messages, "so SSE updates can disappear even when the broker reports healthy consumers and empty queues" (`sse_updates.md:145-153`; added by `galaxyproject/galaxy#23488`).

### 2.4 Authentication and scope

- **Auth is Galaxy's usual one (verified).** `get_api_user` accepts the API key as the `key` query parameter or the `x-api-key` header, or an OIDC bearer token, and there is a session-cookie path for browsers (`lib/galaxy/webapps/galaxy/api/__init__.py:106-109`, `:188-213 @ release_26.1 (9b04eb601d)`). The route uses `DependsOnTrans` (`events.py:53`), the same dependency as the rest of the API. Galaxy's own test client connects with `params={"key": api_key}` (`lib/galaxy_test/base/sse.py:165-167 @ dev (8dfca037ce)`). That the `x-api-key` header works on this route follows from the shared dependency and from blendtype's use of it elsewhere (**inferred**; not exercised against a server).
- **The stream is per user.** The connection registers under the caller's user id, and, for an anonymous user or a cookie session, under the Galaxy session id (`lib/galaxy/webapps/galaxy/services/events.py:36-51 @ release_26.1 (9b04eb601d)`; `lib/galaxy/managers/sse.py:110-135`). `history_update` goes to the **owner** of the history, plus any user subscribed as a viewer (`lib/galaxy/queue_worker/__init__.py:440-493`). So a service account that owns every history receives them all.
- **No server-side filtering by object.** There is no query parameter that narrows the stream to one history or one invocation. The only subscription mechanism is the viewer one above, which adds histories and never narrows what an owner gets. A client filters by the ids in the payload.
- **At 26.1 the viewer subscription checks no access** ("No authorization check on the dispatch path: SSE events only carry history IDs", `services/events.py:56-60`); `dev` adds an access check because viewers now receive invocation and job states (`doc/source/dev/sse_events.md:62-65 @ dev (8dfca037ce)`; `galaxyproject/galaxy#25003`). Irrelevant to GaaS, which watches its own histories.

### 2.5 The protocol

Wire format (`lib/galaxy/managers/sse.py:56-69 @ release_26.1 (9b04eb601d)`): each event is

```
event: <type>
data: <JSON>
id: <ISO timestamp>        (only when the event has one)

```

All ids in a payload are Galaxy's encoded ids, not database integers (`queue_worker/__init__.py:440-493`).

**Events by release (verified).**

| Event | `data` | Sent when | 26.1 | 26.2 | dev (27.0) |
|---|---|---|---|---|---|
| `ready` | empty | First frame of every connection, once the server has registered it (`sse.py:128`) | yes | yes | yes |
| `history_update` | `{"history_ids": ["<id>", ...]}` | A history, or a dataset or collection in it, changed (the audit triggers above) (`queue_worker/__init__.py:440-493`) | yes | yes | yes |
| `entry_point_update` | `{}` | An interactive-tool entry point was configured (`:522-533`) | yes | yes | yes |
| `notification_update` | a `NotificationResponse` | A notification was sent to the user (`:415-425`) | yes | yes | yes |
| `broadcast_update` | a `BroadcastNotificationResponse` | A broadcast was created, to every connection (`:428-437`) | yes | yes | yes |
| `notification_status` | a `NotificationStatusSummary` | On reconnect with `Last-Event-ID`, a catch-up of notifications since then (`services/notifications.py:98-117`) | yes | yes | yes |
| `invocation_update` | `{"invocations": [{"id", "state"}, ...]}` | An invocation's state changed, a step was added or changed state, or a message was added (`queue_worker/__init__.py:687-710 @ dev (8dfca037ce)`; `doc/source/dev/sse_events.md:32 @ dev`) | no | no | yes |
| `job_update` | `{"jobs": [{"id", "state"}, ...]}` or `{"resync": true}` | A job's state changed, with its state at commit (`:713-739`; `sse_events.md:33`) | no | no | yes |
| `user_quota_update` | `{}` or `{"broadcast": true}` | A user's storage usage or quota changed (`:622-635`; `galaxyproject/galaxy#24738`) | no | no | yes |

The 26.2 list was read from `release_26.2` (`queue_worker/__init__.py:462-574`) and matches 26.1. The `invocation_update` and `job_update` commits are `4efd6a9d19` and `9b003ca976` (2026-11-20); the PR says "This PR is backend only; the client changes that consume these events will follow separately" (`galaxyproject/galaxy#25003` body), and `client/src` on `dev` has no consumer of either (`git grep "invocation_update|job_update" origin/dev -- client/src` finds only `user_quota_update`).

**Details of the 27.0 events (verified, `doc/source/dev/sse_events.md:38-41`, `change_events.py:11-24 @ dev (8dfca037ce)`).**

- Invocation steps advance while the invocation stays `ready`, so an `invocation_update` for an unchanged `state` means steps or messages changed.
- Job and invocation changes are collected per database transaction and sent when the root transaction commits, in whichever Galaxy process committed it, so a refetch on receipt reads the change; rolled-back work sends nothing (`change_events.py:97-149`).
- One recipient with more than 500 job changes in one transaction (a tool mapped over a large collection) gets one `{"resync": true}` (`change_events.py:66-70`).
- A bulk `UPDATE` that bypasses the ORM sends no event unless it records itself (`sse_events.md:86-91`). Galaxy's guide names this as the gap to watch.
- A job event names neither its history nor its invocation. Galaxy's own test helper says so: "Job events do not name the history, so any change to a job the user sees re-checks it" (`galaxy_test/base/sse.py:263-267 @ dev`). The invocation event names the invocation.

**Reconnect, replay, ordering, delivery (verified).**

- **Heartbeat.** A comment line `: keepalive` after every 30 s with no event (`sse.py:329-367`, keepalive at `:365`).
- **Resume.** `Last-Event-ID` is honoured only to replay `notification_status`, and only when the notification system is on (`services/notifications.py:98-117`). **No history event is replayed.** The dev guide: "events sent while it was disconnected are lost (only `notification_status` is replayed)" (`sse_events.md:22-24`). `history_update` carries an `update_time` cursor in the admin guide's words so that "the client can request the delta itself" (`sse_updates.md:76-80`).
- **Event ids** are the server's timestamp in ISO form, timezone-naive UTC (`sse.py:29-44`). They are not a sequence, one dispatch gives all its events the same id, and `ready` has none.
- **Delivery is at most once, best effort.** Each connection has a queue of 64 events and a full queue drops the event and counts `galaxy.sse.connections.dropped` (`sse.py:122`, `:273-280`). A control task expires after 10 s (`sse_dispatch.py:114-119`). A worker's graceful shutdown ends every stream it holds, and the browser's `EventSource` reconnects to another worker (`sse.py:169-186`; `galaxyproject/galaxy#23798`).
- **Ordering.** A single worker pushes in arrival order from the control queue. Each process publishes its own commits after committing, so the queue "delivers them in publish order, not commit order": on `dev`, each worker remembers the newest invocation state it pushed and re-sends that state for a late older update (`cde7c893ac`, `galaxyproject/galaxy#25299`; `sse.py:72-100 @ dev (8dfca037ce)`). Nothing like it protects `history_update`, which carries no state.
- **Galaxy's dev notes a known risk.** Dispatch runs synchronously in the committing thread, and an unreachable broker blocks it; job handler threads now publish on every job state commit (`galaxyproject/galaxy#25003`, "Known limitation").

### 2.6 How Galaxy's own client uses it

- One shared `EventSource` per tab on `/api/events/stream` (`client/src/composables/useNotificationSSE.ts:36-72 @ release_26.1 (9b04eb601d)`). Its comment gives the reason: HTTP/1.1 allows six connections per origin and three SSE streams starved other requests (`:38-44`).
- It **replaces polling, by configuration, and does not fall back to it at runtime.** `historyStore.ts:469-515` starts SSE and a first full fetch when `enable_sse_updates` is true, and the 3 s history poll otherwise; the same pattern is in `notificationsStore.ts:116-135` and `entryPointStore.ts:69`. The comment at `useNotificationSSE.ts:136-146` calls it "the SSE-mode design decision" that a dropped connection only cycles the socket and never starts polling. The notification store's first version did fall back after 5 errors (commit message of `06cdb3a444`); the released one is config-driven.
- It reconnects with full-jitter backoff from 1 s to 30 s (`useNotificationSSE.ts:28-33`, `:113-125`), and on tab refocus or network return (`:145-163`).
- On every `onopen` it re-sends its viewer subscriptions, because "the server doesn't carry app-level subscription state across reconnects" (`:106-110`).
- On `history_update` it refetches the current history and any tracked history, and does not read the payload as data (`historyStore.ts:405-450`).

### 2.7 What Galaxy could not send for GaaS at 26.1

- `workflow_execution_completed` is a commented-out notification category with the note "enable this and create content model when we have a hook for completed workflows" (`lib/galaxy/schema/notifications.py:58-66 @ release_26.1 (9b04eb601d)`). So no "invocation finished" notification exists. The categories are `broadcast`, `message`, `new_shared_item`, `storage_operation`.

## 3. What GaaS does today (the part SSE would touch)

### 3.1 The sync

- **Schedule:** `scheduledTasks: { '*/30 * * * * *': ['galaxy:sync-analyses'] }` (`packages/nuxt-galaxy/src/module.ts:458`).
- **One tick:** `tasks/galaxy/sync-analyses.ts:196-235` pages through analyses by keyset (`id`), taking those with `sync_requested_at` set, or `is_sync = false`, or a state in `new, requires_materialization, ready, scheduled, cancelling`, and `next_sync_at` null or past (`:207-208`), `batchSize` rows at a time (default 20, `module.ts:245`), `Effect.forEach(..., { concurrency })` (default 4, `:246`, `:227-231`). An on-demand run with `payload.analysisId` syncs that analysis (`:175-189`).
- **One analysis:** `syncAnalysisEffect` (`utils/grizzle/sync/analysis.ts:427`) takes a lease (`galaxy.sync_locks`), then calls Galaxy: `GET api/invocations/{id}?step_details=true` (`:511`; `packages/blendtype/src/invocations.ts:18-35`), `GET .../jobs_summary` while the invocation is not terminal (`:519`), the input datasets (`:582`), `GET api/jobs/{id}` only for a job whose recorded row differs from what the step reports (#106), subworkflow invocations, and the output datasets, which are copied into storage. It writes through supabase-js with the service-role key and marks `is_sync` last (#262). A timeout of `analysisTimeoutSeconds` (300 s) and a lease of 420 s bound it (`:746`; `module.ts:244-249`).
- **Cost model (inferred from the above):** per active analysis, every 30 s, at least two Galaxy calls (the invocation, its jobs summary) plus the inputs' reads, whether or not anything changed. Once an attempt succeeds `next_sync_at` is null again (`analysis.ts:556`), so the analysis is due at every tick until it is terminal.
- **Backoff:** a failed attempt writes `sync_attempts + 1` and `next_sync_at` one tick later, doubled per failure and capped by `syncBackoffMaxSeconds` (600 s) (`analysis.ts:368-409`).
- **The Sync request:** `POST /api/db/analyses/:id/sync` stores `sync_requested_at = now()` through Drizzle, then wakes the task with `runTask('galaxy:sync-analyses', { payload: { analysisId } })` (`api/db/analyses/[id]/sync.post.ts:55`, `:81`; `utils/grizzle/analyses.ts:326-337`). A row with a request is due "whatever its `is_sync`, `state` or `next_sync_at` say" (`sync-analyses.ts:204-208`). The request is cleared when the attempt it asked for finishes, but only if it is not newer than the lock's `locked_at`, so **a request made during a sync survives it** (`analysis.ts:319-360`; `CONTEXT.md:103-104`).
- **Shutdown:** a Nitro `close` hook aborts running task runs and waits up to 10 s (`plugins/syncShutdown.server.ts:10-13`; `utils/taskRunRegistry.ts:49-66`).
- **Logging:** the task writes one wide event per run (`sync-analyses.ts:252-259`); `docs/LOGGING-SPEC.md` defines the fields.

### 3.2 How GaaS reaches Galaxy

- **One service key.** `useGalaxyLayer()` builds one blendtype layer from `runtimeConfig.galaxy.apiKey` and the URL (`utils/galaxy.ts:12-18`); the sync builds its own with a per-call timeout (`:29-37`). blendtype sends the key as `x-api-key` (`packages/blendtype/src/galaxy.ts:44-51`). The histories and invocations GaaS creates are made with this layer (`api/db/analyses.post.ts:133`), so they all belong to one Galaxy account, as the multi-instance note says ("a service account's API key ... is full access to every GaaS user's data on that instance", `docs/research/2026-10-19-multiple-galaxy-instances.md:20`; each analysis's history is created in the service account, `:78` of that note).
- **The client is ofetch**, `$fetch.create({ headers, baseURL })`, every call through `galaxyCall`, which applies the per-call timeout when `callTimeoutMs` is set (`packages/blendtype/src/galaxyCall.ts:94-112`). Reads retry on 429 and 503 (`galaxy.ts:114-134`). There is no streaming call.
- **No GaaS code reads Galaxy events today** (`grep` for `events/stream`, `EventSource` and `text/event-stream` over `packages/` finds nothing).

### 3.3 How the browser hears the sync

The sync writes Postgres. The UI listens to the `galaxy.analyses`, `jobs`, `analysis_outputs` and `histories` tables through Supabase realtime (`db/migrations/20260206124449_realtime/migration.sql:2-5`; `packages/nuxt-galaxy/src/runtime/app/composables/useSupabaseRealtime.ts:1-60`). Galaxy is never contacted from the browser.

## 4. What this means for GaaS

Everything in this section is **inferred** unless a source is cited.

### 4.1 Which release the design can count on

| Pasteur runs | Events available | Consequence |
|---|---|---|
| Before 26.1 (Pasteur ran 22.05.1 until its upgrade) | none | Polling only. SSE must be an optional optimization, detected by `GET /api/configuration` (the flag is absent before 26.1, and is read as false). |
| 26.1 or 26.2, `enable_sse_updates: true` (**Pasteur runs 26.1.2**, Rémi, 2026-12-10; the flag's value there is unknown) | `history_update` | A wake-up per changed history, enough to map to an analysis (section 4.2). |
| 27.0 (`dev`, milestone due 2027-02-15), same flag | `history_update`, `invocation_update`, `job_update` | A wake-up that names the invocation and carries its state. |
| 26.x with the flag off (the default) | none | Polling only, whatever the version. |

Pasteur has upgraded to 26.1.2 (Rémi, 2026-12-10). Because `invocation_update` and `job_update` are not in a release, a design that needs them waits for 27.0; one built on `history_update` works on 26.1 and 26.2 and does not break on 27.0.

### 4.2 The wake-up path

An SSE consumer could turn an event into a Sync request on the analysis it concerns, and leave everything else as it is.

1. **Map the event to an analysis.** `history_update` names Galaxy history ids; `galaxy.histories` has an indexed `galaxy_id` (`db/schema/galaxy/histories.ts:24`) and each analysis has exactly one history (`analyses.ts:31`, `.unique()`), so the path is history `galaxy_id` → `analyses.history_id`. On 27.0 `invocation_update` names the invocation, which `analyses.galaxy_id` holds (indexed, `analyses.ts:39`, `:57`). `job_update` names a job (`jobs.galaxy_id`, unique, `jobs.ts:25`) but no analysis, and a job the sync has not recorded yet maps to nothing, so it is the weakest hook; `invocation_update` already fires when a step is added or changes state (`sse_events.md:32`).
2. **Set the Sync request.** `UPDATE galaxy.analyses SET sync_requested_at = now() WHERE ...`, then wake the task. The existing machinery already does what an event stream needs: a request made while the analysis is syncing survives it (`analysis.ts:319-360`), so an event that arrives mid-sync is not lost.
3. **Coalesce.** Galaxy's audit monitor debounces 0.2 s per history (`history_audit_monitor.py:42`), but a long workflow still changes its history many times a minute, and on 27.0 every job state change is an event. Each wake costs at least the two Galaxy calls of section 3.1, so an unthrottled wake per event can exceed today's one sync per 30 s. A floor per analysis (a few seconds) and one task run for a burst of events, rather than one `runTask` per event, keep the saving real. The floor is a number for Rémi to choose.
4. **Do not let events cancel a backoff.** A Sync request makes a row due "whatever its `next_sync_at` says" (`sync-analyses.ts:204-208`), and clears when the attempt ends. An analysis whose sync fails persistently would be retried at every event. An event-driven wake should set `next_sync_at` to now only when `sync_attempts = 0` (or use a separate column), leaving the backoff for failing analyses. A user-pressed Sync still overrides, as the glossary says.
5. **What the user gets.** The delay from a Galaxy change to the UI is today up to one 30 s tick plus the sync's duration, then Supabase realtime. With a wake it is the event's latency plus the sync's duration. Galaxy claims "sub-second update latency" (`sse_updates.md:7-8`); that is Galaxy's figure for its own UI. **Unverified for GaaS**: nobody has measured the latency from a job's completion to the event on a real 26.x server.

### 4.3 What must stay polling

The stream is best effort (section 2.5), so the sync keeps a poll:

- **A connection that is down** (Galaxy restart, worker drain, proxy reset, network). No history event is replayed. After every reconnect the consumer has to treat every non-terminal analysis as due, which is the dev guide's own advice ("A client should also refetch after reconnecting", `sse_events.md:22-24`). Setting `sync_requested_at` on all non-terminal analyses at reconnect does it with the existing columns.
- **A queue overflow or an expired control task** (64 events per connection, 10 s expiry): an event silently dropped while the connection looks healthy.
- **Transitions 26.x does not announce.** `history_update` fires when the history, an HDA or an HDCA row is inserted or updated (`update_audit_table.py:143-149`). An invocation moving to a terminal state with no dataset or collection touched does not obviously do so. Job completion rewrites the output HDAs (`lib/galaxy/jobs/__init__.py:2362-2376 @ release_26.1 (9b04eb601d)`), so it should fire it, but the only tests that prove history events are uploads and ownership (`test/integration/test_history_sse.py:39-165`). **Unverified** for workflow invocations; a measurement on a 26.1 instance would settle it (section 6).
- **A 22.05 Galaxy, or 26.x with the flag off.**
- **Anything Galaxy does not emit:** its own bulk updates are the named gap (`sse_events.md:86-91`).

With the stream healthy, the poll can slow from 30 s to a safety-net cadence of minutes. That is where the saving in Galaxy load comes from. How slow is an open question.

### 4.4 One connection, one process

- **One stream carries every GaaS user's analyses.** The service key owns all the histories (section 3.2), and a user's stream gets its owner's events. So GaaS needs one connection per Galaxy instance, not one per GaaS user. The multi-instance work (`docs/research/2026-10-19-multiple-galaxy-instances.md`) would make it one per instance.
- **Which process holds it.** Today there is one Node server, and no second one is planned (`docs/research/2026-11-08-sync-refactor-effect-v4.md`, the "Since decided" list, item 5: "No second Node server is planned"). A Nitro plugin, beside `syncShutdown.server.ts`, could open the connection at startup and close it in the same `close` hook. If the server later runs as several processes, each would open a stream and receive the same events; the writes are idempotent, so this costs only duplicate load, and an election through the database lease (as `galaxy.sync_locks`) would remove it.
- **A Nitro task is the wrong host.** Tasks are runs that end; the 30 s cron starts one, and `runTask` another. A stream that never ends belongs in a plugin.
- **Serverless or edge presets cannot hold it.** GaaS has no production deployment, only throwaway development environments (`AGENTS.md`, Orientation), so this is not a present constraint, but a future deployment on such a preset would have to keep polling.
- **Credentials.** Open the stream with the `x-api-key` header, not Galaxy's test client's `?key=` query: a key in a URL ends up in proxy and access logs. Never log it (`AGENTS.md`, Logging). Node's `fetch` can set the header; a browser's `EventSource` cannot, which is one more reason the browser does not connect to Galaxy.
- **Idle timeouts.** Galaxy sends a comment every 30 s, so a 300 s body timeout (the undici default the earlier note cites, `2026-11-08-sync-refactor-effect-v4.md:65`, itself marked unverified for Node 24) is never reached on a live stream. A consumer should still give up on a stream silent for a few keepalive intervals and reconnect (Galaxy's client never does, but its browser's `EventSource` owns the socket).
- **Logging.** One wide event per run of a task is the sync's pattern. A stream is not a request: `docs/LOGGING-SPEC.md` points standalone work to `initLogger` or `createRequestLogger`. A wide event per SSE event would flood the log on 27.0; one event per connection (opened, closed, why, counts of events by type, reconnects) and a counter field in the sync's own event are the sketch.

### 4.5 Effect v4 fit

blendtype is on Effect 4.1.2, and Effect has what a consumer needs, marked `@stability unstable` where noted:

- **A decoder.** `effect/encoding` exports `Sse.decode`, `Sse.decodeSchema` and `Sse.decodeDataSchema` (`repos/effect/packages/effect/src/encoding/Sse.ts:117`, `:196`, `:235`; `@stability unstable`, `:9`). `decodeDataSchema` JSON-decodes each `data` with a Schema and keeps `event` and `id`, which matches Galaxy's frames. A `retry:` line surfaces as a `Retry` failure (`:110-111`, `:152-153`); Galaxy sends none.
- **The idiom in Effect's own client.** `HttpApiClient` decodes an SSE body with `stream.pipe(Stream.decodeText, Stream.pipeThroughChannel(decoder))` (`src/http-api/HttpApiClient.ts:1315-1325`).
- **A body as a stream.** `HttpClientResponse.stream(effect)` turns a response into `Stream<Uint8Array>` (`src/http/HttpClientResponse.ts:220`), and `Stream.fromReadableStream` (`src/Stream.ts:1304`) does the same for a web `ReadableStream`, which `fetch` and ofetch's `responseType: 'stream'` give.
- **Reconnect.** `Stream.retry` (`src/Stream.ts:6435`) with a `Schedule` does the backoff; `Effect.forkScoped` ties the consumer to a scope so the plugin's `close` ends it.
- **Where it would sit.** blendtype is the Galaxy client and runs in any JavaScript runtime without Node built-ins (`packages/blendtype/AGENTS.md`), which `fetch` and web streams satisfy. It would be a stream operation beside its request pairs, taking `Layer<GalaxyFetch>`. Three things differ from every other call and need a decision: it must not carry `callTimeoutMs` (that timeout aborts the whole request, `galaxyCall.ts:94-112`), it must not be wrapped in `withRetry` (that is for a read that ends; "a read retries ... one `withRetry`", `blendtype/AGENTS.md`), and `galaxyCall`'s per-call wide-event counter does not describe a stream. `Schema.TaggedError` is for errors that cross a wire (`AGENTS.md`); the stream's errors do not.

### 4.6 What else GaaS could use

Ranked by how much it would give, with the release each needs.

1. **Sooner UI (26.1+ for history, 27.0 for invocation).** Section 4.2. The only item that changes what a user sees.
2. **Less Galaxy load (26.1+, if the poll slows).** Today the 30 s poll costs at least two Galaxy calls per active analysis per tick, changed or not. A slower safety-net poll with event wakes costs calls only on change, and only if the per-analysis floor holds. Bounded by Galaxy's own change rate, and not measured.
3. **Reconnect-driven reconciliation as a free health signal (26.1+).** A broken stream is a signal that Galaxy is restarting, which the sync's "an HTML page with status 200" failure (memory: Galaxy answers HTML off the network) could use to hold syncs instead of failing them. Speculative.
4. **Galaxy announcements (26.1+, needs `enable_notification_system`).** `broadcast_update` reaches every connection; a maintenance banner Galaxy's admins send could be shown in GaaS, or could pause the sync. Needs Galaxy's admins to use notifications. Speculative.
5. **Quota (27.0).** `user_quota_update` says the service account's storage changed (`queue_worker/__init__.py:622-635 @ dev`). GaaS stores all its users' Galaxy data under one account, so a full quota fails invocations; a wake-up to read `GET /api/users/current` would let GaaS warn first. Speculative.
6. **Not available:** an event per finished invocation as a notification (section 2.7), and any event for datasets that does not name a history.

### 4.7 Forward Galaxy's events to browsers? No.

- **The stream is not per GaaS user.** It carries every user's histories and invocations, because one account owns them all. Forwarding means filtering by owner on the server, and re-implementing what Postgres row-level security already does.
- **The browser has no use for the payload.** Events hold ids, and from 27.0 a state; the UI shows GaaS rows (`jobs`, `analysis_outputs`, files copied into storage). It would still wait for the sync to write them.
- **It already has a push path**, Supabase realtime on the tables the sync writes (section 3.3), and an SSE wake-up makes that path fire sooner without adding a second one. A second channel from Galaxy would give two sources of truth for one state.
- **Galaxy's own contract says the same:** events are signals to refetch through the access-controlled API (`sse_events.md:22`), and GaaS's refetch is its own sync.

### 4.8 Things in the repository to update if this is built

`packages/nuxt-galaxy/AGENTS.md` ("Keep the Life of an analysis page true") lists what triggers a sync as something that updates `docs/content/2.concepts/2.life-of-an-analysis.md`, its chart, and the click explanations, and `docs/test/lifeOfAnAnalysis.test.ts` checks five points on it. A new trigger changes that page and, probably, its chart. `CONTEXT.md` defines **Sync request** as one "the analysis page asked for" (`:103-104`); an event-raised request needs that definition widened or a new term, which `AGENTS.md` ("Domain") says to ask about. `docs/LOGGING-SPEC.md` needs a place for a non-request, never-ending logger.

## 5. Risks and open questions

### 5.1 Risks

1. **Versions.** The events GaaS needs most are not in a release, and 26.x's `history_update` is coarse. Designing for 26.1/26.2 may leave invocation-level gaps that only 27.0 closes (milestone due 2027-02-15, **not a promise**).
2. **Opt-in on Galaxy's side.** `enable_sse_updates` defaults to false, with proxy and (for production) monitor-process changes. Pasteur's admins have to do them, and the `galaxy.pasteur.fr` network path is not known to this note.
3. **Silent stalls.** A buffering proxy makes events arrive in bursts or not at all, with the connection open (`sse_updates.md:211-213`, `:301-302`), and a dropped event leaves no trace. Without liveness checking and the safety-net poll, the sync would go stale without an error.
4. **A new moving part in the server.** A long-lived outbound connection, its own reconnect loop, shutdown, logging and tests. The sync's current contract (a Nitro task, the one mutator of sync state, `sync-analyses.ts:16-19`) has no code of this kind.
5. **Younger API.** The feature was merged on 2026-04-30 and extended on 2026-11-20 and 2026-12-09; the viewer-subscription semantics already changed once (`galaxyproject/galaxy#25003`). Effect's `Sse` module is `@stability unstable`.
6. **Event storms on 27.0.** One transaction can produce 500+ job changes (a `resync`), and a consumer that wakes on every one reads Galaxy more, not less.
7. **Clock assumption.** Galaxy's `dev` ordering guard "relies on Galaxy hosts' clocks agreeing" (`sse.py:72-82 @ dev`); a sync that reads the invocation on wake reads the truth regardless.

### 5.2 Open questions for Rémi

1. **Does Pasteur's 26.1.2 get `enable_sse_updates: true`, and does GaaS design for 26.1's `history_update` now or wait for 27.0's `invocation_update`?** (section 4.1) Is the nginx (or other) front end at Pasteur known, and does it buffer?
2. **Is the aim a wake-up on top of polling, as sketched, or a replacement of the 30 s poll?** If a wake-up: what safety-net cadence (1 min, 5 min, 10 min?) and what per-analysis floor between event-driven syncs?
3. **Should an event override a failed analysis's backoff?** The sketch says no (section 4.2, point 4). A user-pressed Sync still does.
4. **Where does the stream client live?** A stream operation in blendtype (published, any runtime), or only in nuxt-galaxy's server code. The first is reusable and has to follow blendtype's operation-pair shape; the second is faster to build.
5. **Single process only?** The plugin sketch assumes the one Node server stays. Is an election through the database wanted from the start?
6. **Is a measured spike wanted before any ticket?** The cheapest way to settle the unverified points (event latency, whether a workflow invocation's own transitions raise `history_update`, behaviour through a buffering proxy) is a local Galaxy 26.1 with `enable_sse_updates: true` and a small consumer recording events against the sync's own timeline. Galaxy's source is already on this machine; nothing has been run.
7. **Scope of events beyond the sync.** Is the Galaxy maintenance broadcast or the quota event (section 4.6) of interest, or out of scope?
8. **Naming.** `CONTEXT.md` has no word for an event-raised Sync request or for the stream. Is a new term wanted, or is the existing **Sync request** widened?
9. **Ticket or ADR?** A new trigger for the sync reaches the Life of an analysis page (section 4.8). Is this an ADR first (the decision to depend on a Galaxy feature that is off by default), then tickets?

## 6. What could not be verified

- **Pasteur's production `enable_sse_updates` value.** Production runs 26.1.2 (Rémi, 2026-12-10); whether the flag is on there is unknown.
- **Measured on `galaxy-dev.pasteur.fr` (2026-12-10, 13:50 CET):** `/api/version` gives 26.1.2 and `/api/configuration` gives `enable_sse_updates: true`. An anonymous `curl -N` on `/api/events/stream`, reachable from the GaaS development machine, answered 200 with `text/event-stream` and `x-accel-buffering: no` through Apache. `event: ready` arrived at once, then `: keepalive` at +30.0 s and +60.0 s, each on time. So the Apache front end does not buffer the stream. Events for a real history are measured in the next point.
- **One workflow run measured on `galaxy-dev.pasteur.fr` (2026-12-10, 13:57 CET).** A script held `/api/events/stream` open with the GaaS service account's key (`x-api-key` header, accepted), created a history `sse-probe-2026-12-10` (`e862808cf0979f7f`), copied `S30.fasta` into it, and invoked *Satellite Finder* (`524bcd0aa66df698`: one data input, then SatelliteFinder 0.9), while polling the invocation, its job and the history contents once a second. Times are seconds from the stream opening:

  | Galaxy change (seen by action or 1 s poll) | `history_update` arrived | Delay |
  |---|---|---|
  | history created, 3.08 | 5.63 | 2.5 s |
  | dataset copied, 8.16 | 10.67 | 2.5 s |
  | invoked 13.32; invocation `scheduled`, job `new`, 4 output HDAs `new` by 14.76–14.81; job `queued` by 15.86 | 15.71 | about 1 s after the HDAs appeared; `queued` had no event of its own |
  | job and HDAs `running`, by 20.20 | 22.76 | at most 2.6 s |
  | job and HDAs `error`, invocation `completed`, by 43.82 | 44.90 | at most 2.1 s |

  **Second run, 14:09 CET** (history `sse-probe-2026-12-10-b`, `5ba81a62aa784407`; invocation `21044e0dc306ffb5`), same steps: history created 3.08 → event 5.82 (2.7 s); dataset copied 8.18 → 10.86 (2.7 s); invocation `scheduled`, job and outputs `queued` by 14.47 → 14.89; outputs `running` by 17.77 → 19.92 (at most 2.2 s); job `error`, invocation `completed` by 41.61 → 43.17 and 43.17 (at most 1.6 s). The job failed the same way (Singularity image still missing, point 6).

  **Third run, 14:15 CET, successful** (history `sse-probe-2026-12-10-c`, `06cca6a733188e5b`; invocation `ed99692d4b0cd8fc`; job `52c47a803b31ef83`), after Rémi restored the image: history created 3.11 → event 5.58 (2.5 s); dataset copied 8.21 → 10.66 (2.5 s); invocation `scheduled`, job and outputs `new` by 14.82 → 15.75; job `running` by 23.54 → 25.83 (at most 2.3 s); job and outputs `ok` by 46.42 → 49.04 (at most 2.6 s); invocation `completed` by 49.67 → **no event**. Galaxy's own timestamps (UTC, read afterwards; the invocation's `create_time` 14:15:21.426 is t = 13.33) place it exactly: job `ok` at 14:15:54.369 (t = 46.27), history `update_time` 14:15:54.342 (t = 46.24), the last event at t = 49.04, and the invocation's `update_time` 14:15:57.476 (t = 49.38), **0.34 s after the last event**. The invocation's completion did not touch the history, and nothing announced it in the 21 s the stream stayed open afterwards.

  Findings over the three runs:
  1. **Events are sometimes doubled.** In the first run every change came as two identical `history_update`s about 5 ms apart; in the second only the last did; in the third none did. A consumer has to coalesce; a per-analysis floor (section 4.2, point 3) does it.
  2. **A one-job run gave three bursts**: outputs created, job running, job terminal. A wake-up per burst is three extra syncs per job, not one per event.
  3. **Delay is 0.4 to 2.8 s**, about 2.5 to 2.7 s for the six actions timed exactly. That fits the audit monitor's 2 s polling fallback (`history_audit_monitor_poll_interval`, section 3) more than PostgreSQL `LISTEN`, but that is **inferred**: galaxy-dev's database and monitor set-up were not checked. Against today's 30 s tick it still cuts the wait from 15 s on average to about 2 s.
  4. **The terminal state was visible when its event arrived**: an event-woken sync at 44.90 would read the job and invocation already terminal.
  5. **An invocation's completion is not announced on 26.1.** In the successful run the invocation went `scheduled` → `completed` about 3 s after its last job finished, after the last `history_update`, with no event of its own (third run). A sync woken by that last event would read every job `ok` and the invocation still `scheduled`, and nothing would wake it again before the safety-net poll. In the failed runs the two fell within one poll second, so they looked simultaneous. Consequence for the design (section 4.2): when a sync finds every job terminal but the invocation not, it should ask for a follow-up sync a few seconds later (set `sync_requested_at` again, or keep a short poll for that analysis) instead of waiting for an event. On 27.0, `invocation_update` would cover this (section 3).
  6. **The first two jobs failed for an infrastructure reason**, not the probe: SatelliteFinder's Singularity image was missing on galaxy-dev (`lstat /pasteur/helix/services/galaxy-dev/home/galaxy/singularity: no such file or directory`, exit 255). The third run, after the fix, ended `ok` with the same event pattern: three bursts per job.
- **The `x-api-key` header on `/api/events/stream`.** Read in the shared auth dependency, never exercised against a server.
- **Latency.** Galaxy claims "sub-second"; three runs on galaxy-dev measured 0.4 to 2.8 s (above).
- **Whether a workflow invocation's own transitions raise `history_update`.** The code and tests read cover uploads and ownership.
- **That Node 24's `fetch` keeps a stream open past its body timeout while only comments arrive.** Expected from the 30 s keepalive and undici's defaults; not run.
- **Whether Galaxy plans to backport `invocation_update` and `job_update` to a 26.x release.** `release_26.2` does not have them, and nothing read says it will.

## 7. Sources

Galaxy source (local clone, `git fetch origin` 2026-12-10; `release_26.1` `9b04eb601d`, `release_26.2` `5232a03ea0`, `dev` `8dfca037ce`, tags `v26.0.0`, `v26.0.2`, `v26.1.0` `88a871b769`, `v26.1.2` `391641a4e1`):

- `lib/galaxy/webapps/galaxy/api/events.py`, `services/events.py`, `services/notifications.py`, `api/__init__.py`
- `lib/galaxy/managers/{sse,sse_dispatch,history_audit_monitor,change_events,configuration,notification}.py`
- `lib/galaxy/queue_worker/__init__.py`, `lib/galaxy/app/__init__.py`, `lib/galaxy/jobs/__init__.py`
- `lib/galaxy/model/triggers/update_audit_table.py`, `lib/galaxy/model/migrations/alembic/versions_gxy/b8d5e2f9a1c7_*.py`
- `lib/galaxy/config/schemas/config_schema.yml`, `lib/galaxy/schema/notifications.py`, `lib/galaxy/version/__init__.py`
- `lib/galaxy_test/base/sse.py`, `test/integration/test_history_sse.py` (dev and 26.1)
- `client/src/composables/useNotificationSSE.ts`, `client/src/stores/{historyStore,notificationsStore,entryPointStore}.ts`
- `doc/source/admin/sse_updates.md` (26.1), `doc/source/dev/sse_events.md` (dev), `doc/source/releases/26.1_announce.rst`

Galaxy pull requests (read with `gh pr view`):

- https://github.com/galaxyproject/galaxy/pull/22513 "Server-Sent Events for history + notification updates", merged 2026-04-30, milestone 26.1
- https://github.com/galaxyproject/galaxy/pull/25003 "Send invocation_update and job_update SSE events", merged 2026-11-23, milestone 27.0
- https://github.com/galaxyproject/galaxy/pull/25299 "Keep invocation SSE states from going back when updates arrive late", merged 2026-12-09
- https://github.com/galaxyproject/galaxy/pull/24738 "Update the storage usage live when it changes on the server", merged 2026-11-24
- https://github.com/galaxyproject/galaxy/pull/23798 (end SSE streams when a worker drains), https://github.com/galaxyproject/galaxy/pull/23488 (unique server names)

GaaS source (`329e9f6ce7`): `packages/nuxt-galaxy/src/module.ts`; `src/runtime/server/{tasks/galaxy/sync-analyses.ts, utils/grizzle/sync/analysis.ts, utils/grizzle/analyses.ts, utils/galaxy.ts, utils/taskRunRegistry.ts, plugins/syncShutdown.server.ts, api/db/analyses/[id]/sync.post.ts, db/schema/galaxy/{analyses,histories,jobs}.ts}`; `src/runtime/app/composables/useSupabaseRealtime.ts`; `packages/blendtype/src/{galaxy,galaxyCall,invocations}.ts`; `CONTEXT.md`; `AGENTS.md`, `packages/nuxt-galaxy/AGENTS.md`, `packages/blendtype/AGENTS.md`; `docs/research/2026-11-08-sync-refactor-effect-v4.md`, `docs/research/2026-10-19-multiple-galaxy-instances.md`.

Effect v4.1.2 source (`repos/effect/packages/effect/src`): `encoding/Sse.ts`, `http-api/HttpApiClient.ts`, `http/HttpClientResponse.ts`, `Stream.ts`.
