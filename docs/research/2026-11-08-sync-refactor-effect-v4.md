# Refactoring the sync with Effect v4 and the database

Research note, 2026-11-08. A read-only investigation for the refactor after #41, so nothing here is decided.

**Since decided (2026-11-08).** Rémi answered the open questions of section 8 the same day, and the work was filed as #237 (a stored Sync request, before #41), #238 (time limits and the lock, which opens with a grilling session), #239 (concurrency and keyset paging) and #240 (backoff for every failure). The tickets hold the decisions; where they differ from this note, the tickets win. In short:

1. The endpoint stores the request in `analyses.sync_requested_at`; a request is not sync state.
2. Outputs are MB-sized: 60 s per Galaxy call, 5 min per analysis, a 7 min lease, all module options.
3. `syncConcurrency` defaults to 4, as fibers in the one task run.
4. Every failure backs off, capped at about 10 min; nothing stops for good.
5. No second Node server is planned, so no claim query.
6. #237 lands before #41.

The per-call timeout lives in blendtype, off by default, and only the sync turns it on.

Citation conventions:

- GaaS code is cited as `path:line` from the repository root, at `1738e2723f`. Installed third-party code is cited by its path under `node_modules/.pnpm/` (nitropack 2.13.4, ofetch 1.5.1).
- Effect v4 is cited as `packages/effect/src/...:line @ 4.1.2 (d9101fc)`, read from a shallow clone of `github.com/Effect-TS/effect` `main` taken on 2026-11-08. Its `packages/effect/package.json` reads `4.1.2`, and npm's `latest` dist-tag for `effect` and `@effect/sql-pg` is `4.1.2`, so this is the release #41 will install. The archived `effect-smol` repository was not used.
- Effect v3 is cited as `repos/effect/packages/effect/src/...:line @ 3.22.0`, the copy the lockfile names.
- Drizzle is cited from `repos/drizzle-orm/drizzle-orm/src/...` at `1.0.0-rc.4`, the version installed.
- Web sources are linked where they are used and listed again in section 9.
- **Unverified** marks a claim that no primary source confirmed.
- **Inferred** marks a conclusion drawn from source that was read but never run.

## 1. The question, and a short answer

> How should nuxt-galaxy's analysis sync (Galaxy → Supabase/Postgres) be refactored using Effect plus the database, given that the codebase will migrate from Effect v3 to v4 under #41? Which parts are Effect's job and which are the database's?

**The split.**

- **The database decides who may sync which analysis, and what is due.** That covers the lease on an analysis, a request for a sync made from the analysis page, and the backoff after a failure. These must survive a restart and hold across several server processes, and only the database is shared by every process. It already does this with a lease row (`galaxy.sync_locks`), and the lease row is the right primitive here, because the sync reaches Postgres through PostgREST, where no session outlives one call (section 4).
- **Effect bounds and cleans up the work inside one process.** That covers how long one sync may run, interrupting it when that time is up, releasing the lease whatever happens, how many analyses sync at once, and retrying one Galaxy call. Each of these is one combinator in v4 (`Effect.timeout`, `Effect.acquireRelease`, `Effect.forEach` with `concurrency`, `Effect.retry`). None needs a v4-only feature: v3.22 has all of them. Writing them now would mean writing them twice, which is the reason to wait for #41.

**The gaps.** All five gaps listed in the brief are real in the source. B is milder than stated: Node's fetch fails a silent connection after 300 s, so the sync stalls for minutes rather than forever (section 2). Two more turned up while reading: the persisted backoff is too short to skip even one tick, and the batch's offset paging skips rows.

**Recommended target** (section 5):

1. A token on the lease. Acquire returns a token and release deletes only its own row. A per-analysis `Effect.timeout` shorter than the lease's lifetime means the lease cannot expire while its holder still runs, so no lease renewal is needed.
2. The lease becomes a scoped resource: `Effect.acquireRelease` wrapped in `Effect.scoped`, inside the timeout.
3. A sync requested from the analysis page sets a `sync_requested_at` column on the analysis, and `runTask` only wakes the task. This fixes the request that is dropped today, survives a restart, and keeps the scheduled task the only writer of sync state.
4. `Effect.forEach(due, syncOne, { concurrency: n })`, where each item folds its own failure, because `forEach` stops at the first failure.
5. The Nitro scheduled task stays. A `close` hook aborts the running effect through `runPromise`'s `signal`, so leases are released on a graceful shutdown.

**Scope of #41.** The brief's leaning holds, with one change of reason. Threading the `AbortSignal` through blendtype's `tryPromise` calls fits #41, but not because v4 needs it: v3 already hands the signal over (section 3). It fits because #41 already wraps every Galaxy call to count it for the wide event, and the signal belongs in that same wrapper. Everything else becomes separate tickets after #41. The lease token and the request column involve no Effect API at all, so the request fix (gap A, the one users see) could land before #41 if Rémi wants it sooner (section 7).

## 2. The current design, and each gap checked

### 2.1 What runs

