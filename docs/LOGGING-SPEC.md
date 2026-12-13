# GaaS Logging Specification

This document is the authoritative reference for structured logging in the GaaS monorepo. It defines which logger to use on every surface, the shape of the wide events that are emitted, severity conventions, secret-redaction rules, and the resolution of known gaps from the original `feat/evlog` branch.

For high-level project conventions (stack versions, layer boundaries, testing rules), see [`AGENTS.md`](../AGENTS.md). For detailed logging questions, read this document first.

## Scope

These conventions apply to the seven GaaS logging surfaces:

1. **Server API routes and middleware** — `packages/nuxt-galaxy/src/runtime/server/api/**/*.ts` and `packages/nuxt-galaxy/src/runtime/server/middleware/**/*.ts`. Middleware logs as a server route does: `useLogger(event)`, a stable `handler`, and `user.id` once a user is known — a request refused before it reaches a route is the only record that refusal leaves
2. **Scheduled tasks / scripts** — `packages/nuxt-galaxy/src/runtime/server/tasks/**/*.ts`, `packages/nuxt-galaxy/bin/*.mjs`, and `packages/nuxt-galaxy/src/runtime/server/lib/*.ts`
3. **Client composables and components** — `packages/nuxt-galaxy/src/runtime/app/composables/**/*.ts`, `packages/ui/app/composables/**/*.ts`, `packages/ui/app/components/**/*.vue`, and the wiki's `packages/ui/app/{pages,layouts}/wiki/**/*.vue`. `packages/ui/app/utils/content/**/*.ts` is on no surface: the build-time hook in `packages/ui/nuxt.config.ts` imports it as well as `Ref.vue`, so it takes no logger and its callers log
4. **Module lifecycle and build-time scripts** — `packages/nuxt-galaxy/src/module.ts`, `packages/ui/nuxt.config.ts` build-time hooks, and similar module setup code
5. **Effect programs** — `packages/nuxt-galaxy/src/runtime/server/utils/**/*.ts`
6. **`blendtype`** — `packages/blendtype/src/**/*.ts`, which logs its lines through Effect's own logger and writes the wide event's Galaxy totals through `evlog/effect` (ADR 0010)
7. **Queries during server rendering** — a Pinia Colada query that fails while a page renders on the server, logged by `nuxt-galaxy`'s `packages/nuxt-galaxy/src/runtime/app/plugins/ssrQueryErrors.server.ts` onto the page request's wide event. An app logs nothing of its own for these

## Quick-start API snippets

### 1. Server API routes

```typescript
import { defineEventHandler } from 'h3'
import { runGalaxyEffect } from '../utils/evlog-effect'

export default defineEventHandler(async (event) => {
  const log = useLogger(event)            // auto-imported by evlog/nuxt
  log.set({ handler: 'workflows:list' })  // stable route identifier
  log.info('listing workflows')

  return runGalaxyEffect(
    event,
    getWorkflowsEffect().pipe(
      Effect.provide(useGalaxyLayer()),
    ),
  )
})
```

Wrap Galaxy/DB Effects with `runGalaxyEffect(event, effect)` so that `Effect.log*` calls are attached to the request logger.

### 2. Scheduled tasks / scripts

```typescript
import { createRequestLogger } from 'evlog'
import { defineTask } from 'nitropack/runtime/task'
import { runTaskEffect } from '../utils/evlog-effect'

export default defineTask({
  meta: { name: 'galaxy:sync-analyses' },
  run: async ({ payload }) => {
    const taskLog = createRequestLogger({
      operation: 'galaxy:sync-analyses',
      requestId: crypto.randomUUID(),
    })

    const result = await runTaskEffect(
      taskLog,
      Effect.gen(function* () {
        yield* Effect.logInfo('task started', { analysisId: payload?.analysisId })
        // ...
      }),
    )

    taskLog.emit({ status: result.failed > 0 ? 500 : 200 })
    return { result }
  },
})
```

Tasks do **not** emit a wide event automatically. Call `taskLog.emit({ status })` once at completion. Create a fresh `createRequestLogger` per run; never share task loggers across invocations.

Standalone scripts (e.g., `bin/migrate.mjs`) should call `initLogger({ env: { service: '...' } })` once at module load, then create a logger with `createRequestLogger({ operation: '...' })` and call `emit()` at the end.

