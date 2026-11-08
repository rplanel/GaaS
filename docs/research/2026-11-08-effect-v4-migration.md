# Migrating GaaS from Effect v3 to v4: the facts for #41

Research note, 2026-11-08. A read-only investigation for a grilling session on #41, so nothing here is decided.

Citation conventions:

- GaaS code is cited as `path:line` from the repository root, at `1738e2723f`.
- Effect v4 is cited as `packages/effect/src/...:line @ 4.1.2 (d9101fc)`, and its migration docs as `migration/<file>.md:line @ 4.1.2 (d9101fc)`. They were read from the shallow clone of `github.com/Effect-TS/effect` `main` that `docs/research/2026-11-08-sync-refactor-effect-v4.md` (below, "the sync note") used. Its `packages/effect/package.json` reads `4.1.2`. On 2026-11-08 npm's `effect` dist-tags still read `latest` = `4.1.2` (published 2026-11-02), `prev` = `3.22.4`. Effect v3 is cited as `repos/effect/...@ 3.22.0`, the version the lockfile names.
- evlog is cited as `dist/<file> @ 2.35.1` (or `@ 3.0.0-beta.2`), read from `npm pack` tarballs. The installed copy is cited as `node_modules/.pnpm/evlog@2.22.3…/…`.
- The Effect skills are cited from `github.com/Effect-TS/skills` at `155c50c` (2026-10-09), the head of `main` on 2026-11-08.
- Web sources are linked where they are used and listed again in section 14.
- **Measured** marks a claim checked by running a scratch script against `effect@4.1.2` and `evlog@2.35.1` installed from npm with `--ignore-scripts` (and against GaaS's installed `effect@3.22.0` for comparison). Section 10 lists each run and its result.
- **Unverified** marks a claim that no primary source confirmed.
- **Inferred** marks a conclusion drawn from source that was read but never run.

## 1. Purpose, and a short answer per question

#41 goes to a grilling session with its direction decided: migrate to v4, logging option C, built B-first in three steps, with #237 landing first and #238/#239 after. This note replaces the ticket's 2026-11-05 snapshot with facts read on 2026-11-08. It argues for no direction.

1. **Migration list.** 23 files import `effect` in blendtype (11 under `src`, 12 under `test`) and 93 in nuxt-galaxy (47 and 46). `@gaas/ui` and the playground import none. The forced renames are few and mechanical: `Context.Tag` (54 sites), `Effect.catchAll` (11), `Effect.catchAllCause`/`catchAllDefect`/`async`/`runtime` (1 each), five `Cause` helpers, two `Schedule` combinators, `Runtime`, and the whole logger bridge. `Data.TaggedError` (126 sites) stays in v4, so renaming it is optional (section 2).
2. **Behaviour.** Seven changes keep the name and change what runs, all **Measured**. The ones that touch GaaS are: `runPromise` rejects with the raw error rather than a `FiberFailure` (all 19 blendtype Promise wrappers); typed recovery skips a cause that also holds a defect and turns the typed error into a defect (`catchIf`, 6 sites; a dying `onError` compensation); `Cause.pretty`'s text; `Cause.squash` of an interruption; the `Logger` callback's argument shape and the default minimum level (`Info`); and nested-`provide` layer memoisation. v4 does **not** keep the process alive under `runPromise`, contrary to its own migration guide (section 3).
3. **`evlog/effect`.** The latest evlog is still 2.35.1 (2026-11-05). `3.0.0-beta.2` (2026-11-04) also exists. The adapter is still marked beta, peers `effect ^4.1.1`, and is byte-for-byte the same in 3.0.0-beta.2. `loggerLayer()` routes onto a request logger provided as `EvlogLogger`, with no `withLogger` (**Measured**, against the logger evlog's Nitro plugin builds; tsc accepts `useLogger(event)` as `EvlogLogger` without a cast). `set()` deep-merges plain objects, appends arrays, overwrites scalars and skips `null`, so it cannot add to a total. A total kept through `getContext()` does work (**Measured**). A v4 `Data.TaggedError` logged with a cause reaches the event with its name, `statusCode`, `fix` and `cause` (**Measured**). But error entries lose their message, and several of them merge into one mixed `error` object (**Measured**) (section 4).
4. **Lockfile.** The catalog pins `effect ^3.19.6` (3.22.0 locked) and `evlog ^2.22.3` (2.22.3 locked). Only drizzle-orm declares `effect` (optional peer `>=4.0.0-beta.83 || >=4.0.0`, unmet today). One effect copy after the bump is straightforward. evlog is already two physical copies today: nuxt-galaxy and ui resolve two peer variants of 2.22.3. Both effect 4.1.2 and evlog 2.35.1 carry SLSA provenance from GitHub Actions, as the versions they replace do (section 5).
5. **Skills.** `effect-v3-to-v4` still wants two shallow clones under `.repos/`, still forbids shims, `any` and casts, and stops at a clean typecheck, with tests explicitly "not a gate". `.repos/` is neither gitignored nor ignored by ESLint here. `effect-ts` is now a setup skill that runs `pnpm add effect@latest` and edits `AGENTS.md`. v4.1.2 ships `AGENTS.md` (433 lines) and `CLAUDE.md` (section 6).
6. **Public API.** All of blendtype's public surface is Effect-typed: even the Promise wrappers take a `Layer.Layer<GalaxyFetch>`. nuxt-galaxy exposes Effect types through server utilities auto-imported into the app (`runGalaxyEffect`, `toHttpError`, `Drizzle`, `UrlFetch`, `checkGalaxyHealthEffect`) and app utilities auto-imported into the client. The three packages release in lockstep at one version (`0.0.4-beta.9`), and `release:beta` always bumps the prerelease patch. `@gaas/ui`'s source uses no Effect type (section 7).
7. **Slicing.** blendtype cannot migrate alone: nuxt-galaxy composes 18 of its 19 `*Effect` operations, and the publish workflow refuses a tag that does not match every package's version. Logging step 1 needs nothing from v4. Steps 2 and 3 need v4, because the adapter peers `effect ^4.1.1` (section 8).
8. **Tests.** Attempt counts, interruption and mixed-cause folding, and the v3 `FiberFailure` rejection are pinned. Retry delays, `catchIf` on a mixed cause, debug-level routing after the bridge goes, the Promise wrappers' rejection contract, the error text of the nested runs in transactions and an abort on interruption are not (section 9).

Section 10 lists the scratch runs behind every **Measured** claim.

## 2. Our migration list

### 2.1 Footprint, recounted

Counted with `rg` over `packages/{blendtype,nuxt-galaxy,ui}/{src,test,app,playground}`, excluding `dist`, `.nuxt` and `node_modules`. A file counts if it has an `import … from 'effect'` (no file imports a subpath).

| Package | `src` files | `test` files | #41 (2026-11-05) |
|---|---|---|---|
| `blendtype` | 11 | 12 | 20 |
| `nuxt-galaxy` | 47 | 46 (plus 0 in `playground/`) | 67 |
| `ui` | 0 | 0 | 0 |

The ticket does not say how it counted, so the two columns may not compare directly. Modules imported, by import statements: `Effect` 110, `Layer` 60, `Data` 35, `Context` 28, `Exit` 19, `Cause` 8, `pipe` 7, `HashMap` 4, `Logger` 3, `LogLevel` 3, `Schedule` 2, `Option` 2, `LogSpan` 2, `List` 2, `Console` 2, `Runtime` 1, `FiberId` 1, `Either` 1, `Duration` 1.

Effect also runs in the browser: `packages/nuxt-galaxy/src/runtime/app/composables/useUploadFileToStorage.ts:40`, and `runtime/app/utils/supabase.ts` and `analysis.ts`, which `addImportsDir` (`packages/nuxt-galaxy/src/module.ts:383`) auto-imports into the app.

### 2.2 Every API we use, against v4

`src`/`test` are occurrence counts. "Unchanged" means v4 exports the same name with a compatible signature for our use. A row with no `v3-to-v4.md` entry was confirmed in the v4 source instead.

| v3 API | src / test | v4 | Status | v4 citation |
|---|---|---|---|---|
| `Effect.gen` | 114 / 105 | `Effect.gen` | unchanged (options overload revised; we pass none) | `v3-to-v4.md:10131` |
| `Effect.provide` | 50 / 377 | `Effect.provide` | unchanged name; nested provides now reuse built layers (3.7) | `Effect.ts:6148`; `migration/layer-memoization.md:8-13` |
| `Effect.runPromise` | 24 / 334 | `Effect.runPromise` | same name; **rejects with the squashed error, not a `FiberFailure`** (3.1) | `internal/effect.ts:5871-5893` |
| `Effect.runPromiseExit`, `runSync` | 0 / 61, 0 / 5 | same | unchanged | `Effect.ts:9485`, `:9593` |
| `Effect.tryPromise` | 84 / 0 | same | unchanged; `try` gets a signal when it declares a parameter; the thunk form's error becomes `Cause.UnknownError` (6 sites, 3.8) | `Effect.ts:1008`; sync note §3 |
| `Effect.try` | 1 / 0 | same | unchanged for the object form we use | `v3-to-v4.md:10305` |
| `Effect.fail`, `succeed`, `sync`, `promise`, `map`, `flatMap`, `tap`, `as`, `asVoid`, `void`, `die`, `failCause`, `suspend` | many | same | unchanged | `Effect.ts:1574`, `:1041`, `:1215`, `:925`, `:2522`, `:2105`, `:2293`, `:2558`, `:2599`, `:1217-1226`, `:1707`, `:1635`, `:1171` |
| `Effect.all`, `forEach` | 10 / 3, 2 / 0 | same | unchanged; `forEach` short-circuits on failure as in v3 | `Effect.ts:507`, `:798` |
| `Effect.exit`, `mapError`, `tapError`, `onError` | 12 / 41, 11, 9, 3 | same | unchanged; `mapError` keeps defects | `Effect.ts:2455`; `v3-to-v4.md:10181`; `Effect.ts:3895`, `:7136` |
| `Effect.log`, `logDebug`, `logInfo`, `logWarning`, `logError` | 55 / 19 | same | unchanged; a `Cause` among the arguments is still lifted into the entry's cause | `Effect.ts:14971-15106`; `internal/effect.ts:6725-6744` |
| `Effect.annotateLogs` | 9 / 1 | same | unchanged; annotations are now a plain record | `v3-to-v4.md:10005`; `References.ts:193` |
| `Effect.serviceOption`, `provideService` | 1, 1 | same | unchanged | `Effect.ts:6373`, `:6592` |
| `Effect.scoped`, `addFinalizer` | 1, 1 | same | unchanged | `Effect.ts:6753`, `:7055` |
| `Effect.retry` | 2 / 0 | same | unchanged; a cause holding a defect is not retried (also true in v3) | `v3-to-v4.md:10245`; `migration/error-handling.md:105-115` |
| `Effect.match`, `catchIf` | 2, 6 | same | same names; **skip a cause that also holds a defect** (3.2) | `v3-to-v4.md:10187`, `:10031` |
| `Effect.catchAll` | 11 / 0 | `Effect.catch` | **renamed, forced** | `v3-to-v4.md:10025`; `Effect.ts:2760`, `:2802` |
| `Effect.catchAllCause` | 1 / 0 | `Effect.catchCause` | renamed, forced | `v3-to-v4.md:10027` |
| `Effect.catchAllDefect` | 1 / 0 | `Effect.catchDefect` | renamed, forced | `v3-to-v4.md:10029` |
| `Effect.either` | 0 (1 comment) / 5 | `Effect.result` (returns `Result`) | renamed, forced (tests only) | `v3-to-v4.md:10079` |
| `Effect.async` | 1 / 0 | `Effect.callback` | renamed, forced | `v3-to-v4.md:10011`; `Effect.ts:1288` |
| `Effect.runtime` | 1 / 1 | `Effect.context()` + `Effect.runSyncWith` | removed, replacement | `v3-to-v4.md:10251`; `Effect.ts:6050`, `:9631` |
| `Runtime.Runtime`, `Runtime.runSync` | 1, 1 / 0 | `Context.Context`, `Effect.runSyncWith(ctx)` | removed, replacement | `v3-to-v4.md:13744`, `:13774` |
| `Layer.Layer`, `mergeAll`, `effect`, `succeed`, `merge`, `sync`, `provide`, `empty` | 26 / 17, … | same | unchanged | `v3-to-v4.md:11770`; `Layer.ts:1275`, `:1039`, `:827`, `:1329`, `:949`, `:1463`, `:912` |
| `Context.Tag` | 13 / 41 | `Context.Service<Self, Shape>()(id)` | **removed, forced** (v4 `Context.ts` exports no `Tag`) | `v3-to-v4.md:9661`; `Context.ts:209`; `migration/services.md` |
| `Context.Tag.Service<T>` (type) | 11 total | `Context.Service.Shape<T>` | renamed, forced | `v3-to-v4.md:9663`; `Context.ts:420` |
| `Data.TaggedError` | 85 / 41 | `Data.TaggedError` | **unchanged; optional move to `Schema.TaggedError`** | `Data.ts:777`; `Schema.ts:17947` |
| `Exit.match`, `isSuccess`, `isFailure`, `succeed`, `Exit` | 11 / 30 | same | unchanged | `Exit.ts:776`, `:406`, `:435`, `:223`; `v3-to-v4.md:10591` |
| `Cause.Cause` | 2 | `Cause.Cause` | same name; flat `reasons` array instead of a tree | `v3-to-v4.md:9093` |
| `Cause.pretty`, `squash` | 2 / 4, 1 | same | same names; different output (3.3, 3.4) | `Cause.ts:1155`, `:763` |
| `Cause.isInterruptedOnly` | 1 | `Cause.hasInterruptsOnly` | renamed, forced | `v3-to-v4.md:9199` |
| `Cause.isEmpty` | 1 | `cause.reasons.length === 0` | removed, replacement | `v3-to-v4.md:9181` |
| `Cause.failureOption` | 1 | `Cause.findErrorOption` | renamed, forced | `v3-to-v4.md:9159` |
| `Cause.dieOption` | 1 | `Cause.findDefect` (returns `Result`) | renamed, signature changed | `v3-to-v4.md:9157` |
| `Cause.isCause`, `empty`, `fail`, `die`, `interrupt` | 1, 1 / 20, 8, 2 | same | unchanged; `interrupt(fiberId?: number)` | `Cause.ts:100`, `:475`, `:500`, `:525`, `:546` |
| `Cause.sequential` | 0 / 6 | `Cause.combine` | renamed, forced (tests only) | `v3-to-v4.md:9225` |
| `Cause.isInterruptedException` | 0 / 1 | none | removed; test `hasInterruptsOnly` on the cause | `v3-to-v4.md:9197` |
| `Schedule.exponential`, `recurs` | 2, 2 | same | unchanged; factor still defaults to 2 | `Schedule.ts:885`, `:1211` |
| `Schedule.intersect` | 2 | `Schedule.max([a, b])` | renamed; outputs a `Duration`, not a tuple | `v3-to-v4.md:14190`; `Schedule.ts:617-638` |
| `Schedule.delayed` | 1 | `Schedule.modifyDelay` (effectful) | renamed, signature changed | `v3-to-v4.md:14164` |
| `Duration.toMillis` | 1 | same | unchanged | `Duration.ts:891` |
| `Option.isSome`, `none`, `match`, `Option` | 4 | same | unchanged; `Option` is no longer an Effect subtype (we never yield one) | `v3-to-v4.md:13006`; `migration/yieldable.md` |
| `Logger.make` | 1 / 2 | same | same name; the callback's options lose `annotations` and `spans`, `logLevel` becomes a string | `Logger.ts:104-110`, `:482` |
| `Logger.defaultLogger` | 1 / 2 | same | unchanged | `Logger.ts:501` |
| `Logger.replace` | 1 / 2 | `Logger.layer([...])` | removed; replaces the whole set | `v3-to-v4.md:12082` |
| `Logger.minimumLogLevel` | 1 / 2 | `Layer.succeed(References.MinimumLogLevel, level)` | removed, replacement | `v3-to-v4.md:12070` |
| `LogLevel.Debug`, `.label` | 1 / 2 | `"Debug"` | levels are string literals | `v3-to-v4.md:11998`, `:12008` |
| `LogSpan.LogSpan`, `LogSpan.make` | 4 / 1 | `[label, timestamp]` tuple | module removed | `v3-to-v4.md:12032`, `:12034` |
| `List.isList`, `List.make` | 1 / 1 | `Array.isArray`, `Array.make` | module removed | `v3-to-v4.md:11946`, `:11952`, `:345` (Removed Modules) |
| `HashMap.isHashMap`, `reduce`, `toEntries`, `make` | 2 / 3 | same | unchanged, but annotations are no longer a `HashMap` | `HashMap.ts:231`, `:1088`, `:659`, `:268` |
| `FiberId.none` | 0 / 2 | `undefined` | module removed | `v3-to-v4.md:11361` |
| `Either.match` | 0 / 1 | `Result.match` (`onFailure`/`onSuccess`) | module removed | `v3-to-v4.md:10479`, `:332` |
| `Console.log` | 6 / 0 | same | unchanged (#117 removes them anyway) | `Console.ts:550` |

Where the counted sites are:

- `Effect.catchAll`: `packages/blendtype/src/histories.ts:283`, `:344`; `packages/nuxt-galaxy/src/runtime/server/api/galaxy/health.get.ts:16`; `…/tasks/galaxy/sync-analyses.ts:117`; `…/utils/health.ts:41`; `…/utils/galaxyCache.ts:82`, `:89`; `…/utils/grizzle/workflowTools.ts:276`; `…/utils/grizzle/sync/analysis.ts:267`, `:518`, `:541`.
- `Effect.catchIf`: `…/utils/grizzle/versionState.ts:66`, `:73`; `…/api/galaxy/workflows/[workflowId]/versions.get.ts:34`; `…/api/galaxy/workflows/[workflowId]/revisions/[revision]/tools.get.ts:39`; `…/utils/grizzle/workflows.ts:339`; `…/utils/grizzle/workflowTools.ts:106`.
- The `Cause` helpers sit in `toHttpError` and `answerableFailure` (`packages/nuxt-galaxy/src/runtime/server/utils/httpError.ts:83-85`, `:144`, `:149`, `:156`) and the bridge (`…/utils/evlog-effect.ts:75-77`).
- `Logger`, `LogLevel`, `LogSpan`, `List` and `HashMap` all sit in `…/utils/evlog-effect.ts` (`:36-61`, `:162-196`). That file cannot survive in its current form under v4, whatever step 2 decides.
- `Runtime` and `Effect.runtime`: `…/utils/grizzle/stream-log.ts:6`, `:11`, fed by `…/utils/grizzle/sync/output.ts:123`.
- `Effect.async`: `packages/blendtype/src/histories.ts:27` (the TUS upload).
- `Schedule`: `packages/blendtype/src/galaxy.ts:114-116` (`defaultRetryPolicy`, exported) and `…/grizzle/sync/analysis.ts:504-512`.

### 2.3 Renames that are optional

- **`Data.TaggedError` → `Schema.TaggedError`.** `Data.TaggedError` is still exported and stable (`Data.ts:777`), and its v4 base class extends `globalThis.Error` (`internal/core.ts:667-719`). `Schema.TaggedError` adds a schema. The 126 sites need no change.
- **`Effect.fn("name")` / `Effect.fnUntraced`** over functions that only return `Effect.gen` is a v4 idiom from `node_modules/effect/AGENTS.md`, not a requirement. `Effect.fn` already exists in v3.
- **`Schedule.intersect(recurs(3))`** can become `Schedule.max([...])` or `Effect.retry({ schedule, times: 3, while })` (`v3-to-v4.md:14190`). Both recur the same number of times. The choice changes `defaultRetryPolicy`'s exported type.
- **`Context.Tag` is not optional.** v4's `Context.ts` exports `Service` and `Key`, and no `Tag` (`Context.ts:68`, `:103`, `:209`). Only the syntax is a choice: class (`Context.Service<Self, Shape>()(id)`) or function (`Context.Service<Shape>(id)`). v4's own example attaches the layer as a static member (`static readonly layer = Layer.effect(Database, …)`, `ai-docs/src/01_effect/03_services/01_service.ts @ 4.1.2`). A `GalaxyFetch` class service with `static readonly Live = Layer.succeed(GalaxyFetch, …)` typechecks under 4.1.2 (**Measured**). The v4 examples define errors with `Schema.TaggedError` (`ai-docs/src/01_effect/04_errors/01_error-handling.ts`). That is the idiom they show, not a requirement.

## 3. Behaviour that changes under the same name

These compile and still behave differently, so a "compiles, so it's done" migration would miss them.

### 3.1 `runPromise` rejects with the error itself

v3 rejects with a `FiberFailure`, an `Error` whose cause sits under `Symbol.for('effect/Runtime/FiberFailure/Cause')` (`repos/effect/packages/effect/src/internal/runtime.ts:194-201 @ 3.22.0`). v4 rejects with `Cause.squash(cause)`, which for a typed failure is the failure value itself (`internal/effect.ts:5879-5882`, `:290-299`). **Measured:** v3 rejects with `name` `"(FiberFailure) GalaxyApiError"`, not an instance of the tagged class. v4 rejects with the `GalaxyApiError` instance, whose `String()` is `"GalaxyApiError: Error fetching version"`.

- **The 19 blendtype Promise wrappers** (`getVersion`, `getWorkflow`, `getHistory`, …, each ending in `Effect.runPromise`, for example `packages/blendtype/src/galaxy.ts:170-177`) are the public API for callers outside Effect. Their rejection changes from a `FiberFailure` to the tagged error. That is a consumer-visible break.
- **The nested runs inside Drizzle transactions** (`packages/nuxt-galaxy/src/runtime/server/utils/grizzle/analyses.ts:141`, `:195`) are caught by an outer `tryPromise` whose message embeds `${error}`. The text changes from `(FiberFailure) Name: message` to `Name: message` (**Measured**, on a stand-in error). No test fails inside those nested runs (9.2).
- **The client upload** (`useUploadFileToStorage.ts:40`) rejects into `@gaas/ui`'s upload component.
- **The tests**: `extractFiberFailure` (`packages/blendtype/test/fixtures.ts:410-418`) reads the v3 symbol. It has 29 uses in 8 blendtype test files, which would fail rather than silently pass.

### 3.2 Typed recovery skips a cause that also holds a defect

In v4, "every operator that recovers from typed errors skips such causes. The handler does not run, and the failure is propagated with each typed error converted to a defect". In v3 only `catchAll`, `match`, `either`, `retry` and a few others did, while `catchIf` and `catchTag` "ran the handler and dropped the" defect (`migration/error-handling.md:97-121`). Finalizer aggregation in v4 can also turn a typed error into a defect when a defect is present (`v3-to-v4.md:9093`).

- **Measured:** on a cause holding a `GalaxyApiError` failure and a `TypeError` defect, v3's `catchIf(() => true, …)` ran its handler and returned `'handled'`, dropping the defect. v4 skipped the handler and failed with `Die:GalaxyApiError, Die:TypeError`.
- **`catchIf`** at the 6 sites in 2.2 changes behaviour only when a defect sits beside the typed error. None of them runs a finalizer inside the caught effect, so this is rare (**Inferred**).
- **Compensating `onError`** at `packages/nuxt-galaxy/src/runtime/server/api/db/analyses.post.ts:129` and `…/utils/grizzle/histories.ts:113`. **Measured:** `Effect.fail(err).pipe(Effect.onError(() => Effect.die(…)))` ends as `Fail:GalaxyApiError, Die:TypeError` in v3 and `Die:GalaxyApiError, Die:TypeError` in v4. `answerableFailure` (`httpError.ts:66-85`) already folds both to a logged 500, so the status stays the same (**Inferred**). The logged `cause` renders the named failure as a defect.

### 3.3 `Cause.pretty` renders differently

v4 renders each reason as its error's `stack`, with nested `[cause]:` blocks (`internal/effect.ts:469-485`). It sets the stack-trace limit to 1 while building (`:309-310`). **Measured:** for a `GalaxyApiError` carrying a `cause`, v3 prints the error's stack alone, and v4 adds a `{ [cause]: Error: fetch failed … }` block. So the underlying ofetch error's text newly appears in the logged `cause`. This reaches two fields: `toHttpError`'s 500 log `cause` (`httpError.ts:156`), and the bridge's `effectCause` (`evlog-effect.ts:77`) if the bridge survives. The tests assert with `stringContaining` or a `/TypeError: boom/` regex (`packages/nuxt-galaxy/test/server/utils/httpError.test.ts:102`, `:118`, `:218`, `:228`, `:247`), so they probably still pass (**Inferred**).

### 3.4 `Cause.squash` of an interruption

`toHttpError` rethrows `Cause.squash(cause)` for a pure interruption (`httpError.ts:144-149`). In v3 that is an `InterruptedException` ("Interrupted by fibers: #3"). In v4 it is a plain `Error("All fibers interrupted without error")` (`internal/effect.ts:297`). Both **Measured**. What Nitro does with either is unchanged in kind: it is an unhandled throw (**Inferred**). The test that checks `Cause.isInterruptedException` must change, since v4 has no counterpart (`v3-to-v4.md:9197`).

### 3.5 The logger's input and defaults

- **`Logger.make`'s options** are `{ message, logLevel, cause, fiber, date }` (`Logger.ts:104-110`). Annotations and spans are read from the fiber: `fiber.getRef(References.CurrentLogAnnotations)` is a plain record (`References.ts:193`) and `CurrentLogSpans` holds `[label, timestamp]` tuples (`:300`). **Measured:** v3 passes `annotations, cause, context, date, fiberId, logLevel, message, spans`, with `logLevel.label` `"INFO"` and spans as `{ label, startTime }`. v4 passes `cause, date, fiber, logLevel, message`, with `logLevel` `"Info"` and spans as `["span", <ms>]`. Read from inside the logger call, the annotations are `{ analysisId: "7" }` in both. Read after the run has ended, v4's `fiber.getRef` returns `{}`, so a logger must read them during the call. The bridge's `HashMap` and `List` branches (`evlog-effect.ts:37`, `:54`) would never match. Its array branch would read `.label` off a tuple and write `undefined` (**Inferred**).
- **The default minimum level is `"Info"`** (`internal/references.ts:56-58`). **Measured:** a v4 `Effect.logDebug` with no minimum level set reached neither a custom logger nor evlog's wide event. There are 23 `Effect.logDebug` sites in `src`. They reach evlog today only because `runWithEvlogLogger` lowers the level (`evlog-effect.ts:194`). `loggerLayer()` installs a logger and does not lower the level (section 4.2), so debug entries vanish unless `References.MinimumLogLevel` is provided.
- **`Logger.layer([...])` replaces the whole set.** The default set is `defaultLogger` and `tracerLogger` (`internal/effect.ts:6626-6630`). GaaS uses no tracer, so dropping `tracerLogger` loses nothing today (**Inferred**).

### 3.6 Interruption

- `Effect.tryPromise` aborts the signal on interruption only when `try` declares a parameter, as in v3.22 (the sync note, §3). **Measured:** with `Effect.timeout('50 millis')` around a 5 s promise, the signal was aborted in both 3.22.0 and 4.1.2. No blendtype call declares the parameter today, so nothing aborts until #41's wrapper adds it.
- The TUS upload (`packages/blendtype/src/histories.ts:27-55`) returns no cleanup from its callback, so an interrupted upload keeps running in v3 and v4 alike. Both v3's `Effect.async` and v4's `Effect.callback` hand the body an `AbortSignal` that fires on interruption (**Measured**), which the upload could use to call `upload.abort()`.
- `Effect.runPromise(effect, { signal })` exists in both versions. Nothing passes it today (`evlog-effect.ts:190`).
- **No keep-alive under `runPromise` (Measured).** `migration/fiber-keep-alive.md` says the v4 core runtime keeps the process alive while a fiber waits. In 4.1.2, a script whose only work was `Effect.runPromise` of a `Deferred.await` or of a never-resuming `Effect.callback` exited after 7–11 ms. The keep-alive timer is installed by `Runtime.makeRunMain` (`packages/effect/test/EffectKeepAlive.test.ts:4-38`). So it changes nothing for Nitro, Vitest or GaaS, and the sync note's §3 inference ("v4 keeps the process alive while a fiber waits") does not hold for `runPromise`.

### 3.7 Layer memoisation across nested `provide`

In v4, a nested `Effect.provide` reuses a layer an enclosing `provide` already built, while sibling provides still build their own (`migration/layer-memoization.md:8-13`, `:46-57`). Reuse is by layer identity. `makeGalaxyLayer(config)` builds a new layer object on each call, so the sync's inner `Effect.provide(galaxyLayer)` (`…/grizzle/sync/output.ts:140`) only shares if the same object is provided above it. Which implementation is found does not change: the innermost still wins. Only the number of builds of a layer with side effects (`Drizzle.Live`, `GalaxyFetch.Live`) can drop (**Inferred**). **Measured:** the same layer object provided twice, nested, was built twice in v3 and once in v4.

### 3.8 Smaller ones

- The thunk form of `tryPromise` fails with `Cause.UnknownError` instead of `UnknownException` (the sync note, §3; both tags **Measured**). Six sites use it: `sync-analyses.ts:42`, `:74`; `api/db/analyses/[id]/sync.post.ts:35`; `galaxyCache.ts:80`, `:87`; `sync/lock.ts:23`. No status map or test names `UnknownException`.
- `Runtime.runSync(runtime)` in `stream-log.ts:11` becomes `Effect.runSyncWith(context)`. **Measured:** a context captured with `Effect.context()` and run with `Effect.runSyncWith(ctx)` from a plain callback reached the installed logger with the enclosing annotation (`{ context: 'sync-output' }`), as v3's `Runtime.runSync(runtime)` does.
- `Schedule.delayed(duration => …)` cannot be renamed to `modifyDelay` mechanically. The callback receives a metadata object (`({ duration }) => …`), and tsc refuses a bare `duration` with TS2345 (**Measured**). Run as plain JavaScript, the naive version silently made every delay 0 ms.
- **Retry timing is unchanged (Measured).** On a constant 503, blendtype's policy sent at 1/107/309/713 ms in v3 (`intersect`) and 2/104/304/706 ms in v4 (`Schedule.max`). The sync's policy capped at 250 ms sent at 1/102/304/556 ms in v3 (`delayed`) and 0/101/303/554 ms in v4 (`modifyDelay`).
- The nested `Effect.runPromise` inside transactions (`analyses.ts:141`, `:195`) runs with an empty context in both versions. Its logs never reach the request's wide event. Under `loggerLayer()` this stays true, since `EvlogLogger` is not in that context (**Inferred**).

## 4. `evlog/effect` now

### 4.1 Versions and status

- npm dist-tags on 2026-11-08: `latest` = `2.35.1` (2026-11-05T12:10Z), `beta` = `3.0.0-beta.2` (2026-11-04T22:40Z). Nothing has come out after 2.35.1. The repository moved to `github.com/evloghq/evlog`.
- **Since 2.35.1:** nothing on 2.x. 2.35.1 itself only fixed Nitro 3 error handling under Nuxt 5 ([release](https://github.com/evloghq/evlog/releases/tag/evlog%402.35.1)).
- **Still beta.** The adapter came in 2.33.0 (2026-10-17): "Add `evlog/effect` for Effect 4, in beta: its exports and the fields it writes may change in a minor release" (`CHANGELOG.md:61 @ 2.35.1`).
- **Peer:** 2.35.1 declares `effect: ^4.1.1`, optional. 3.0.0-beta.2 declares `^4.0.0`.
- **3.0.0-beta.2's adapter** (`dist/effect/index.mjs`) is identical to 2.35.1's once the chunk hashes are normalised. 3.0's breaking changes are elsewhere: "A logged error carries its HTTP status in `status` only" (it drops `statusCode`, `statusText` and `statusMessage`), Node 22 or later, credential redaction by value on by default, and Nitro 2 moved to `evlog/nitro/v2` ([3.0.0-beta.0](https://github.com/evloghq/evlog/releases/tag/evlog%403.0.0-beta.0), [3.0.0-beta.2](https://github.com/evloghq/evlog/releases/tag/evlog%403.0.0-beta.2)). Every blendtype error carries `statusCode` (`packages/blendtype/src/errors.ts:8-90`).
- **The adapter's imports:** only `effect` and `effect/http`, across 13 files and no Node built-in (traced from `dist/effect/index.mjs @ 2.35.1`). So it fits blendtype's "any JavaScript runtime" rule. Every `effect/http` module it uses is `@stability unstable` (`packages/effect/src/http/HttpRouter.ts`, `HttpServerResponse.ts`, `HttpTraceContext.ts`, `Headers.ts`, `HttpClient.ts`). `MIGRATION.md` says unstable modules "may receive … breaking changes in minor releases".
- **The 2.22.3 → 2.35.1 bump** changes the Nuxt app too, adapter aside. Among the changes: `debug()` added to the request logger (2.31.0, #835); a `secrets` redaction built-in, on by default, which masks any key ending in `password`, `passwd`, `secret` or `token` (2.31.0, #836); `evlog.config.ts` loading (2.31.0, #807); and `log.set()` merging only plain objects (2.33.1, #906) (`CHANGELOG.md @ 2.35.1`).

### 4.2 The spike question, answered from source and measured

> Does `loggerLayer()` route `Effect.log*` onto an existing wide event when `EvlogLogger` is provided with Nuxt's request logger, or only onto events opened by `withLogger`?

**Onto any `EvlogLogger` in the fiber's context.** `loggerLayer()` builds one `Logger.make` that, on each entry, runs `Context.getOption(options.fiber.context, EvlogLogger)`. If it finds one, it calls `record(logger, method, options)`. If it finds none, it hands the entry to the loggers that were current when the layer was built (`dist/effect/index.mjs:392-406 @ 2.35.1`). `withLogger` is only one way to put a logger there: it creates one and does `Effect.provideService(EvlogLogger, unit.logger)` (`:75-81`). Providing `EvlogLogger` with `useLogger(event)`'s request logger by `Effect.provideService` takes the same path.

**Measured.** The run stood in for Nuxt's request logger with `createRequestLogger({ method, path, requestId }, { _deferDrain: true })`, which is what evlog's Nitro plugin builds for each request (`createDeferredRequestLogger`, `dist/nitro/plugin.mjs:165-177`). The program was `Effect.provideService(EvlogLogger, log)` plus `Effect.provide(loggerLayer())`, with no `withLogger`. The emitted event carried the `Effect.log*` entries in `requestLogs`, the annotations as flat fields, and a field set on the logger before the run (`handler`). evlog's own tests cover only `withLogger` (`packages/evlog/test/effect/layers.test.ts @ 2.35.1`), and its docs page shows no provided-logger case (`apps/docs/content/4.integrate/frameworks/17.effect.md`).

- **Type fit (Measured).** The root `useLogger(event)` that nuxt-galaxy imports is declared to return `AuditableLogger<T>` (`dist/useLogger-BajdFA0d.d.mts:34`). `EvlogLogger` is a `ServiceClass<…, AuditableLogger>` (`dist/effect/index.d.mts:5`). tsc 5.9.3 accepts `Effect.provideService(EvlogLogger, useLogger(event))` with no cast.
- **Methods it calls.** `record` calls `logger[method]` for `fatal`, `error`, `warn`, `info`, `debug` and `trace` (`:342-372`). The 2.35.1 `RequestLogger` has all six (`dist/types-DPijvelM.d.mts:1227-1316`). The installed 2.22.3 has no `debug` or `trace` (`node_modules/.pnpm/evlog@2.22.3…/dist/*.d.mts`), which is why the bridge sends debug to the global logger (`evlog-effect.ts:134-137`). The bump removes that reason.
- **What an entry writes.** The message is rendered with `formatMessage` (printf-style; leftover arguments are appended as JSON) (`dist/utils.mjs:167-192`). It becomes a `requestLogs` entry, and the fiber's annotations merge into the event as flat fields (`:362-371`). 45 of the 54 `Effect.log*` calls in `src` pass a fields object as an extra argument, so those objects land in the message text, as they do today (`evlog-effect.ts:10-23`).
- **An Error or Fatal entry with a cause** calls `logger.error(error ?? message, annotations)`. When the cause holds an error, the message text is dropped (`:366-368`). A second such entry merges into the same `error` object (`createLogger.error`, `dist/audit-CccFziel.mjs:1330-1339`). **Measured:**
  - an error entry writes no `requestLogs` line, so its message (`'the message'`) appears nowhere on the event;
  - three `Effect.logError` calls in one request (a `GalaxyApiError` with `why`/`fix`/`link`/`cause`, a second one with `statusCode` 404, then a plain message) produced **one** `error` object mixing all three: `name` `"Error"` and `message` from the third, `statusCode` 404 from the second, `why`, `fix`, `link` and `cause` from the first.
- **A Warn entry with a cause** records no error at all (**Measured**), since `record` reads the cause only for `error` and `fatal` (`:365`).
- **A failure that is never logged** leaves the event untouched (**Measured**). `loggerLayer()` records only log entries, so `toHttpError` still writes the failure.
- **Annotations (Measured).** Flat on the event. A later value replaces an earlier one (`analysisId` `"7"` then `"8"` left `"8"`). A `null` annotation (`jobId: null`, as the sync writes) is skipped. A fields object passed as an extra argument lands in the message text: `"info line {\"extra\":1}"`.
- **Minimum level.** The layer does not touch `References.MinimumLogLevel` (`:405`), so `logDebug` needs a separate `Layer.succeed(References.MinimumLogLevel, "Debug")` (3.5). **Measured:** without it, a debug entry was dropped; with it, the entry landed in `requestLogs` at level `debug`.

### 4.3 How `set()` merges

`set(fields)` is `Effect.serviceOption(EvlogLogger)`, then `logger.set(fields)` when one is present, and nothing otherwise (`dist/effect/index.mjs:58-60`). `logger.set` runs `mergeFields` → `mergeInto` (`dist/audit-CccFziel.mjs:609-622`, `:1295-1307`):

| Value set twice under one key | Result |
|---|---|
| plain object and plain object | deep-merged, key by key |
| array and array | concatenated (`[...old, ...new]`) |
| any other value (number, string, class instance, `Date`) | replaced by the newer one |
| `undefined` or `null` | skipped; the old value stays |

So **`set()` cannot add to a total**. `set({ galaxy: { calls: 1 } })` twice leaves `1`. **Measured:** `set({ galaxy: { calls: 1, statuses: [200], slowestMs: 40 } })`, then `set({ galaxy: { calls: 2, statuses: [503], slowestMs: null } })`, then `set({ galaxy: { retries: 1 } })` left `{ calls: 2, statuses: [200, 503], slowestMs: 40, retries: 1 }`. `set()` with no `EvlogLogger` in context succeeded and did nothing. What is possible:

- **A running total kept by blendtype** and written whole each time: a `Ref`, or the value read back through `logger.getContext()` (`:1414-1416`). `getContext()` is reachable only through `EvlogLogger` itself (`useLogger()` requires it). Reading it optionally means `Effect.serviceOption(EvlogLogger)`, as `set()` does internally. **Measured:** three such updates under `Effect.all(…, { concurrency: 3 })` gave `calls: 3`, `slowestMs: 90` and `statuses: [200, 503, 200]`, none lost. Each read-and-write runs inside one `Effect.sync`.
- **Arrays that grow by one entry per call** (`statuses: [200]`, `durationsMs: [41]`). These concatenate without limit.
- Durations and statuses are therefore holdable. A count or a maximum needs blendtype's own arithmetic.
- `set()` called after the event is emitted is dropped with a `console.warn` (`:1288-1294`).

### 4.4 `why`, `fix` and `link` from an error inside a `Cause` (Measured)

Yes, for an `Error` failure value. **Measured:** `Effect.logError('the message', Cause.fail(new GalaxyApiError({ message, statusCode: 503, fix })))` produced `error: { name: "GalaxyApiError", message: "Error fetching version", statusCode: 503, fix: "check GALAXY_URL" }`. With a `cause` (an ofetch-like error with `statusCode` and `data`), `error.cause` carried that error's `name`, `message`, `statusCode` and `data`. A defect (`Cause.die(new TypeError('boom'))`) gave `error: { name: "TypeError", message: "boom" }`. The route is:

- `causeError` takes the first `Fail` reason, else the first `Die` (`dist/effect/index.mjs:357-361`).
- `errorFromFailure` returns an `Error` unchanged. From a non-`Error` value it keeps only a string `_tag` (`:95-100`).
- `logger.error(err)` runs `serializeError` (`dist/audit-CccFziel.mjs:1336`), which copies `ERROR_FIELDS` (`code`, `status`, `statusText`, `statusCode`, `statusMessage`, `data`, `internal`, `why`, `fix`, `link`) from any error through `readErrorField`, a plain property read for a non-evlog error (`dist/serialize-error-CH3Pz-jz.mjs:5-16`, `:95-104`; `dist/utils.mjs:274-280`). It then serialises `cause` recursively (`:105-108`).
- A v4 `Data.TaggedError` is an `Error` (`internal/core.ts:671`, `:688-701`), its fields are own properties (`InternalRecord.assignProperties`), and its `name` is the tag (`:717`). So `why`, `fix` and `link` declared as fields would be copied.

Three caveats:

- The `cause` field our errors carry is serialised too, including the caught ofetch error's `data`, which holds Galaxy's response body.
- `toJSON` on `Data.Error` (`internal/core.ts:695-697`) decides whether `data` and `internal` are hidden (`payloadFieldsHiddenBy`, `dist/serialize-error-CH3Pz-jz.mjs:23-28`). It does not affect `why`, `fix` or `link`.
- This path runs only for an Error or Fatal log entry with a cause, or for a unit opened by `withLogger`/`evlog()`, whose exit is recorded by `recordCause` (`:110-126`). `toHttpError`'s fold writes its own log and does not go through the adapter.

### 4.5 Two copies of evlog, or of effect

- **evlog's config is shared across copies of one major.** `initLogger`'s state lives on `globalThis[Symbol.for('evlog.registry.v2')]`, "so `initLogger()` and `withEvlog()` work across duplicate installs (pnpm/bun hash our 18 optional peers into store paths…)" (`dist/globalRegistry-DxlJ7DCO.mjs:125-186 @ 2.35.1`). Two majors warn: "Multiple major versions of evlog are loaded … useLogger() may throw" (`:168-171`).
- **`EvlogLogger` matches across copies (Measured).** It is `Context.Service()("evlog/effect/EvlogLogger")` (`dist/effect/index.mjs:17`), and v4 looks a service up by its string `key` (`Context.ts:1037-1051`, `:1144-1151`). With two physical evlog copies sharing one effect copy, a logger provided under copy C's tag was routed by copy A's `loggerLayer()` and written by copy A's `set()`. The two tag objects are distinct (`!==`).
- **Two copies of effect 4.1.2 interoperate (Measured).** Between two physical copies of the same version:
  - copy A's `runPromise` ran copy B's effects;
  - A's `Effect.gen` yielded them, and A's `Effect.catch` caught B's failures;
  - A's `provideService` satisfied a service B's effect required;
  - evlog-on-B's `loggerLayer()` routed A's logs to evlog-on-A's tag;
  - tsc accepts a copy-B `Effect` where a copy-A one is typed.

  Two **different** 4.x versions were not tried (**Unverified**). A v3 `Effect` where a v4 one is typed fails tsc with TS2739 (missing `[TypeId]`, `toJSON`, `[NodeInspectSymbol]`) (**Measured**).

## 5. Lockfile and dependency feasibility

### 5.1 What pins what today

- **Catalog:** `effect: ^3.19.6` and `evlog: ^2.22.3` (`pnpm-workspace.yaml`).
- **Declared by:** `effect` in blendtype and nuxt-galaxy `dependencies`. `evlog` in nuxt-galaxy and ui `dependencies`.
- **Locked:**
  - `effect@3.22.0` (`pnpm-lock.yaml:6989`, `:21729`), with dependencies `@standard-schema/spec` and `fast-check` (`:21729-21732`). `fast-check@3.23.2` and `pure-rand@6.1.0` are in the lockfile only for effect.
  - `evlog@2.22.3` (`:7516`) in **two snapshots**: one for nuxt-galaxy with `@nuxt/kit@4.6.2` (`:22445`), one for ui with `@nuxt/kit@4.5.2` and `@types/node@26.1.1` (`:22434`). One version, two physical copies today.
- **Installed packages that declare `effect`:** only drizzle-orm `1.0.0-rc.4-de6c356`, as an optional peer `'>=4.0.0-beta.83 || >=4.0.0'` (`:6857`). It is linked to 3.22.0 anyway, an unmet peer (`:21694-21698`). No installed package declares `evlog` as a dependency or peer.
- **Lockfile entries keyed on `effect@3.22.0`:** 45 lines, across 6 snapshot keys: `drizzle-orm`, `db0@0.3.4`, `unstorage@1.17.5`, `nitropack@2.13.4`, `@nuxt/devtools@3.4.4` and one `evlog@2.22.3` variant.
- **`trustPolicyExclude` holds `effect@4.0.0-beta.67`**, added in 8be6a3f247 (2026-05-19). That beta was published by `effect-bot` rather than through GitHub Actions. Nothing in today's lockfile uses it.

### 5.2 One effect copy and one evlog copy after the bump

- **effect:** 4.1.2 has no `dependencies` and no peers (its `package.json` lists only `sideEffects`). Once the catalog moves, every importer and drizzle-orm's peer resolve to one 4.1.2 snapshot, so one copy. `fast-check` and `pure-rand` leave the lockfile (**Inferred**).
- **evlog at the version level:** one version (2.35.1) is possible, since every importer takes it from the catalog.
- **evlog at the snapshot level:** not one copy today, and adding evlog to blendtype likely adds another. pnpm keys a snapshot by the optional peers it resolves for each importer. blendtype's importer has `ofetch` and `effect` but no `@nuxt/kit`, `h3` or `nitropack`, so its evlog would differ from nuxt-galaxy's and ui's (**Inferred**). Whether `dedupe-peer-dependents` merges them is **Unverified**. The registry (4.5) is what makes duplicates of one major work.
- **Peers unmet after the bump:** 2.35.1 wants `@nuxt/kit ^4.6.3` (4.6.2 and 4.5.2 installed), `nitropack ^2.13.5` (2.13.4), `express >=5.3.0` (5.2.1) and `hono >=4.13.14` (4.13.1). All are optional peers. `.npmrc` sets no `strict-peer-dependencies`, so pnpm 10.27 should warn and not fail (**Inferred**).
- **`trustPolicy: no-downgrade`:** `effect@3.22.0`, `3.22.4`, `4.0.0` and `4.1.2`, and `evlog@2.22.3`, `2.33.0` and `2.35.1`, all carry an SLSA v1 provenance attestation and were published by `GitHubActions` (`npm view <pkg>@<v> dist.attestations _npmUser`). So neither bump lowers the trust evidence (**Inferred**: the policy was not run).
- **The hand edit** AGENTS.md requires covers:
  - the two catalog lines and the importers' `version:` lines;
  - new `packages:` entries: `effect@4.1.2`, integrity `sha512-d3Oah1WyKxFLFh19yWheS5IXIVaITzxZ71JkE1rkUozq/6EcJSU5nPk5bF2QrSygZ3SQoiNQB8TsxFriyMeMaQ==`, and `evlog@2.35.1`, integrity `sha512-/iA9tkG1O0O9YOHKHi6K5b7bNC53yrhBDTZ2wqMymHsj3+QhxFOsn5kP12ngPxNwUESSll5lkvU+bYVPaV0tgQ==`, with its new peer list;
  - the re-keyed snapshots of 5.1;
  - the removal of `fast-check` and `pure-rand`.

  The proof is `pnpm install --frozen-lockfile` in a tree with `node_modules` removed.

### 5.3 npm packages that would change

| Package | From | To | Published (npm `time`) |
|---|---|---|---|
| `effect` | 3.22.0 | 4.1.2 | 2026-11-02T04:27Z |
| `evlog` | 2.22.3 | 2.35.1 (or 3.0.0-beta.2, 2026-11-04T22:40Z) | 2026-11-05T12:10Z |
| `fast-check` | 3.23.2 | removed (Inferred) | — |
| `pure-rand` | 6.1.0 | removed (Inferred) | — |
| `drizzle-orm`, `db0`, `unstorage`, `nitropack`, `@nuxt/devtools` | same versions | snapshot keys re-keyed on `effect@4.1.2` | — |

Effect 4.x so far: 4.0.0 (2026-10-01), 4.0.1–4.0.7 (to 2026-10-28), 4.1.0 (2026-10-29), 4.1.1 (2026-10-30), 4.1.2 (2026-11-02). That is ten releases in five weeks.

## 6. The `effect-v3-to-v4` and `effect-ts` skills

At `155c50c` the repository holds only `skills/effect-v3-to-v4/SKILL.md` (109 lines) and `skills/effect-ts/SKILL.md` (35 lines), with no reference files.

- **Prerequisites are unchanged:** two shallow clones, `git clone --depth 1 --single-branch https://github.com/Effect-TS/effect .repos/effect` and the same with `--branch v3` into `.repos/effect-v3`. It also checks that an existing `.repos/effect` is the canonical repo at 4.x, not `effect-smol`.
- **Prohibitions are unchanged:** "Never reintroduce a v3-shaped compatibility layer", "No `any`, no `as` casts", "No invented APIs".
- **What it produces:** a clean typecheck ("Done Condition: The project type-checks against v4"), and a summary stating the typecheck result, the test result, "every constructed replacement" and the gaps reported rather than bridged. Tests are "recommended … but it is **not** a gate". It wants `package.json` migrated before the first typecheck, and one sub-agent per file. `disable-model-invocation: true` is still set.
- **Conflicts with this repository:**
  - `.repos/` is not `repos/`. `git check-ignore .repos/effect/x` matches nothing. The root `eslint.config.mjs` ignores only `.agents`, `.claude/worktrees` and `.pnpm-store` explicitly, and otherwise leans on `.gitignore`. Two Effect checkouts under `.repos/` would show as untracked and would be read by `pnpm lint:root` (**Inferred**).
  - `repos/effect` is v3.22.0 today. `pnpm repos` picks its version from the lockfile (`scripts/repos/repos.mts:32`, tag `effect@{packageVersion}`). After the bump it would fetch `effect@4.1.2` (the tag exists, `506eef1`), and no v3 copy would remain there. AGENTS.md says to leave `repos/` as it is, since every checkout shares it.
  - "Not a gate" for tests conflicts with AGENTS.md's "Before you call work done" (the whole `test:packages` sequence).
  - "Migrate `package.json`" then "type-check" conflicts with the lockfile rules unless the lockfile is edited by hand first.
  - The skill's example check is `tsc --noEmit`. Here it is `pnpm typecheck` (vue-tsc and nuxi typecheck per package).
- **`effect-ts`** is no longer a pointer skill. Step 1 is `pnpm add effect@latest` (or `pnpm add -D effect@latest` at a monorepo root). Step 2 writes a block into `AGENTS.md`/`CLAUDE.md`: "Before writing any Effect code, first read `node_modules/effect/AGENTS.md` **completely**". `pnpm add` re-resolves the lockfile, which AGENTS.md forbids.
- **v4 ships the file.** The `effect@4.1.2` tarball contains `AGENTS.md` (433 lines), `CLAUDE.md`, `ai-docs/README.md` and `src/` (3,013 files, 56.6 MB unpacked, against 27.2 MB for 3.22.0). So the instruction the skill installs has something to read after the migration. With `shamefully-hoist=true` (`.npmrc`), `node_modules/effect` at the root is the hoisted copy (**Inferred**).

## 7. Published API and consumers

### 7.1 Effect types blendtype exports

`src/index.ts` re-exports every module (`packages/blendtype/src/index.ts:3-13`), and `exports` names only `./dist/index.*`.

- **Services:** `GalaxyFetch` (`galaxy.ts:31`, with static `Live`), `BlendTypeConfig` (`config.ts:13`), `BlendTypeLogger` (`logger.ts:37`).
- **Layers:** `makeGalaxyLayer` (`galaxy.ts:78`), `makeConfigLayer` (`config.ts:15`), `BlendTypeLoggerDefault` (`logger.ts:71`).
- **Combinators and policy:** `withRetry` (`galaxy.ts:125`), `toGalaxyServiceUnavailable` (`:95`), `defaultRetryPolicy` (a `Schedule`, `:114`), `blendTypeLog` (`logger.ts:84`).
- **Effects:** 19 `*Effect` operations (`getVersionEffect`, `getWorkflowEffect`, … `uploadFileToHistoryFromBufferEffect`).
- **Errors:** 13 `Data.TaggedError` classes (`errors.ts:8-78`, `galaxy.ts:87`, `:91`, `histories.ts:13`, `config.ts:9`, `index.ts:15`).
- **Promise wrappers:** every one takes `layer: Layer.Layer<GalaxyFetch>` (for example `workflows.ts:39`, `histories.ts:82`), so a caller who never writes Effect still holds an Effect type, and the rejection changes (3.1).

### 7.2 Effect types nuxt-galaxy exposes

- **`exports`:** `.` → `dist/types.d.mts` / `dist/module.mjs`, plus `./migrate` and `./seed`. `src/runtime/types/nuxt-galaxy.ts` exports no Effect type (`:11-295`).
- **Server utilities auto-imported into the app's server:** `addServerImportsDir(resolver.resolve('./runtime/server/utils'))` (`module.ts:397`). The generated `nitro-imports.d.ts` lists `Drizzle`, `UrlFetch`, `UrlFetchError`, `checkGalaxyHealthEffect`, `runGalaxyEffect` and `useDrizzle` (`packages/ui/node_modules/.cache/nuxt/.nuxt/types/nitro-imports.d.ts:4-197`). Top-level files that import `effect` there:
  - `evlog-effect.ts`: `runGalaxyEffect` and `runTaskEffect` with `BlendTypeLogger` in `R`, `evlogEffectLogger`, `BlendTypeLoggerEvlogLayer`;
  - `httpError.ts`: `toHttpError` takes a `Cause`;
  - `drizzle.ts`: `Drizzle`;
  - `fetch.ts`: `UrlFetch`, `UrlFetchError`;
  - `health.ts`: `checkGalaxyHealthEffect`, `CheckGalaxyHealthError`;
  - `galaxyProxy.ts`: `answerGalaxyProxy`, typed against `TaggedFailure`;
  - `galaxyCache.ts`;
  - `galaxy.ts`: `useGalaxyLayer`, returning blendtype's layer.
- **App utilities auto-imported into the client** (`module.ts:383`): `SupabaseClientLayer`, `SupabaseClaimsLayer` (`Context.Tag`), `SupabaseConfigLive`, `uploadFileToStorageEffect`, `insertUploadedDatasetEffect`, `getSupabaseUser`, `getWorkflowAnalysesEffect` and five tagged errors (`runtime/app/utils/supabase.ts:25-177`, `analysis.ts:10-23`).

### 7.3 Versions and releases

- **One version, lockstep.** blendtype, nuxt-galaxy and `@gaas/ui` are "released together, at one version, from a clean `main`" (`docs/agents/release.md`). All three read `0.0.4-beta.9`. `.versionrc.json` bumps all three. The mirror's publish workflow "refuses a tag that does not match every package's version" (ADR 0006).
- **How a bump is chosen.** "Below 1.0 a breaking change is a minor bump. `release:beta` always bumps at patch level: 0.0.4-beta.3 → 0.0.4-beta.4" (`docs/agents/release.md`, `package.json:28`). A major is not on that path. Changing the root `release*` scripts needs a ticket or an ADR (AGENTS.md, ADR 0006).
- **What a consumer's range sees.** A caret range on `0.0.x` matches only that patch, so a consumer on `^0.0.4-beta.9` does not take any other `0.0.y` automatically (npm semver; **Inferred** for this case).
- **`effect` stays a direct dependency** of blendtype and nuxt-galaxy, not a peer. A consumer that also uses Effect v3 gets two copies whose types do not unify. One on v4 may still get two if the versions differ (**Inferred**).
- **`@gaas/ui`:** no source file imports `effect`. Its blendtype imports are types and plain constants (`JobStates`, `GalaxyStates`). It calls `useUploadFileToStorage` (`packages/ui/app/components/dataset/upload.vue:17`), whose Promise rejection changes (3.1). It is bumped with the others by the lockstep release.
- **Docs that name v3 APIs:**
  - `docs/content/3.packages/1.blendtype/*` (8 pages, `6.effect-patterns.md` among them) and `docs/content/3.packages/2.nuxt-galaxy/{3.server,4.database}.md`: 95 matches of `Effect.`, `Layer.`, `Context.Tag` or `Data.TaggedError`;
  - `docs/content/2.concepts/3.sync-contract.md`, `docs/LOGGING-SPEC.md` and ADR 0002;
  - `packages/blendtype/README.md`, AGENTS.md and both package AGENTS.md files.

  The docs site is linted (fenced snippets are parsed) and generated, but not typechecked (`docs/AGENTS.md`).

## 8. Slicing evidence

Dependencies only; the slicing is for the session.

- **blendtype cannot migrate and publish on its own, for two independent reasons:**
  - **Code.** nuxt-galaxy composes 18 of blendtype's 19 `*Effect` operations inside its own `Effect.gen` (`createHistoryEffect`, `getInvocationEffect`, …, set intersection of the two packages' identifiers). It also provides `GalaxyFetch` and `BlendTypeLogger`. A v3 `Effect` is not assignable where a v4 one is typed (TS2739, **Measured**, 4.5), and the reverse is assumed (**Inferred**); whether it would run was not tried. The only nuxt-galaxy route that would survive a v4 blendtype would be the Promise wrappers, which it does not use.
  - **Release.** The lockstep release and the publish workflow's version check (7.3) publish all three or none.
- **One catalog entry** (`effect: ^3.19.6`) serves both packages. Keeping them on different majors in one workspace would need a second, named catalog entry. AGENTS.md allows named catalogs, but says to change `pnpm-workspace.yaml` "only when a ticket asks for it".
- **The gate builds first.** `pnpm build` comes before the tests, because nuxt-galaxy's and ui's tests load blendtype's built `dist` (AGENTS.md). After a source change to blendtype, "most tests mock the fetch layer and stay green" (`packages/nuxt-galaxy/AGENTS.md`). So the commit that moves the catalog has to carry both packages' code changes for `test:packages` to pass (**Inferred**).
- **Logging step 1 does not need v4.** `Effect.log*` and `Effect.annotateLogs` exist in v3. The bridge already routes them to evlog with annotations under `effectAnnotations` (`evlog-effect.ts:63-83`, `:162-172`). So step 1 could land before the bump, on v3, or after it. Removing `BlendTypeLogger` changes the `R` of `runGalaxyEffect`/`runTaskEffect`, which are public through auto-import (7.2), and touches the 12 nuxt-galaxy test files and four blendtype ones #41 lists.
- **Step 2 needs v4.** `evlog/effect` peers `effect ^4.1.1` and imports `effect/http`. It can be its own merge request after the bump. The bridge must be rewritten in the bump itself either way, because `Logger.replace`, `Logger.minimumLogLevel`, `LogLevel`, `LogSpan` and `List` are gone (2.2).
- **Step 3 needs step 2's result,** an ADR, and blendtype depending on evlog (a lockfile edit, 5.2). It can be a separate merge request.
- **#237** lands first and touches `api/db/analyses/[id]/sync.post.ts` and `tasks/galaxy/sync-analyses.ts`, both in this migration (`Effect.tryPromise` thunk forms, 3.8; `Effect.catchAll`, 2.2).
- **#238** relies on #41's per-call wrapper and signal, and may remove the whole-sync `Effect.retry` (`analysis.ts:504-512`) whose `Schedule.delayed`/`intersect` this migration rewrites.
- **Docs pages** (7.3) change with whichever merge request changes the APIs they show, or the docs gate fails on lint at most, since they are not typechecked.

## 9. Test-strategy evidence

### 9.1 Tests that would catch a behaviour change

| Area | Test | What it pins |
|---|---|---|
| Retry counts per operation | `packages/blendtype/test/retries.test.ts` | 4 sends for a read on a constant 503, 1 for a write; every operation listed |
| Sync retries within a run | `packages/nuxt-galaxy/test/server/utils/grizzle/sync/analysis.test.ts:1155-1165` | `maxRetries + 1` attempts; the saved `next_sync_at` delay (`:1227`) |
| Fold of a `Cause` | `test/server/utils/httpError.test.ts` | named failure → status, defect → logged 500 with `cause` text, interruption rethrown, mixed causes (`Cause.sequential`) |
| Mixed causes through handlers | `test/server/api/db/workflows{,-delete,-state,-active}.test.ts` | composite causes reaching the status map |
| Defect at the health route | `test/server/api/galaxy/health.test.ts` | `Drizzle.Live` dying → `down` |
| Promise wrapper rejection | 8 blendtype test files, 29 uses of `extractFiberFailure` | the **v3** `FiberFailure` shape |
| Logger bridge | `test/server/utils/evlog-effect.test.ts` (about 20 cases) | global fallback, level mapping, `effectAnnotations`/`effectSpans`, debug to the global logger, `effectCause`, `BlendTypeLoggerEvlogLayer` |
| `effectCause` on a cleanup failure | `test/server/utils/grizzle/histories.test.ts` | the field `histories.ts:127-135` writes |
| Stream logging | `test/server/utils/grizzle/sync/output.test.ts` | `logStreamBytes` |
| TUS upload | `packages/blendtype/test/histories.test.ts:65`, `:600` | `uploadWithTus` against a mocked `tus-js-client` |
| Proxy fold | `test/server/utils/galaxyProxy.test.ts` | `answerGalaxyProxy` |
| Task | `test/server/tasks/galaxy/sync-analyses.test.ts`, `test/server/tasks/integration/sync-flow.test.ts` | batch path, `catchAll` result |

The bridge tests pin behaviour that the logging steps remove on purpose. Once rewritten, they no longer guard what they guard today.

### 9.2 Gaps a characterisation pass would need to cover

1. **Retry delays.** Only counts are pinned. Neither blendtype's 100/200/400 ms nor the sync's in-run cap at `retryMaxDelayMs` (`Schedule.delayed` → `modifyDelay`) is asserted.
2. **`catchIf` with a defect beside the typed error** (6 sites, 3.2). No test drives a mixed cause through a `catchIf`.
3. **What a Promise wrapper's caller receives** on failure, stated as a contract rather than through the v3 helper (3.1).
4. **Debug and info entries reaching the request's and the task's event** after the bridge goes, including the minimum level (3.5). Today this is pinned only by bridge tests.
5. **Annotation fields on the event:** which keys land flat, and what a later entry with the same key does (4.2–4.3). The sync annotates `analysisId` and friends per analysis (`sync/analysis.ts:490-497`, `job.ts:241-248`, `output.ts:191-198`, `:317-324`, `lock.ts:42-49`, `:68-75`). On one task event, a later value replaces an earlier one, and a `null` is skipped.
6. **The error text of the nested runs in transactions** (`analyses.ts:141`, `:195`). Not asserted. `test/server/utils/grizzle/analyses.test.ts:281-301` fails the insert before the nested run, and `:490-505` rejects the whole transaction. Neither makes the nested `runPromise` itself reject, whose text changes (3.1).
7. **An interruption aborting the HTTP request:** new with #41's wrapper, so it has no test yet.
8. **Layer builds under nested provides** (3.7): none.
9. **The client upload** (`useUploadFileToStorage`): only reached through a mocked composable in `packages/ui/test/pages/datasets.test.ts:42`.
10. **The packed modules on v4,** as a stranger installs them (the packed-module probe in the repository's practice). The workspace gate cannot see a consumer holding two effect copies.

## 10. What running it showed

Scripts and outputs are in the session scratchpad, `/tmp/claude-1000/-home-rplanel-projects-gaas/525ab14c-1007-4b94-a738-fbd4e96548fb/scratchpad/effect-v4-research/run/` (`scripts/`, `evlog.out`, `behaviour.out`):

- `effect@4.1.2` and `evlog@2.35.1` were installed with `npm install --ignore-scripts` into `pkgA` (and a second copy into `pkgB`). npm added two packages for that pair, since effect 4.1.2 has no dependencies.
- `pkgC` holds a copy of evlog whose `effect` is a link to `pkgA`'s, which gives two evlog copies over one effect copy.
- v3 comparisons ran GaaS's installed `node_modules/.pnpm/effect@3.22.0`.
- Types were checked with tsc 5.9.3 under `strict`. Node 24.18.0.

| Run | Result | Section |
|---|---|---|
| `loggerLayer()` with a request logger provided as `EvlogLogger` | routed: entries in `requestLogs`, annotations flat, pre-set field kept | 4.2 |
| `useLogger(event)` as `EvlogLogger`, tsc | compiles, no cast | 4.2 |
| debug entry, default level / `MinimumLogLevel` `"Debug"` | dropped / recorded at `debug` | 3.5, 4.2 |
| error entries with causes | message dropped, no `requestLogs` line; three errors merged into one mixed `error` | 4.2 |
| warn entry with a cause | no error recorded | 4.2 |
| annotations set twice, and `null` | last wins; `null` skipped | 4.2 |
| `set()` twice: scalar, array, `null`, new key | overwritten, concatenated, skipped, added | 4.3 |
| `set()` outside a unit | succeeds, no-op | 4.3 |
| caller-kept counter via `getContext()`, concurrency 3 | exact totals | 4.3 |
| tagged error with `statusCode`/`fix`/`cause` in a logged cause | all on `error`, `cause` serialised with `data` | 4.4 |
| two evlog copies, one effect | routed across copies | 4.5 |
| two effect 4.1.2 copies | interoperate at runtime and in tsc | 4.5 |
| v3 `Effect` typed as v4 | TS2739 | 4.5 |
| `runPromise` rejection, v3 / v4 | `(FiberFailure) GalaxyApiError` / the `GalaxyApiError` instance | 3.1 |
| `catchIf` on fail + die, v3 / v4 | handler ran / skipped, `Die, Die` | 3.2 |
| `onError` dying beside a failure, v3 / v4 | `Fail, Die` / `Die, Die` | 3.2 |
| `Cause.squash(interrupt)`, v3 / v4 | `InterruptedException` / `Error("All fibers interrupted without error")` | 3.4 |
| `Cause.pretty` of an error with a `cause`, v3 / v4 | stack only / stack plus `[cause]:` block | 3.3 |
| `Logger.make` option keys, v3 / v4 | `annotations, cause, context, date, fiberId, logLevel, message, spans` / `cause, date, fiber, logLevel, message` | 3.5 |
| nested `provide` of one layer object, v3 / v4 | built twice / once | 3.7 |
| `Effect.context()` + `runSyncWith` from a callback | logger and annotation reached | 3.8 |
| `tryPromise` signal under `Effect.timeout`, v3 / v4 | aborted / aborted | 3.6 |
| `Effect.async` / `Effect.callback` signal on interruption | fires in both | 3.6 |
| thunk `tryPromise` error tag, v3 / v4 | `UnknownException` / `UnknownError` | 3.8 |
| retry send times, blendtype policy, v3 / v4 | 1/107/309/713 / 2/104/304/706 ms | 3.8 |
| retry send times, sync policy capped at 250 ms, v3 / v4 | 1/102/304/556 / 0/101/303/554 ms | 3.8 |
| naive `delayed` → `modifyDelay` rename, tsc | TS2345 | 3.8 |
| `runPromise` of a fiber that never resumes, v4 | process exits after 7–11 ms (no keep-alive) | 3.6 |
| class service with `static Live`, tagged error with `fix`, `tryPromise` with a signal, tsc | compiles | 2.3 |

Not run: two different 4.x versions side by side; a real Nuxt request through evlog's Nitro plugin (the stand-in is the function the plugin calls); pnpm's peer-variant deduplication (5.2).

## 11. Facts that would make step 3 stall

- **The adapter is beta by its own changelog:** "its exports and the fields it writes may change in a minor release" (`CHANGELOG.md:61 @ 2.35.1`). evlog 3.0 is in beta. Its adapter is unchanged so far, but its error serialisation drops `statusCode` (4.1).
- **The adapter imports `effect/http`,** which is `@stability unstable`: breaking changes are allowed in an effect minor (4.1). blendtype's evlog range and effect range would have to move together.
- **`set()` cannot sum.** A scalar set twice is replaced, arrays concatenate, `null` is ignored (4.3). Totals need blendtype to keep its own counter (a `Ref`, or `getContext()` through `Effect.serviceOption(EvlogLogger)`), or to write arrays that grow with every call.
- **"One evlog copy" is not true today** at the snapshot level: two snapshots of 2.22.3 (5.1). A blendtype importer likely adds a third peer variant (**Inferred**). It is true at the version level. Whether that criterion is met depends on which reading the ticket means.
- **Optional peers go unmet:** 2.35.1's `@nuxt/kit ^4.6.3` and `nitropack ^2.13.5` are newer than what is installed. These should be warnings, not failures (**Inferred**, 5.2).
- **The adapter drops the log message** of every error entry, and merges every error in a request into one `error` field whose name, message, status and advice can come from different errors (**Measured**, 4.2). It does not write the `effectCause` and `cause` fields #45 settled, which `docs/LOGGING-SPEC.md` names. A request that logs a recovered failure and then fails would report a mixed error.
- **Not stalling factors:**
  - trust policy (both carry provenance, 5.2);
  - the "any JavaScript runtime" rule (no Node built-in reachable, 4.1);
  - `why`/`fix`/`link` (read from any `Error`, **Measured**, 4.4);
  - the spike (routes onto Nuxt's logger, **Measured**, 4.2);
  - totals (possible with a caller-kept counter, **Measured**, 4.3);
  - a second evlog copy (tags match across copies, **Measured**, 4.5).

## 12. Contradictions with #41 as written

- **Footprint:** 23 and 93 files now (src plus test), against 20 and 67. API counts are also higher (`Effect.provide` 427, `Effect.gen` 219, `Data.TaggedError` 126, `Context.Tag` 54, `Effect.tryPromise` 84 in `src`).
- **"`Data.TaggedError` → `Schema.TaggedError`"** is optional in v4, not a structural rename (2.3). The sync note found the same.
- **"Module-level state such as `initLogger`'s config is per copy"** has not held since evlog 2.23.0 (#468): config lives in a `globalThis` registry shared by every 2.x copy (4.5).
- **"One evlog copy in the lockfile"** already fails at the snapshot level today (5.1).
- **"Needs a major version"** is not how the repository versions: lockstep `0.0.4-beta.N`, `release:beta` bumps the prerelease patch, and below 1.0 a breaking change is a minor (7.3).
- **`effect-ts` is "a pointer skill whose one instruction is to read `node_modules/effect/AGENTS.md`"**: it now runs `pnpm add effect@latest` and edits `AGENTS.md` (6). The v4 `AGENTS.md` is 433 lines at 4.1.2, against 409 at rc.117.
- **The bridge's premise that "the request logger … does not expose a debug method"** (`evlog-effect.ts:134-136`) is true of 2.22.3 and false from 2.31.0 (4.2).
- **Not #41, but the sync note §3 and Effect's own `migration/fiber-keep-alive.md`:** "v4 keeps the process alive while a fiber waits" does not hold for `runPromise` in 4.1.2 (**Measured**, 3.6).

## 13. Questions for the grilling session

Each lists the options the facts allow. None is answered here.

1. **Where does logging step 1 land?** Before the v4 bump, on v3 (it needs nothing from v4, section 8); in the bump's merge request; or right after it.
2. **How is the API migration cut?** One merge request moving the catalog and both packages' code at once (forced by the shared catalog, the built `dist` and the lockstep release); or a temporary second named catalog entry, which needs a ticket for `pnpm-workspace.yaml` and does not help while nuxt-galaxy composes blendtype's effects.
3. **`Data.TaggedError`:** keep it (126 sites unchanged), or move to `Schema.TaggedError` now, later, or only where fields such as `why`/`fix`/`link` are added.
4. **`Context.Service` syntax:** class syntax, keeping static `Live` members and the `'@blendtype/…'` ids; or function syntax.
5. **`defaultRetryPolicy`, a public export:** `Schedule.max([exponential, recurs(3)])`, whose type changes; `Effect.retry({ schedule, times, while })`, which stops exporting a schedule; or keep exporting a schedule under another shape.
6. **The Promise wrappers' rejection:** accept v4's raw tagged error and document it; or keep a wrapper that preserves a stable shape.
7. **The version:** a `release:beta` patch prerelease as today; a minor; or leaving beta. Is a `BREAKING CHANGE:` footer enough for the changelog?
8. **`effect` as a dependency or a peer** of blendtype and nuxt-galaxy, given that consumers holding their own effect get two copies.
9. **evlog target:** 2.35.1 now; or 3.0 once out, which drops `statusCode` from logged errors and needs Node 22.
10. **What "one evlog copy" means** for the acceptance criterion: one version in the lockfile, or one snapshot. If one snapshot, what about the nuxt-galaxy/ui split that exists today?
11. **Totals with `set()`:** blendtype keeps counters and writes them whole; per-call arrays; or both (counts as scalars, statuses as an array). Field names and any cap are to settle with `docs/LOGGING-SPEC.md`.
12. **Debug entries:** set `References.MinimumLogLevel` to `"Debug"` in `runGalaxyEffect`/`runTaskEffect`; or let debug drop at `Info`. Should debug lines sit in the wide event's `requestLogs` (where `loggerLayer()` puts them), or elsewhere?
13. **Error entries:** accept `loggerLayer()`'s shape (message dropped, every error in a request merged into one `error` field, measured in 4.2); or keep a small `Logger.make` of nuxt-galaxy's own that keeps `effectCause` and the message; or route only some levels through `loggerLayer()`. What do `effectCause` and `cause` become in `docs/LOGGING-SPEC.md`?
14. **The characterisation pass:** which gaps from 9.2 to cover before the bump, which after, and which to accept uncovered.
15. **The skill:** run `effect-v3-to-v4` as written, with `.repos/` clones, which then need ignoring for git and ESLint; point it at `repos/effect` plus a separate v3 checkout; or follow its lookup discipline without the skill. Its typecheck-only done condition would sit under AGENTS.md's full gate either way. And `effect-ts`: install it as written (`pnpm add`, an `AGENTS.md` block), or take only its `AGENTS.md` instruction.
16. **The sync's whole-sync retry:** migrate its `Schedule.delayed`/`intersect` mechanically in #41, though #238 may remove it; or leave the rewrite to #238.
17. **Client-side Effect** (`runtime/app/utils/supabase.ts`, `analysis.ts`, `useUploadFileToStorage`): in the same merge request as the server, or its own.
18. **Docs pages** (95 v3 references in `docs/content`, ADR 0002, the sync contract page): with the API change, or in a follow-up, given that only lint guards them.

## 14. Sources

Effect and Effect tooling:

- Effect v4 examples and tests at `d9101fc`: `ai-docs/src/01_effect/03_services/01_service.ts`, `ai-docs/src/01_effect/04_errors/01_error-handling.ts`, `ai-docs/src/08_observability/10_logging.ts`, `ai-docs/src/06_schedule/10_schedules.ts`, `packages/effect/test/EffectKeepAlive.test.ts`, and the `Schedule.modifyDelay` JSDoc example (`Schedule.ts`).

- Effect v4: `https://github.com/Effect-TS/effect`, `main` at `d9101fc` (2026-11-08), `packages/effect` 4.1.2. Files read: `MIGRATION.md`; `migration/{v3-to-v4,error-handling,layer-memoization,yieldable,fiber-keep-alive,services}.md` (v3-to-v4 searched by symbol); `packages/effect/src/{Effect,Layer,Data,Context,Exit,Cause,Schedule,Logger,References,HashMap,Console,Duration,Schema}.ts`; `packages/effect/src/internal/{core,effect,references}.ts`; the `@stability` headers of `packages/effect/src/http/*.ts`.
- Effect v3: `repos/effect` at 3.22.0 (`internal/runtime.ts`).
- `effect@4.1.2` tarball from npm (`package.json`, `AGENTS.md`, file list).
- Effect skills: https://github.com/Effect-TS/skills at `155c50c`, `skills/effect-v3-to-v4/SKILL.md`, `skills/effect-ts/SKILL.md`.
- Earlier note: `docs/research/2026-11-08-sync-refactor-effect-v4.md` (its §3 table and sources).

evlog:

- `evlog@2.35.1` and `evlog@3.0.0-beta.2` tarballs from npm: `dist/effect/index.{mjs,d.mts}`, `dist/audit-CccFziel.mjs`, `dist/serialize-error-CH3Pz-jz.mjs`, `dist/utils.mjs`, `dist/globalRegistry-DxlJ7DCO.mjs`, `dist/nitro/v3/useLogger.mjs`, `dist/types-DPijvelM.d.mts`.
- Installed `evlog@2.22.3` (`dist/*.d.mts`, `dist/runtime/server/useLogger.mjs`).
- evlog's own tests, docs page and example at tag `evlog@2.35.1`: `packages/evlog/test/effect/{layers,cause}.test.ts`, `apps/docs/content/4.integrate/frameworks/17.effect.md`, `examples/effect/src/index.ts`; and `dist/nitro/plugin.mjs` for how the request logger is built.
- Scratch runs: section 10.
- Changelog: https://github.com/evloghq/evlog/blob/evlog@2.35.1/packages/evlog/CHANGELOG.md
- Releases: https://github.com/evloghq/evlog/releases/tag/evlog%402.35.1, https://github.com/evloghq/evlog/releases/tag/evlog%402.35.0, https://github.com/evloghq/evlog/releases/tag/evlog%403.0.0-beta.0, https://github.com/evloghq/evlog/releases/tag/evlog%403.0.0-beta.2
- Adapter docs, as cited by #41: https://evlog.dev/integrate/frameworks/effect (not re-read; the source above was used instead).

npm registry queries (2026-11-08): `npm view effect dist-tags time`, `npm view evlog dist-tags versions time peerDependencies`, `npm view <pkg>@<v> dist.attestations _npmUser dist.integrity dependencies`.

GaaS: `pnpm-lock.yaml`, `pnpm-workspace.yaml`, `.npmrc`, `.gitignore`, `eslint.config.mjs`, `.versionrc.json`, `package.json`, `docs/agents/release.md`, ADR 0006, `scripts/repos/repos.mts`, GitLab issues #41 (with its 2026-11-08 comment), #237, #238, #239, #240.