- **Schedule.** `scheduledTasks: { '*/30 * * * * *': ['galaxy:sync-analyses'] }` (`packages/nuxt-galaxy/src/module.ts:403`). A scheduled run gets the payload `{ scheduledTime }` (`nitropack/dist/runtime/internal/task.mjs:47-49`), so `analysisId` is undefined and the task takes the batch path.
- **Batch.** `packages/nuxt-galaxy/src/runtime/server/tasks/galaxy/sync-analyses.ts:73-111` pages through analyses where `is_sync = false` or the state is non-terminal, and `next_sync_at` is null or past, ordered by `next_sync_at`, with offset paging of `batchSize` (default 20, `module.ts:217`). It syncs each one in a `for` loop with `yield*` (`:94-109`).
- **Single analysis.** With `payload.analysisId`, the task looks the analysis up and syncs only that one (`sync-analyses.ts:40-66`), whatever its state.
- **Sync of one analysis.** `syncAnalysisEffect` (`packages/nuxt-galaxy/src/runtime/server/utils/grizzle/sync/analysis.ts:250-549`) takes the lease, reads the invocation (and the jobs summary when the invocation is not terminal), writes the analysis, the monitoring record's outcome and the jobs, copies output datasets into storage, and marks the history. The whole body is `Effect.scoped` (`:498`), retried up to `maxRetries` (3) times on a transient error with an exponential schedule capped at `retryMaxDelayMs` (`:504-512`). After the retries run out, it writes `sync_attempts + 1` and `next_sync_at = now + min(base · 2^attempts, max)` (`:518-547`).
- **Lease.** `galaxy.acquire_sync_lock(p_analysis_id, p_ttl_seconds)` inserts into `galaxy.sync_locks`, or takes over the row only when its `expires_at` has passed, and returns a boolean (`packages/nuxt-galaxy/src/runtime/server/db/migrations/20260808071319_smart_tyrannus/migration.sql:9-29`). The TTL defaults to 900 s (`module.ts:216`). `releaseSyncLock` deletes by `analysis_id` (`.../sync/lock.ts:60`).
- **Database access.** Every read and write in the sync goes through supabase-js with the service-role key, so through PostgREST (`.../grizzle/supabase.ts:91-113`). **A direct Postgres connection also exists:** `useDrizzle()` opens postgres.js on `galaxy.drizzle.databaseUrl` (`packages/nuxt-galaxy/src/runtime/server/utils/drizzle.ts:24-34`), whose default is the local Supabase database on port 54322, not the pooler (`module.ts:211`). The local `supabase/config.toml` has `[db.pooler] enabled = false` and `major_version = 15` (`packages/nuxt-galaxy/supabase/config.toml:42-45`).
- **Running the effect.** `runTaskEffect` ends in `Effect.runPromise(...)` with no options, so no `signal` (`packages/nuxt-galaxy/src/runtime/server/utils/evlog-effect.ts:190`, `:206-208`).
- **Galaxy client.** `GalaxyFetch.Live` is `$fetch.create({ headers, baseURL })` with no `timeout` (`packages/blendtype/src/galaxy.ts:44-51`). Each call is `Effect.tryPromise({ try: () => fetchApi(...) })`, whose `try` takes no argument (for example `packages/blendtype/src/galaxy.ts:156-159`, `packages/blendtype/src/invocations.ts:21-22`). blendtype's `withRetry` retries 429 and 503 three times, from 100 ms (`galaxy.ts:114-134`).

### 2.2 The gaps