The file drain is wired in `nuxt-galaxy`'s `evlog.server.ts` plugin, through evlog's two public drain paths, with one drain for both. Standalone loggers drain only through `initLogger`'s global drain, so the plugin calls `initLogger` with the drain synchronously; evlog's own Nitro plugin calls `initLogger` again once its config resolves and, since evlog 2.36.0, carries the drain already set into that call ([evlog issue 1033](https://github.com/evloghq/evlog/issues/1033)), so the file drain covers the start-up window — the migrations plugin's warning — and everything after. Request events never reach the global drain: evlog's Nitro plugin drains them through the `evlog:drain` hook, which the plugin also registers, so each event is written to the file once. An app's `evlog.config.ts` (its `drain`, `plugins`, `sampling`, `silent` and the rest) applies only from evlog's own `initLogger` call, once its plugin settles: an event emitted earlier, inside Nitro's plugin loop, such as the migrations warning, reaches the file drain alone and prints to the console whatever `silent` says. From then on the app's `drain` and `plugins` receive every event beside the file drain.

### 3. Client composables and components

In Nuxt apps extending the GaaS layers, `log` from `evlog/client` is auto-imported:

```vue
<script setup lang="ts">
log.info({ action: 'workflow:open', workflowId: props.workflowId })
</script>
```

Use an explicit import when the symbol is not in an auto-import context:

```typescript
import { log } from 'evlog/client'

log.warn({ action: 'summary_table:drop_failed', tag: 'SummaryTableView', table: name, error: String(e) })
log.error({ action: 'upload:failed', tag: 'useUploadFileToStorage', error: String(e) })
```

Prefer structured objects and serialize raw `Error` instances with `String(e)` or a helper before logging. Never pass API keys, tokens, or full user objects.

### 4. Module lifecycle and build-time scripts

For module setup and build-time diagnostics, use `@nuxt/kit`'s `logger`:

```typescript
import { defineNuxtModule, logger } from '@nuxt/kit'

const log = logger.withTag('nuxt-galaxy')

export default defineNuxtModule({
  setup(options, nuxt) {
    log.info('Registering Galaxy handlers')
  },
})
```

Runtime module wiring relies on `evlog/nuxt` configuration in `packages/nuxt-galaxy/src/module.ts`; do not create manual top-level evlog loggers in module setup.

### 5. Effect programs

Inside Effect programs, use the standard Effect logging APIs:

```typescript
import { Effect } from 'effect'

const program = Effect.gen(function* () {
  yield* Effect.logInfo('fetching workflows')
  yield* Effect.logDebug('pagination').pipe(Effect.annotateLogs({ page, limit }))
  yield* Effect.logWarning('slow response').pipe(Effect.annotateLogs({ durationMs }))
}).pipe(
  Effect.tapCause(cause => Effect.logError('galaxy request failed', cause)),
)
```

Execute these programs through `runGalaxyEffect` or `runTaskEffect`, which provide the request's or the task's logger as evlog's `EvlogLogger` service (`evlog/effect`) and install the `evlogEffectLogger` bridge as the only Effect logger: every line routes onto that wide event, debug included — evlog's request logger has a `debug` method of its own (since 2.31.0), so no level detours through the global logger. The global fallback is for a run with the bridge installed but no `EvlogLogger` in scope, as in a test. A bare `Effect.runPromise` installs no bridge: its lines print through Effect's default console logger and never reach evlog — its redaction or its drains either.

Identifiers go through `Effect.annotateLogs`, which the bridge writes flat on the event like any other field (#250), and a failure is logged as its `Cause`, which the bridge writes as `effectCause`. evlog's merge decides the rest: a later scalar under the same key replaces the earlier one, arrays concatenate, objects merge key by key, and an annotation whose value is `null` is skipped. A plain object or error passed beside the message is stringified into the message text, where no query can reach it.

Spans go under `effectSpans` as `{ label, startTime }`. Each line logged inside a span writes the span again, and evlog's merge concatenates arrays, so an event lists one copy of the span per line that ran inside it; nothing in `src` opens a span today. Where spans should live is #256's decision.

### 6. `blendtype`

`blendtype` writes two things onto the wide event, and neither goes through the
bridge. Its lines log through Effect's own logger, with their identifiers in
`Effect.annotateLogs`, and leave the destination to whoever runs it:

```typescript
yield* Effect.logInfo('[deleteHistoryEffect] deleted history').pipe(
  Effect.annotateLogs({ historyId, function: 'deleteHistoryEffect' }),
)
```

Standalone, the lines go to Effect's default logger. A host routes them by
replacing that logger, and `runGalaxyEffect` and `runTaskEffect` already do:
under `nuxt-galaxy` a `blendtype` line reaches the same request or task event
as the handler's, its annotations flat on the event like any other Effect
program's.

Its Galaxy totals it writes itself (ADR 0010): blendtype is the only place
that sees its own calls, so it records them once, for every consumer, through
`evlog/effect`'s `set()` and `EvlogLogger` — a dependency of its own, declared
from the catalog. `galaxy.calls` and `galaxy.upload` are defined in *The Galaxy
totals blendtype writes* below. The totals land on the same request or task
event the lines do, under `galaxy.*`, where a server route already reserves
the namespace (`galaxyGuard` writes `galaxy.access`); evlog's `set()` merges
objects key by key, so keys another part of the code set there survive. With
no `EvlogLogger` in context — blendtype run on its own — nothing is written,
and the calls and retries behave as before.

Pick each line's level with its `Effect.log*` variant, and keep secrets out of
the annotations as well as the message: the API key and a signed URL's query
string stay out of every line.

Log a failure by its message, as an `error` annotation, not as its `Cause`.
`blendtype` runs on the analysis sync path too, and a `Cause` is written as
`effectCause` with its stack trace, which the sync path may not carry (see
*Sync trace field allowlist* below). This is the one place `blendtype` departs
from §5.

An annotation named `error` collides with the wide event's own `error` field,
and the outcome depends on the line's level. On an error-level line evlog
writes that field from the line's message itself, after merging the context,
so the annotation cannot masquerade as the field; it still travels in the
line's `requestLogs` entry. On an info, warn or debug line the merge writes
the annotation straight into the field — a plain string where there was no
`error` at all, replacing the structured error an earlier error line left. So
name a non-error line's annotation for what it is — `stream-log.ts` logs its
stream errors as `streamError` — and never `error`.

### The Galaxy totals blendtype writes

Two fields, on the request or task event the calls and the upload ran under.
The calls' totals below are one sync's: a GET that Galaxy answered 503 twice
— ofetch's own internal retry — before the retry `withRetry` granted returned
a 200, then a dataset download whose body stalled after its headers arrived:

```json
{
  "galaxy": {
    "calls": {
      "count": 4,
      "retries": 1,
      "timeouts": 1,
      "totalMs": 2741,
      "slowestMs": 918,
      "statuses": { "503": 2, "200": 3 }
    }
  }
}
```

And the upload's fields, on the request event of the upload that did it —
its own `api/tools/fetch` call is under `galaxy.calls` beside them:

```json
{
  "galaxy": {
    "upload": {
      "sessionId": "f7a1c2e0-…",
      "bytes": 52428800,
      "retries": 0,
      "durationMs": 3129
    }
  }
}
```

| Field | Meaning |
|---|---|
| `galaxy.calls.count` | The Galaxy calls, one per attempt: a call that retried is two. A call an interruption cuts short — a shutdown, not a timeout — records nothing: its recording never ran; a timeout counts in `timeouts` instead. Opening Galaxy's event stream (`streamGalaxyEventsEffect`, #307) is not a call here: a connection meant to stay open has no duration to sum, so it is recorded nowhere in `galaxy.calls`, a refused open included, and its status is in no `statuses`. The caller holding the stream reports on it. |
| `galaxy.calls.retries` | The retries `withRetry` granted between attempts, by its own schedule and only for a 429 or a 503. |
| `galaxy.calls.timeouts` | The calls the config's `callTimeoutMs` cut short: a call whose answer never came, which answers with no status at all; one that had already received a response, which keeps that response's status in `statuses`; and a streamed body that stopped sending for the limit — a stall adds to `timeouts` only, its attempt having been counted when its headers settled, so its response is already in `statuses`. |
| `galaxy.calls.totalMs` | The sum of every attempt's time to settle, timed-out ones included. |
| `galaxy.calls.slowestMs` | The longest one attempt took. |
| `galaxy.calls.statuses` | How many responses came back with each status code, keyed as a string (`"200"`). ofetch's own internal GET retry (one per call, on 408/409/425/429/500/502/503/504) counts as the responses it made, so the statuses' sum can exceed `count`, which counts attempts. Counted per code rather than per call, so a long sync cannot grow the field without limit. |
| `galaxy.upload.sessionId` | The TUS session Galaxy's `files_0|file_data` refers to. |
| `galaxy.upload.bytes` | The bytes the upload's source held. |
| `galaxy.upload.retries` | The retries tus-js-client made on the way, by its own decision. |
| `galaxy.upload.durationMs` | How long the upload took, from its start to its success. |

A call that failed without an answer — a network error — adds to `count` and
the timings, and to no status. A failed attempt's statuses are its responses',
so nothing is counted twice. An upload that gave up records nothing: only a
completed upload writes `galaxy.upload`, so a request that retried the whole
upload shows the one that completed. A second upload in one event replaces the
first's fields, all four being always written. Every total is written by
blendtype's own call wrapper or upload effect, read back from the event and
rewritten whole in one synchronous step, so totals are exact under concurrent
calls.

### 7. Queries during server rendering

A query a page runs while it renders on the server can fail and still leave
the page answering 200: an app that sets Pinia Colada's `ssrCatchError` in its
`colada.options.ts` keeps the error in the query cache, and the browser shows
it from the payload (#302). `nuxt-galaxy` logs every such failure, so an app
on the module does nothing itself (#316).

Its server-only app plugin watches the query cache's `fetch` action and,
for each query that fails, writes onto the page request's wide event, which
`evlog/nuxt` opens for every request, pages included, and the plugin reaches
through `useLogger(useRequestEvent())`:

- `ssrQueryErrors`, a list with one entry per failed fetch, so a page whose
  three queries fail gives one event with three entries. A query fetched twice
  in one render — a layout and its page both reading it, the second after the
  first failed — asked Supabase twice, and is listed twice;
- the event's level, set to `error` though the page still answers 200. The
  level is set (`setLevel`) rather than `log.error()` called, which would
  write the error's stack into the event's own `error` field.

```json
{
  "level": "error",
  "path": "/",
  "status": 200,
  "ssrQueryErrors": [
    {
      "key": ["datasets", "count"],
      "name": "Error",
      "message": "Supabase count query failed: connection refused"
    }
  ]
}
```

| Field | Meaning |
|---|---|
| `ssrQueryErrors[].key` | The query's key, as Pinia Colada holds it. |
| `ssrQueryErrors[].name` | The error's `name` (`Error`, `FetchError`), or the value's `typeof` when the query rejected with something other than an `Error`. A `NuxtError` is h3's `H3Error`, which sets no name of its own, so it is logged as `Error`, with its `statusCode` and `statusMessage`. |
| `ssrQueryErrors[].message` | The error's message, or the value as a string. A `FetchError`'s names the method and URL it failed on. |
| `ssrQueryErrors[].statusCode` | The error's `statusCode`, when it carries a number there. |
| `ssrQueryErrors[].statusMessage` | The error's `statusMessage`, when it carries a string there. |

An `Error`'s entry is built by `serializeError`
(`packages/nuxt-galaxy/src/runtime/app/payload/errorPayload.ts`), the function
`reduceError` uses to pick what of an `Error` the payload sends the browser,
so the log exposes nothing the browser does not already receive: no `cause`,
no stack, nothing ofetch hangs on a `FetchError` (the request, its options and
headers, the response body). Two values `reduceError` leaves alone are logged
all the same: a `NuxtError`, which Nuxt's own reducer sends whole, by the
same four fields; and a value that is not an `Error` at all, by its `typeof`
and `String(value)`, which prints an object as `[object Object]`.

- **Whatever `ssrCatchError` says.** An app without it rethrows, answers the
  page with a 500 and logs the failure there too; that duplicate is accepted.
- **Server only.** A query that fails in the browser after the page loads is
  not this surface: see *Client composables and components*.
- **Only failures that reached the query.** A fetch superseded by a newer one,
  or cancelled, rejects without setting the query's error, and is not logged.
- **No wide event, no line.** `evlog/nuxt` hands every request a logger, so
  on a route the app excludes from evlog, or with its logs off, the plugin
  writes onto an event that is never emitted. A request with no logger at all
  (no evlog Nitro plugin) is skipped: no throw, and no console line instead.

## Expected wide-event shape

Every request-scoped wide event contains at least the following base fields:

```json
{
  "timestamp": "2026-08-05T07:54:43.195Z",
  "level": "info",
  "service": "nuxt-galaxy",
  "environment": "development",
  "requestId": "ceb39ee8-3d9c-4c4b-9dfe-75736a6ab4d0",
  "method": "GET",
  "path": "/api/probe",
  "duration": "6ms",
  "status": 200
}
```

### Per-surface context fields

| Surface | Common context fields |
|---|---|
| Server routes | `handler`, `requestLogs[]`, `user.id?`, `galaxy.*` (including `galaxy.calls` and `galaxy.upload`, written by blendtype), `db.*`, `cause` |
| Scheduled tasks | `operation`, `requestId`, `synced`, `failed`, `skipped`, `interrupted?` (boolean, `true` only on an event whose run was cut short by the server shutdown), `galaxyEvents`, `galaxyEventRequests`, `galaxy.calls` |
| Client composables | `action`, `tag` / `component`, client-side error codes |
| Module lifecycle | `@nuxt/kit` logger tag (not a wide event) |
| Effect programs | flat annotations from `Effect.annotateLogs`, `effectSpans`, `effectCause` |
| `blendtype` | as for Effect programs (e.g. `historyId`, `datasetId`, `function`); it writes `galaxy.calls` and `galaxy.upload` itself, on the event it runs under |
| Queries during server rendering | `ssrQueryErrors[]` (`key`, `name`, `message`, `statusCode?`, `statusMessage?`), on the page request's event, whose level it sets to `error` |

A surface is what the code does, not which directory its file sits in. `server/utils/**` code that logs to the request logger after the fold — `toHttpError`'s `"<handler> handler failed"` line — decorates the server-route wide event, so the cause it writes is `cause`. A cause raised inside a running effect reaches the bridge as a `Cause` and is written as `effectCause`, and only when the cause is non-empty, so an event carrying `effectCause` is one where something failed. Two names for two surfaces: a query for one never has to know about the other.

Guidelines for adding context:

- Set `handler` to a stable route identifier (e.g., `'workflows:list'`, `'probe'`).
- Use explicit field names: `user.id`, `galaxy.workflowId`, `db.analysisId`. Never attach whole request bodies, raw Galaxy responses, or headers.
- A long-lived connection with no request or run around it (the Galaxy events connection, #309) logs one line per lifecycle change through evlog's global logger (`withEvlogGlobalLogger`), never a wide event that would stay open for the server's lifetime. Its lines carry `reason` (a short message, never the key or a stack), `retryInMs` (the wait before the next attempt to connect, #310), `historyIds` (Galaxy's encoded ids) and `errorMessage`. A Sync request events wanted that could not be written logs `galaxy event sync request failed`, with `historyIds` for an event's and none for a connect's.
- For tasks, include outcome counts (`synced`, `failed`, `skipped`) in the final `emit()`. A run interrupted by the server shutdown emits `interrupted: true` with the counts it reached before rethrowing.
- For client logs, use `action` and `tag` to identify the source composable or component.

## Severity usage

| Level | When to use |
|---|---|
| `debug` | Verbose development detail: pagination offsets, cache hits, query plans, component unmount lifecycle noise |
| `info` | Normal operational events: request handled, task started/completed, successful upload |
| `warn` | Recoverable issues: degraded Galaxy response, missing optional config, slow responses, invalid filter state |
| `error` | Failures that affect the operation: Galaxy down, auth failure, unhandled exception, invalid operator that precedes a thrown error |
| `fatal` | System-wide crash; reserved for top-level error handlers |

## Secret-redaction rules

Never log the following values anywhere in runtime code:

- `GALAXY_API_KEY`
- Supabase service-role keys (`SUPABASE_SERVICE_KEY`, `NUXT_SUPABASE_SERVICE_KEY`, `NUXT_SUPABASE_SECRET_KEY`, etc.)
- User JWTs, access tokens, session tokens, or refresh tokens
- Passwords, full card numbers, or other credentials

Additional rules:

- Do not put secrets into `log.set()`, `log.info()`, `log.warn()`, `log.error()`, or Effect annotations/spans, even in development.
- evlog redaction is enabled in production via `redact: !isDev` in `resolveLogOptions`. Rely on this as a safety net, not a primary strategy.
- Use explicit field selection: `log.set({ user: { id: user.id, plan: user.plan } })`, not `log.set({ user: body })`.

## Sync trace field allowlist

The canonical Galaxy analysis sync path logs only the following field categories. All values must be scalars, short sanitized strings, or counts. Never attach raw Galaxy response objects, dataset streams, full `stderr`/`stdout`, dataset `peek` content, `misc_blurb`, full error objects, or secrets.

### Allowed fields

- **Scalar identifiers** (string or `null` when unknown): `analysisId`, `ownerId`, `galaxyInvocationId`, `historyId`, `jobId`, `datasetId`.
- **States and outcomes**: `state`, `isSync`, `derivedOutcome`, `galaxyEvents` (`connected`, `down` or `off`: the server's Galaxy events connection, #309).
- **Counts**: `synced`, `failed`, `skipped`, `steps`, `rowCount`, `galaxyEventRequests` (the Sync requests Galaxy events and each connect set or refreshed since the previous run, #309, #310).
- **Paging scalars** (the batch's page query, #239): `afterId` (the last analysis `id` the page before it returned, numeric), `pageSize`, and `errorMessage` (`null` or a short sanitized string, truncated to 500 characters).
- **Galaxy totals** (ADR 0010, written by blendtype itself): `galaxy.calls` — `count`, `retries`, `timeouts`, `totalMs`, `slowestMs`, `statuses` per code — and `galaxy.upload` — `sessionId`, `bytes`, `retries`, `durationMs`. Aggregate numbers and short identifiers only, never a raw Galaxy response.
- **Flags**: `interrupted` (boolean); `reusedStoredFile` (boolean, one orphaned output row's completion, #263).
- **Config scalars** (a task's refusal to run, in seconds): `lockTtlSeconds`, `callTimeoutSeconds`, `analysisTimeoutSeconds`, `backoffMaxSeconds`, `safetyNetSeconds` (#311).
- **Durations**: `durationMs` (integer milliseconds).
- **Sanitized short messages**: `message` truncated to 500 characters.
- **Lock token**: `lockedAt` — the raw `locked_at` string the lock's acquisition returns, PostgREST's timestamptz format with microseconds (#238).
- **Stream presence flag**: `hasStream` (boolean) in place of the actual stream value.

### Forbidden fields

- Raw Galaxy response objects or invocation payloads.
- Dataset streams, stream buffers, or file contents.
- Full job `stderr`/`stdout` strings.
- Dataset `peek` content or `misc_blurb`.
- Full `Error` objects or stack traces.
- Any secret or credential value (`GALAXY_API_KEY`, Supabase service-role keys, JWTs, tokens).

## Changes from `AGENTS.md`

The root `AGENTS.md` originally stated high-level logging guidance. Research and the Phase 2 review refined the following points:

1. **Client composable adoption.** `AGENTS.md` said to use evlog for all client composables, but many `@gaas/ui` files still used raw `console.warn` / `console.error`. Phase 2 migrated these to `evlog/client` structured calls.

2. **Module lifecycle distinction.** `AGENTS.md` grouped module lifecycle with evlog. Build-time module setup (`module.ts`, the content hooks now in `packages/ui/nuxt.config.ts`) now uses `@nuxt/kit`'s `logger.withTag(...)`. Runtime module wiring still uses `evlog/nuxt` configuration. Seed/migrate scripts use `initLogger` + `createRequestLogger`.

3. **`createError` alias.** `AGENTS.md` says to use `createError` from `evlog`. In Nuxt/Nitro code, `createError` is also exported by `h3` / `#imports`. Prefer importing `createError` from `evlog` directly (or relying on the auto-imported `createEvlogError` alias) to avoid collision. Server routes currently using `h3`'s `createError` are acceptable but should be migrated when the error catalog is wired in a future phase.

## Link to project conventions

For the authoritative project stack, dependency versions, layer boundaries, and "never log secrets" permission boundary, see [`AGENTS.md`](../AGENTS.md). This `LOGGING-SPEC.md` takes precedence for detailed logging conventions, API usage, and wide-event shape.