| | Claim | Verdict | Evidence |
|---|---|---|---|
| A | A sync requested while a batch runs is dropped, yet the endpoint answers 202 "queued" | **Confirmed** | `runTask` returns the running promise when `__runningTasks__[name]` is set and never reads the new payload (`nitropack/dist/runtime/internal/task.mjs:18-20`). The endpoint fires `runTask` without awaiting it and answers `{ status: 'queued' }` with 202 (`.../api/db/analyses/[id]/sync.post.ts:69-73`). The analysis page then shows "Sync queued" (`packages/ui/app/pages/analyses/[analysisId].vue:90-96`). The batch may still pick the analysis up if it is due, but not one that is already synced and terminal, which only the single path would sync. Nitro's own docs state the rule: "all concurrent callers, even those passing different payloads, share the result of the first in-flight run" ([Nitro tasks](https://nitro.build/guide/tasks)). |
| B | No timeout on Galaxy calls, so a hung request wedges every later tick until restart | **Confirmed, milder than stated** | Neither ofetch nor blendtype sets a timeout (`galaxy.ts:44-51`; ofetch arms its own timer only when `options.timeout` is set and no `signal` is passed, `ofetch/dist/shared/ofetch.CWycOUEr.mjs:261-271`). The wedge is real: `__runningTasks__[name]` is cleared only in the `finally` after the promise settles (`task.mjs:35-41`), so every tick shares one pending promise. But "forever" holds only for a body that trickles in. ofetch uses `globalThis.fetch` on Node (`ofetch/dist/node.mjs:26`), that is undici, whose `headersTimeout` and `bodyTimeout` default to 300 s ([undici Client docs](https://github.com/nodejs/undici/blob/main/docs/docs/api/Client.md)). **Unverified** that Node 24.18's bundled undici uses those same defaults for the global fetch. **Inferred** worst case: one silent GET fails after 300 s, ofetch retries it once (a failure with no response counts as 500, `ofetch.CWycOUEr.mjs:171-178`), and its "fetch failed" message matches `isTransientError` (`analysis.ts:36-48`), so the whole sync runs up to four times. That is about 40 minutes for one analysis, while every other analysis waits. |
| C | Release deletes by `analysis_id` with no owner token and no renewal, so a sync that outlives the TTL can delete another worker's lease | **Confirmed, latent on one instance** | `lock.ts:60` deletes by `analysis_id` alone, and nothing renews `expires_at`. On one process this cannot happen yet, because `runTask`'s dedupe already lets only one sync run at a time, so nothing else claims an expired lease. It becomes real with `node_cluster` (each worker imports `node-server.mjs`, which starts its own schedule runner: `nitropack/dist/presets/node/runtime/node-cluster.mjs:48-54`, `node-server.mjs:42`), with a second server, or once one process syncs several analyses at a time. |
| D | The batch is serial | **Confirmed** | `for … yield*` at `sync-analyses.ts:94-109`. |
| E | Between acquiring the lease and `addFinalizer` there is a window where an interruption leaks the lease | **Confirmed, latent** | `acquireSyncLock` returns at `analysis.ts:260`, a log and a branch run, and the finalizer is registered at `:265`. An interruption in between, or during the RPC itself after the database has committed, leaves the row until its TTL ends. Nothing interrupts the task today (no timeout, and `runPromise` has no signal), so the window is never hit. A timeout would make it real. `acquireRelease` runs the acquire uninterruptibly and registers the release in the same step: `internal/effect.ts:4240-4256 @ 4.1.2` (`uninterruptibleMask`, then `tap(acquire, scopeAddFinalizerExit)`), and likewise `repos/effect/.../internal/fiberRuntime.ts:1681-1690 @ 3.22.0`. |

Two more, found while reading:

- **F. The persisted backoff never skips a tick (Inferred).** With the defaults (`retryBaseDelayMs` 200, `retryMaxDelayMs` 2000, `module.ts:219-220`), `next_sync_at` is at most 2 s ahead (`analysis.ts:525-526`), while the schedule ticks every 30 s. A Galaxy that answers 503 is therefore asked again on every tick. A non-transient failure, such as a 404 for an invocation or "Ownership mismatch", writes no `next_sync_at` at all (`:519-521`), so it fails again on every tick without end.
- **G. Offset paging skips analyses (Inferred).** The batch moves `offset` forward by a page (`sync-analyses.ts:110`) while the rows it has just synced drop out of the filter: a terminal sync sets `is_sync = true` (`analysis.ts:339`), and a backoff moves `next_sync_at` ahead. So the second page starts past rows that have not been read. They are picked up on a later tick, so the cost is delay rather than loss.

## 3. Effect v4 APIs the refactor uses

| v3 (3.22.0) | v4 (4.1.2) | v4 status | Source |
|---|---|---|---|
| `Effect.acquireRelease(acquire, release)`, acquire uninterruptible | Same name. Adds `options.interruptible`, default false. `release(a, exit)` | stable | `Effect.ts:6868`; `internal/effect.ts:4240-4256` |
| `Effect.addFinalizer`, `Effect.scoped` | Same names | stable | `Effect.ts:7055`, `:6753` |
| `Effect.timeout(d)`, fails with `Cause.TimeoutException` | `Effect.timeout(d)`, fails with `Cause.TimeoutError`; "If the timeout wins, the source effect is interrupted" | stable | `Effect.ts:4783`; rename map `migration/v3-to-v4.md:9139` |
| `Effect.timeoutFail` | Removed. Use `Effect.timeoutOrElse({ duration, orElse: () => Effect.fail(...) })` | stable | `Effect.ts:4862`; `v3-to-v4.md:10293` |
| `Effect.timeoutOption` | Same | stable | `Effect.ts:4824` |
| `Effect.forEach(xs, f, { concurrency, discard })` | Same shape. "If any effect fails, the iteration stops immediately (short-circuiting)" | stable | `Effect.ts:746`, `:798` |
| `Effect.makeSemaphore(n)`, `sem.withPermits(k)` | `Semaphore.make(n)` in `effect/Semaphore`, and `Semaphore.withPermits(sem, k)` | stable | `Semaphore.ts:424`, `:475`; `v3-to-v4.md:10175` |
| `FiberMap` / `FiberSet` / `FiberHandle` | Same modules. `FiberMap.run` keeps `onlyIfMissing` and `propagateInterruption` | stable | `FiberMap.ts:783`, `FiberSet.ts:489`, `FiberHandle.ts:599` |
| `Queue.unbounded`, `Queue.offer`, `Queue.take` | Same names. A queue gains an error type, ends with `Queue.end`, and is no longer an Effect subtype, so use `Queue.take` explicitly | stable | `Queue.ts:647`, `:682`, `:1496`; `v3-to-v4.md:13388-13400` |
| `Schedule.exponential(base)` | `Schedule.exponential(base, factor = 2)` | stable | `Schedule.ts:885` |
| `Schedule.jittered` | Same, a fixed range of 0.8 to 1.2 | stable | `Schedule.ts:1133`; `v3-to-v4.md:14194` |
| `Schedule.delayed(f)` (used for the cap at `analysis.ts:506`) | `Schedule.modifyDelay(meta => Effect.succeed(...))`, which is effectful | stable | `Schedule.ts:1082`; `v3-to-v4.md:14164` |
| `Schedule.intersect(Schedule.recurs(n))` | `Schedule.max([a, b])`, or `Effect.retry({ schedule, times, while })` | stable | `Schedule.ts:638`, `:1211`; `v3-to-v4.md:14190` |
| `Schedule.upTo` | Same, caps total elapsed time | stable | `Schedule.ts:1339` |
| `Effect.retry({ schedule, while })` | Same option names, plus `times` and `until`. A cause holding a defect is not retried | stable | `Effect.ts` `retry`; `v3-to-v4.md:10245` |
| `ManagedRuntime.make(layer)` | Same; `runPromise(effect, options)`, `dispose(): Promise<void>` | stable | `ManagedRuntime.ts:193`, `:220`, `:325` |
| `Effect.fn("name")(function* …)` (since 3.11) | Same, plus pipeable steps `(effect, ...args) => …` after the body | stable | `Effect.ts:14869` |
| `Context.Tag("id")<Self, Shape>()` | `Context.Service<Self, Shape>()("id")` | stable | `Context.ts:209`; `migration/services.md` |
| `Data.TaggedError` | **Still exists** in v4 (`Data.ts:777`). `Schema.TaggedError<Self>()("Tag", fields)` is the schema-backed choice, not a forced rename | stable | `Data.ts:777`; `Schema.ts:17947` |
| `Effect.catchAll` | `Effect.catch` (exported as `catch_ as catch`) | stable | `Effect.ts:2760`, `:2802`; `v3-to-v4.md:10025` |
| `Effect.either` | `Effect.result` (the codebase now folds with `Effect.exit`, which is unchanged) | stable | `Effect.ts:2365`, `:2455`; `v3-to-v4.md:10079` |
| `Effect.fork` / `forkDaemon` | `Effect.forkChild` / `forkDetach` | stable | `Effect.ts:8935`, `:9069`; `v3-to-v4.md:10115-10119` |
| `Logger.replace`, `Logger.minimumLogLevel` (used in `evlog-effect.ts:191-193`) | `Logger.layer([...])` replaces the whole set; minimum level is `References.MinimumLogLevel` | stable | `v3-to-v4.md:12070`, `:12082` |
| `Effect.tryPromise({ try: (signal) => … })`: the signal exists only when `try` declares a parameter | Same rule (`callbackOptions(..., f.length !== 0)`); interruption calls `controller.abort()`. The default error is now `Cause.UnknownError` | stable | v4 `internal/effect.ts:1164-1193`, `:1206-1256`; v3 `repos/effect/.../internal/core-effect.ts:1686` |
| `Effect.runPromise(effect, { signal })` | Same. `RunOptions` has `signal`, `scheduler`, `uninterruptible`, `onFiberStart` | stable | `Effect.ts:9185-9190`, `:9408` |

What this means for the design:

- **Every primitive the refactor needs already exists in v3.22.** v4 renames some of them (`Semaphore.make`, `timeoutOrElse`, `Schedule.modifyDelay`, `Context.Service`) and changes nothing about how they behave here. Writing the refactor before #41 would only be redone in #41.
- **A timeout already unblocks the sync without the signal.** Without a parameter on `try`, interruption simply abandons the promise: the fiber moves on, but the socket stays open until undici gives up. The signal is what closes the socket. ofetch does not retry an abort it did not cause (`isAbort`, `ofetch.CWycOUEr.mjs:171`), so an aborted call is not sent again. One catch: once a signal is passed, ofetch ignores its own `timeout` option (`:261`), so a per-call timeout has to be Effect's (`Effect.timeout`) rather than ofetch's.
- **v4 keeps the process alive while a fiber waits.** The runtime holds a keep-alive timer (`migration/fiber-keep-alive.md`). A long-lived worker fiber must therefore be interrupted on shutdown, or Nitro waits out its 30 s shutdown timeout (`nitropack/dist/runtime/internal/shutdown.mjs:6`). **Inferred, and refuted by measurement:** in 4.1.2 the keep-alive applies only to `runMain`; a script using `runPromise` exited after 7–11 ms while a fiber waited (`docs/research/2026-11-08-effect-v4-migration.md`, section 10). It bears only on the long-lived worker fiber this note already rejects, so no ticket changes.
- **evlog's Effect adapter** (`evlog/effect`, beta, peer `effect ^4.1.1`, per #41) is orthogonal to this design. The sync's `Effect.annotateLogs` trace fields and `Effect.log*` calls carry over whichever logger #41's spike settles on.

## 4. Database options

### 4.1 What Postgres and Supabase offer

- **A lease row (today).** An ordinary row with `expires_at`, taken by `INSERT … ON CONFLICT … DO UPDATE … WHERE expires_at <= now()`. It works through any connection, PostgREST included, because each call commits on its own. A crashed holder blocks the analysis until the TTL passes. Without a token, a holder that has lost its lease cannot tell (gap C). A **fencing token** is the standard fix: the lock hands out a value that only increases, and whatever the holder writes to rejects a token lower than one it has already seen ([Kleppmann 2016](https://martin.kleppmann.com/2016/02/08/how-to-do-distributed-locking.html)). Checking the lease just before a write is not enough, because a pause can come after the check (same source).
- **Advisory locks.** A session-level lock "is held until explicitly released or the session ends" and does "not honor transaction semantics". A transaction-level lock is "automatically released at the end of the transaction" ([PostgreSQL 18, 13.3.5](https://www.postgresql.org/docs/18/explicit-locking.html#ADVISORY-LOCKS); the same text is in [the 15 docs](https://www.postgresql.org/docs/15/explicit-locking.html), the local major version). Through PostgREST each request is its own transaction, so only an `xact` lock is possible there, and it is gone when the RPC returns, too short to cover a sync that makes many calls. Supabase's transaction-mode pooler (port 6543) loses "session-level advisory locks" between transactions. Session mode (5432) and a direct connection keep them ([Supabase, Connecting to Postgres](https://supabase.com/docs/guides/database/connecting-to-postgres)).
- **`SELECT … FOR UPDATE SKIP LOCKED`.** "Skipping locked rows provides an inconsistent view of the data, so this is not suitable for general purpose work, but can be used to avoid lock contention with multiple consumers accessing a queue-like table" ([PostgreSQL 18, SELECT, The Locking Clause](https://www.postgresql.org/docs/18/sql-select.html#SQL-FOR-UPDATE-SHARE); also in [15](https://www.postgresql.org/docs/15/sql-select.html)). The row lock lasts only as long as the transaction. For a sync that runs minutes of HTTP calls, SKIP LOCKED is therefore useful only to *claim* rows quickly inside one short transaction that also writes a lease. Holding the transaction open for the whole sync would be wrong.
- **Supabase Cron (`pg_cron`).** Jobs run SQL, database functions, or HTTP requests, "anywhere from every second to once a year" ([Supabase Cron](https://supabase.com/docs/guides/cron)). It could call a GaaS endpoint in place of Nitro's croner. **Unverified:** whether the local Supabase image enables it without setup, and which HTTP extension (`pg_net`) it uses for that.
- **Supabase Queues (`pgmq`).** "A Message is delivered exactly once to a consumer within a customizable visibility window", with `send`, `read` (taking a visibility timeout), `pop`, `archive` and `delete` ([Supabase Queues](https://supabase.com/docs/guides/queues), [API](https://supabase.com/docs/guides/queues/api)). **Unverified:** availability in the local CLI image.

### 4.2 How to reach the database from the sync

| Route | Can it hold a lock across a sync? | Cost |
|---|---|---|
| **supabase-js / PostgREST (today)** | Only a lease row, committed per call | None, it is in place. Each lease step needs an RPC, with `REVOKE EXECUTE … FROM PUBLIC` per the routine rule in `packages/nuxt-galaxy/AGENTS.md`. |
| **Drizzle on postgres.js (`useDrizzle`, already used by routes)** | Yes. `db.transaction` for a claim with `.for('update', { skipLocked: true })` (`pg-core/query-builders/select.ts:1039`, `select.types.ts:161-168`). A session advisory lock needs one reserved connection per sync in flight (postgres.js `reserve`, **Unverified** under Drizzle) | Direct URL or session pooler only. Some sync writes would then use a second client beside supabase-js. |
| **Drizzle's `effect-postgres` driver** | Same as above, with `transaction` returning an Effect (`effect-postgres/session.ts:77-93`, via `client.withTransaction`) | Ships in the **installed** `drizzle-orm@1.0.0-rc.4` (`node_modules/.../drizzle-orm/effect-postgres/`). Peers `effect >=4.0.0-beta.83` and `@effect/sql-pg`, so it becomes usable only after #41. Drizzle 1.0 is itself an RC. |
| **`@effect/sql-pg` 4.1.2 directly** | Yes: `sql.reserve` (a scoped connection, `effect/src/sql/SqlClient.ts:62`), `withTransaction` (`:130`), `afterCommit`, and `listen`/`notify` (`packages/sql/pg/src/PgClient.ts:68-71`) | `@stability unstable` (`SqlClient.ts:9`; the `effect/sql` modules are unstable per `MIGRATION.md`). Its own wire protocol, with no `pg` or `postgres` runtime dependency (`packages/sql/pg/package.json`). A third database client. |

### 4.3 Which fits

The deployment is one Node process today, possibly several later (a second server, or `node_cluster`), with no production data, so a schema change costs nothing.

- **Keep the lease row and add a token.** It is the only option that works through every route above, including the transaction pooler and PostgREST. It survives several processes, and an operator can read it in a table. The one thing it cannot do is release itself when a holder crashes, and the TTL already covers that. The token closes gap C. A per-analysis timeout below the TTL removes the need to renew the lease (section 5.2).
- **Not session advisory locks.** They release on a crash, which is attractive, but they hold one connection per sync in flight, need a direct or session-mode connection, and still leave the sync's writes on another client with no fencing. Nothing GaaS does today needs them.
- **Claim with one RPC later, not now.** A `claim_due_analyses(limit, ttl)` function that selects due analyses `FOR UPDATE SKIP LOCKED` and inserts their leases in the same statement replaces the offset paging (gap G) and the one acquire RPC per analysis. It is worth it once more than one process syncs. **Inferred:** it can run as a PostgREST RPC, since the claim and the lease commit together.
- **Not pgmq, not pg_cron, for now.** The analysis row is already the natural queue item: there is one pending request per analysis at most, and a column on that row holds it without a second store. pg_cron would replace a scheduler that works with one that needs an HTTP extension and a public endpoint. Both stay open if GaaS ever runs on a host with no long-lived Node process.

## 5. Recommended target design

### 5.1 Who owns what

| Concern | Owner | Mechanism |
|---|---|---|
| Which analyses are due | Database | `is_sync`, state, `next_sync_at`, and a new `sync_requested_at` |
| Who may sync an analysis | Database | Lease row with a token (`acquire_sync_lock` returns `uuid \| null`, `release_sync_lock(id, token)`) |
| Backoff across ticks | Database | `sync_attempts`, `next_sync_at`, written only by the task |
| How long one sync may run | Effect | `Effect.timeout(perAnalysis)`, checked against the TTL at module setup |
| Releasing the lease whatever happens | Effect | `Effect.acquireRelease` inside `Effect.scoped` |
| How many analyses sync at once | Effect | `Effect.forEach(…, { concurrency })` |
| Retrying one Galaxy call | Effect (blendtype) | `withRetry`, plus a per-attempt `Effect.timeout`, with the signal passed to ofetch |
| Stopping on shutdown | Effect plus Nitro | A `close` hook aborts an `AbortController` whose signal goes to `runPromise` |
| When the task runs | Nitro | The `*/30` schedule, and `runTask` as a wake-up |

### 5.2 The lease and the timeout

- `acquire_sync_lock(p_analysis_id, p_ttl_seconds) RETURNS uuid`: insert or take over an expired row with `token = gen_random_uuid()`, and return it, or `NULL` when a live lease is held. `release_sync_lock(p_analysis_id, p_token)`: `DELETE … WHERE analysis_id = $1 AND token = $2`. Both need `REVOKE EXECUTE … FROM PUBLIC` and an entry in `test/server/db/routineRevokes.test.ts`'s view of the migrations.
- **The invariant that replaces renewal:** `perAnalysisTimeout + releaseMargin < syncLockTtlSeconds`, refused at module setup like the other sync options (`module.ts:230-241`). After the timeout the fiber is interrupted, the scope closes, and the release runs. So a lease can outlive its sync, but a sync cannot outlive its lease. **Inferred** caveats: Node's event loop can stall (GC, a synchronous hot loop), and a write already sent to PostgREST still lands after an interruption. That is the pause Kleppmann describes. A fenced write (`UPDATE analyses … WHERE id = $1 AND EXISTS (SELECT 1 FROM sync_locks WHERE analysis_id = $1 AND token = $2)`) closes it, but needs every sync write to become an RPC. That is not worth it until several processes run.
- The 900 s TTL leaves room for a per-analysis timeout of about 10 minutes. How long an output dataset copy (`output.ts:122-170`) may take is the number that decides it (open question 2).

### 5.3 A sync requested from the analysis page (gap A)

Three options were compared.

| Option | Survives restart | Several processes | Keeps the task the only writer of sync state | Cost |
|---|---|---|---|---|
| In-process set of pending ids, drained by the task | No | Only the process that took the request | Yes | Module state shared between the handler and the task. Lost on restart. |
| **Column on the analysis (`sync_requested_at`)**, written by the endpoint; `runTask` only wakes the task | Yes | Yes | Yes, if the request is counted as a request rather than sync state (below) | One column, one write in the endpoint, one clause in the due query |
| Queue table with SKIP LOCKED, or pgmq | Yes | Yes | Yes | A second store holding what the analysis row already holds |

**Recommendation: the column.**

- The endpoint, after its owner check, writes `sync_requested_at = now()` through Drizzle (server-side, so no new grant to an API role; see "Grant the API roles by hand" in `packages/nuxt-galaxy/AGENTS.md`). It then calls `runTask` as it does today, purely as a wake-up. The 202 and the "Sync queued" toast become true: the request is stored before the answer.
- The due query adds `OR sync_requested_at IS NOT NULL`. When the task syncs a requested analysis, it clears the column with `… WHERE sync_requested_at <= <time the sync started>`, so a request made during the sync is not lost.
- **The rule.** The sync contract says the scheduled task is "the sole mutator of sync state" (`docs/content/2.concepts/3.sync-contract.md`, Owner line, and `sync-analyses.ts:14-17`). The endpoint would write `sync_requested_at`. That is a request for a sync, not a result of one: it never touches `state`, `is_sync`, the lease, `sync_attempts` or `next_sync_at`. Under that reading the rule holds. The contract page needs one sentence saying so. Rémi decides whether that reading is acceptable (open question 1).
- To shorten the wait when a batch is running, the task can loop: after a batch, query again and stop when nothing is due. A request made during a batch is then served by the same run, rather than after up to 30 s.

### 5.4 Concurrency, retries and the backoff

- `Effect.forEach(due, syncOne, { concurrency: syncConcurrency, discard: true })`, with each `syncOne` folding its own `Exit` into the run's tally. `forEach` short-circuits on the first failure (`Effect.ts:746`), so an unfolded failure would interrupt every sibling.
- A module option `syncConcurrency` (default 1, to change nothing until it is raised). 4 is a gentle value for one Galaxy. A global semaphore on Galaxy calls is not needed while a single sync makes its calls one after another.
- **Remove the whole-sync `Effect.retry`** (`analysis.ts:504-512`). It re-runs everything from acquiring the lease, on top of blendtype's per-call retry and ofetch's own GET retry, so up to 2 × 4 × 4 = 32 attempts reach Galaxy for one call (Inferred). Retry the call (blendtype), and let a failed sync wait for a backoff on the next ticks.
- **Make the backoff longer than the tick** (gap F): for example base 30 s, cap 15 min, jittered, applied to non-transient failures too. That last part is a behaviour change, so it is open question 4.

### 5.5 The scheduler: keep the Nitro task

A worker fiber in a Nitro plugin (`ManagedRuntime.make(layer)`, `runtime.runFork(loop)`, `nitroApp.hooks.hook('close', () => runtime.dispose())`) is sound. Nitro calls `close` on SIGTERM and SIGINT and waits up to 30 s (`shutdown.mjs:6`, `:25`). It would give a resident `Queue` for wake-ups. But it gives up `nitro task run`, the task registered in `module.ts`, the docs and the Life of an analysis chart, and it gains nothing the task cannot do once:

- every call and every sync has a timeout (no run can wedge `__runningTasks__`), and
- a plugin keeps one `AbortController`, aborts it from the `close` hook, and `runTaskEffect` passes its `signal` to `Effect.runPromise(effect, { signal })` (`Effect.ts:9185-9190`), so shutdown interrupts the sync and the scopes release their leases.

Nitro's tasks are still experimental ([Nitro tasks](https://nitro.build/guide/tasks)). That is a reason to keep the sync logic in an Effect that does not depend on Nitro, as it is now, rather than a reason to leave the task.

### 5.6 Sketch in v4 idioms

Not compiled. The names follow section 3, and `Lease` and `SyncLeases` are placeholders.

```typescript
import { Context, Duration, Effect, Exit, Option, Schema } from 'effect'

// eslint-disable-next-line unicorn/throw-new-error -- Schema.TaggedError is a class factory, not a throw
class SyncLeaseError extends Schema.TaggedError<SyncLeaseError>()('SyncLeaseError', {
  message: Schema.String,
}) {}

interface Lease { readonly analysisId: number, readonly token: string }

class SyncLeases extends Context.Service<SyncLeases, {
  // galaxy.acquire_sync_lock: the token, or none when a live lease is held
  readonly acquire: (analysisId: number, ttl: Duration.Duration) => Effect.Effect<Option.Option<Lease>, SyncLeaseError>
  // galaxy.release_sync_lock: deletes only the row holding this token
  readonly release: (lease: Lease) => Effect.Effect<void, SyncLeaseError>
}>()('@nuxt-galaxy/SyncLeases') {}

// The lease as a scoped resource: the acquire cannot be interrupted, and the
// release is registered in the same step (closes gap E).
function leaseFor(analysisId: number, ttl: Duration.Duration) {
  return Effect.gen(function* () {
    const leases = yield* SyncLeases
    return yield* Effect.acquireRelease(
      leases.acquire(analysisId, ttl),
      held => Option.match(held, {
        onNone: () => Effect.void,
        onSome: lease => leases.release(lease).pipe(
          Effect.catch(error => Effect.logError('failed to release sync lease', { message: error.message })),
        ),
      }),
    )
  })
}

const syncOne = Effect.fn('syncOne')(
  function* (due: { id: number, ownerId: string }, config: SyncConfig) {
    const held = yield* leaseFor(due.id, config.leaseTtl)
    if (Option.isNone(held)) {
      yield* Effect.logDebug('sync lease held elsewhere, skipping')
      return 'skipped' as const
    }
    yield* syncAnalysis(due, held.value) // today's body, without the lease and the whole-sync retry
    return 'synced' as const
  },
  // The order matters: the timeout wraps the scope, so a timed-out sync
  // releases its lease before the timeout's failure is seen.
  (effect, due, config) => effect.pipe(
    Effect.scoped,
    Effect.timeout(config.perAnalysisTimeout), // < leaseTtl, refused at module setup
    Effect.annotateLogs({ analysisId: String(due.id), ownerId: due.ownerId }),
    Effect.exit, // one analysis's failure must not interrupt its siblings
  ),
)

const syncDue = Effect.fn('syncDue')(function* (config: SyncConfig) {
  const due = yield* selectDueAnalyses(config) // includes sync_requested_at IS NOT NULL
  const exits = yield* Effect.forEach(due, row => syncOne(row, config), {
    concurrency: config.concurrency,
  })
  return tally(due, exits) // counts and backoff writes, as the task does today
})

// In the task: a `close` hook aborts `shutdown`, which interrupts the run and
// closes every scope, releasing each lease.
// await runTaskEffect(taskLog, syncDue(config), { signal: shutdown.signal })
```

On the blendtype side, the change in #41 is one line per call, or one line in a shared wrapper:

```typescript
Effect.tryPromise({
  try: signal => fetchApi<GalaxyInvocation>(path, { method: 'GET', signal }),
  catch: error => createHttpError(error, 'invocation', invocationId),
})
```

## 6. What changes outside the code

- `packages/nuxt-galaxy/AGENTS.md`, "Keep the Life of an analysis page true", lists `sync.post.ts`, `analysis.ts`, `syncLockTtlSeconds` and `tasks/galaxy/sync-analyses.ts`. Every ticket below touches one of them, so each updates `docs/content/2.concepts/2.life-of-an-analysis.md` and its chart files. `docs/test/lifeOfAnAnalysis.test.ts` finds the sync's steps by the calls in its `SYNC_STEPS` table, so renaming `acquireSyncLock` fails it, and the table changes with the call.
- `docs/content/2.concepts/3.sync-contract.md` describes the lease (`Release` row: "deletes the row by `analysis_id`"), the on-demand path ("does not read or write `sync_locks`"; the endpoint's 202 body) and `Effect.scoped` + `addFinalizer`. Each ticket corrects its part of that page.
- The `api/db/analyses/[id]/sync` endpoint keeps its path, its statuses and its body, so the `endpoint-blast-radius` skill applies only to whoever changes what it writes.

## 7. In #41, and after it

**In #41: pass the signal through blendtype's `tryPromise` calls.** The brief's leaning, kept, for these reasons:

- It does not need v4: v3.22 already gives `try` a signal when it declares a parameter (`repos/effect/.../internal/core-effect.ts:1686`). So it is not a migration step.
- It still belongs in #41, because #41 already wraps every Galaxy call to count calls, durations, statuses and retries on the wide event (its "What blendtype would add" item 1). The signal goes into that same wrapper, and doing it in a second pass would touch the same 19 call sites again.
- It changes nothing until something interrupts a call, so it adds no new behaviour for #41's tests to cover beyond "an interrupted call aborts its request".
- Do not set ofetch's `timeout` in `GalaxyFetch.Live` in the same change: with a signal passed, ofetch ignores it (`ofetch.CWycOUEr.mjs:261`).

**After #41, as separate tickets**, in this order. Keeping them out of #41 also keeps #41 a migration, which its acceptance criteria assume.

1. **Store a requested sync (gap A).** `sync_requested_at`, the endpoint writes it, and the due query reads it. It uses no Effect API, so it could land **before** #41 if the toast's false promise matters sooner. It conflicts with #41 only in `sync.post.ts` and the task.
2. **Lease token (gap C).** Migration, two RPCs, `lock.ts`. It also uses no Effect API, and it is the precondition for 3.
3. **Timeout, scoped lease and shutdown (gaps B and E).** These must land together. A timeout without `acquireRelease` turns gap E from latent into real. This ticket also removes the whole-sync retry and adds the TTL check at setup.
4. **Concurrency and the claim (gaps D and G).** `forEach` with `concurrency`, and the claim RPC replacing offset paging. It comes after 3, since running several syncs that cannot time out multiplies the wedge.
5. **Backoff (gap F)**, if Rémi wants non-transient failures to back off too (open question 4).

One challenge to the leaning: tickets 1 and 2 do not depend on #41 at all. Leaving them until after it is a choice to avoid merge conflicts with #41's large diff in nuxt-galaxy, not a technical need.

## 8. Open questions for Rémi (answered: see the top of this note)

1. Is `sync_requested_at`, written by the endpoint, compatible with "the scheduled task is the sole mutator of sync state", read as "a request is not sync state"? Or should the endpoint stay out of the database and the task hold an in-process set, which a restart loses?
2. How long may one sync run before it is cut off? The largest output dataset GaaS copies decides it. The 900 s lease TTL caps it at roughly 10 minutes unless the TTL grows.
3. What default `syncConcurrency`: 1 (no change) or something like 4? Does the Pasteur Galaxy (22.05) have a rate limit worth respecting?
4. Should a non-transient failure (an invocation Galaxy no longer has, an ownership mismatch) back off, or stop after N attempts with a visible state, rather than retrying every 30 s without end as today (gap F)?
5. Is a second Node process (`node_cluster`, or two servers) planned? If not, the claim RPC (ticket 4's second half) can wait.
6. Should ticket 1 (the requested-sync fix) land before #41, since it touches no Effect API and is the only gap a user sees?

## 9. Sources

Effect and Drizzle source:

- Effect v4: `https://github.com/Effect-TS/effect`, `main` at `d9101fc` (2026-11-08), `packages/effect` 4.1.2. Files read: `MIGRATION.md`, `migration/v3-to-v4.md`, `migration/fiber-keep-alive.md`, `migration/runtime.md`, `migration/services.md`, `packages/effect/src/{Effect,Schedule,Semaphore,FiberMap,FiberSet,FiberHandle,Queue,ManagedRuntime,Context,Data,Schema}.ts`, `packages/effect/src/internal/effect.ts`, `packages/effect/src/sql/SqlClient.ts`, `packages/sql/pg/{package.json,src/PgClient.ts}`.
- Effect v3: `repos/effect` at 3.22.0.
- Drizzle: `repos/drizzle-orm` at 1.0.0-rc.4, and the installed `drizzle-orm/effect-postgres/driver.d.ts`.
- Nitro: installed `nitropack` 2.13.4, `dist/runtime/internal/{task,shutdown}.mjs`, `dist/presets/node/runtime/{node-server,node-cluster}.mjs`.
- ofetch: installed 1.5.1, `dist/node.mjs`, `dist/shared/ofetch.CWycOUEr.mjs`.

Web:

- PostgreSQL 18, Explicit Locking, 13.3.5 Advisory Locks: https://www.postgresql.org/docs/18/explicit-locking.html#ADVISORY-LOCKS
- PostgreSQL 15, the same section: https://www.postgresql.org/docs/15/explicit-locking.html
- PostgreSQL 18, SELECT, The Locking Clause: https://www.postgresql.org/docs/18/sql-select.html#SQL-FOR-UPDATE-SHARE
- PostgreSQL 15, SELECT: https://www.postgresql.org/docs/15/sql-select.html
- Supabase, Connecting to Postgres: https://supabase.com/docs/guides/database/connecting-to-postgres
- Supabase Queues: https://supabase.com/docs/guides/queues and https://supabase.com/docs/guides/queues/api
- Supabase Cron: https://supabase.com/docs/guides/cron
- Nitro tasks guide: https://nitro.build/guide/tasks (it documents the `nitro/task` paths of Nitro 3; the behaviour cited matches nitropack 2.13.4's source)
- undici Client options: https://github.com/nodejs/undici/blob/main/docs/docs/api/Client.md
- Martin Kleppmann, "How to do distributed locking" (2016): https://martin.kleppmann.com/2016/02/08/how-to-do-distributed-locking.html
