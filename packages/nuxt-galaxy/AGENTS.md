# nuxt-galaxy

The Nuxt module: Galaxy access, the database, the server routes, the queries and composables. It holds everything a GaaS app needs but presentation, which stays in `@gaas/ui` (ADR 0009), so another UI could replace that layer.

## Module dependencies

The module installs what it needs and nothing only the UI layer needs. Each is both a `moduleDependencies` entry in `src/module.ts` and a package dependency: an app on this module alone has nothing else to install them from, and fails to load with "Could not resolve `@pinia/nuxt` (specified as a dependency of `nuxt-galaxy`)" when the package dependency is missing. `test/module/dependencies.test.ts` reads what the fixture installed.

- `@nuxtjs/supabase`, with the client on the `galaxy` schema and **no sign-in redirect options**: the pages they name belong to whichever UI the app uses, and Nuxt concatenates a dependency's array defaults with the app's, so a public page set here is one no app could remove. `@gaas/ui` sets its own.
- `@pinia/nuxt` and `@pinia/colada-nuxt`, because the queries in `runtime/app/queries` are Pinia Colada query options. Nuxt skips a module dependency the app already lists. `@pinia/nuxt` takes 0.11 on Pinia 3 and 1.x on Pinia 4, so its range allows both, while the package dependency stays `^0.11.3`.
- Not `@nuxt/content`: only the UI layer's wiki reads it (ADR 0008).

Nuxt checks a `version` against the copy it loads: the app's own when the app lists the module, and this package's dependency otherwise. A mismatch fails the build, so a range must hold both (#191).

A check inside the workspace cannot see what only the packed module shows. The lockfile holds one version of each module above, so a range too narrow passes here (#191). The playground, the fixture and the `dist` stub `dev:prepare` builds all load the module from `src`, so a path into `runtime/` that names a `.ts` file resolves here and in no packed module (#193). Prove a change to a range, or to such a path, on the packed module installed in an app outside the repo.

`h3` is a peer dependency because the event a handler is handed is the app's Nitro's, and a devDependency so that the workspace resolves this package's declared copy rather than whatever the root hoists (#81).

## Writing Effect code

nuxt-galaxy is on Effect 4, a peer dependency the app installs, as blendtype is. Before writing Effect code, read `node_modules/effect/AGENTS.md` completely: it is the version's own guide, and v4 renamed or removed much of what v3 code and older examples show. Keep `Data.TaggedError` for an error class; `Schema.TaggedError` is for an error that crosses a wire as data, and none here does (#249).

## Server

- A handler file under `runtime/server/api` or `runtime/server/middleware` is not a route until `src/module.ts` registers it with `addServerHandler`: a module's server directory is not scanned. An endpoint test imports the handler and cannot see the omission; `test/module/routes.test.ts` checks every handler file against the registrations, both ways.
- `galaxyGuard` (`runtime/server/middleware`) settles who may call each `/api/galaxy/*` endpoint, from `GALAXY_ROUTE_ACCESS`. An `/api/db` handler holds its own level.
- `runtime/shared/` holds only the pure helpers both halves must agree on byte for byte, such as the `<toolId>@<version>` key the endpoint serves under and the composable looks up with. No runtime imports and no side effects: anything with a direction belongs in `app/` or `server/`. A type-only import from `blendtype` is erased, so it is fine.
- Reach the database through `useDrizzle()` (`runtime/server/utils/drizzle.ts`), which `Drizzle.layer` also provides, never through a client of your own. It reads `databaseUrl` from the runtime config, so `NUXT_GALAXY_DRIZZLE_DATABASE_URL` overrides it on a built server (#202). It throws on an empty URL rather than hand `''` to postgres.js, which would connect to localhost:5432; `Drizzle.layer` then dies, so a handler that catches only failures does not see it (the health route adds `catchDefect`).

### Route parameters

Measured against h3 1.15.11's router (#28): on a matched route a parameter is never `undefined`, but a middle one can be the empty string (`/api/galaxy/workflows//versions` matches with `workflowId === ''`). A handler that returns `undefined` sends 200 with an empty body. Refuse instead, with the answer the endpoint gives for an id it cannot use; `Number.parseInt` folds the empty and the unusable case into one `NaN`:

```typescript
const parsed = Number.parseInt(getRouterParam(event, 'analysisId') ?? '', 10)
if (Number.isNaN(parsed)) {
  throw createError({ statusCode: 404, statusMessage: 'Analysis not found' })
}
```

### Folding an effect at the handler boundary

`runGalaxyEffect` ends in `Effect.runPromise`, so a failed effect rejects and Nitro renders a generic 500. h3 produces a status only when the handler throws `createError` outside Effect, so the failure leaves the effect as a value and the handler throws at the boundary (ADR 0002).

Fold with `Effect.exit`, not `Effect.result` (#40). `Result` recovers the error channel only: a defect (a `throw` inside `Effect.gen`, `Effect.die`) or an interruption passes through, never reaches `toHttpError`, and writes nothing to evlog. `toHttpError` takes the whole `Cause`: a named failure gets its mapped status, a defect the logged 500, and an interruption is rethrown unanswered.

```typescript
const result = await runGalaxyEffect(event, program.pipe(
  toGalaxyServiceUnavailable,
  Effect.provide(finalLayer),
  Effect.exit,
))

return Exit.match(result, {
  onFailure: cause => toHttpError(event, cause, 'galaxy histories'),
  onSuccess: value => value,
})
```

Hand the whole cause over. A handler that needs to read the failure reads it with `Cause.findErrorOption` and still passes the cause on.

## Database and migrations

- A migration is a drizzle-kit migration in `src/runtime/server/db/migrations/`: `pnpm drizzle:generate` after a schema change, or a custom migration for what Drizzle cannot express (grants, policies, routines, the realtime publication). `src/runtime/server/db/README.md` has the order they must run in and the procedure. Apply them with `pnpm drizzle:migrate`, then run `pnpm supabase:generate:types`.
- On a rename, `drizzle:generate` asks which column or table was renamed and refuses without a terminal. Drive it through a pseudo-terminal.
- Grant the API roles by hand, in the migration that adds a `galaxy` table, view, sequence or routine: `anon` and `authenticated` get nothing by default. A table or view gets `SELECT`, plus a write only when the browser makes it through the user's session (the sync and the routes write with Drizzle or the service role). A routine gets `REVOKE EXECUTE … FROM PUBLIC`, its own, since a schema-wide revoke covers only the routines that exist when it runs. `test/server/db/apiRoles.test.ts` holds the allow-list and fails on an object left out of it; `test/server/db/routineRevokes.test.ts` reads the migrations' SQL and fails on a routine in any schema the API exposes with no revoke, the schemas coming from `supabase/config.toml` (#222).
- Seeding has no script: `pnpm exec nuxt-galaxy-seed <config.json> --dry-run`, then without `--dry-run`. The seed and migrate bins import compiled `.js` from `dist/runtime/server/lib`, and after `dev:prepare` that directory is a link to the `.ts` sources, so they fail with `ERR_MODULE_NOT_FOUND`: run `pnpm prepack` first, and `pnpm dev:prepare` afterwards to return to CI's state. `src/runtime/server/db/seed.json` is gitignored; commit only `seed.example.json`.

## Environment variables

| Variable | Read by | Default |
|---|---|---|
| `GALAXY_URL` | the module | `http://localhost:9000` |
| `GALAXY_API_KEY` | the module | `fakekey` |
| `GALAXY_EMAIL` | the module | `admin@example.org` |
| `GALAXY_DRIZZLE_DATABASE_URL` | the module, the bins, the drizzle-kit configs | local Supabase, port 54322, for the module; none for the others |
| `SUPABASE_URL` | `@nuxtjs/supabase`, at build; the module, copied at build into `public.supabaseUrl`; the service-role client | none |
| `SUPABASE_KEY` | `@nuxtjs/supabase`, at build | none |
| `SUPABASE_SECRET_KEY` | `@nuxtjs/supabase`, then the service-role client (`runtime/server/utils/grizzle/supabase.ts`) | none |

- The module reads its four when the app is built and in development. A built server keeps those values and takes a new one under its `NUXT_` name: `NUXT_PUBLIC_GALAXY_URL`, `NUXT_GALAXY_API_KEY`, `NUXT_GALAXY_EMAIL`, `NUXT_GALAXY_DRIZZLE_DATABASE_URL`. Each has a default, so an unset variable is never empty: the build's "Missing galaxy …" warning fires only when the app's config sets one to `''`, and a forgotten `GALAXY_API_KEY` shows up as Galaxy refusing `fakekey`.
- On a built server, `@nuxtjs/supabase` reads `NUXT_PUBLIC_SUPABASE_URL` and `NUXT_PUBLIC_SUPABASE_KEY`, never `SUPABASE_URL` or `SUPABASE_KEY` (only the service-role client falls back to `SUPABASE_URL`). The playground has no `.env` at build time, so start its built server with the two `NUXT_PUBLIC_` names. Without them every page answers 500, and the log blames `@pinia/nuxt`'s `app:rendered` hook ("reading 'state'"): Nuxt registers every plugin's hooks before running any plugin, so when the Supabase plugin throws, the Pinia plugin never sets up `$pinia`, but its hook still runs and hides the Supabase error (#314). Moving to `@pinia/nuxt` 1.x does not help: 1.0.3's hook is the same.
- `public.supabaseUrl` is meant to send datasets to Galaxy as a blob, rather than by signed URL, when Supabase is local (`uploadDatasetsEffect` in `runtime/server/utils/grizzle/datasets.ts`), since a remote Galaxy cannot reach `127.0.0.1`. It never decides: Nitro turns an unset `useBlobUpload` into `''`, which the `??` keeps (#181). Against a local Supabase and a remote Galaxy, set `NUXT_PUBLIC_GALAXY_USE_BLOB_UPLOAD=true`, as the root `playground/nuxt.config.ts` does with `useBlobUpload: true`.
- The service-role client takes the secret key from `@nuxtjs/supabase`'s config, then falls back to `NUXT_SUPABASE_SECRET_KEY`, `SUPABASE_SERVICE_KEY`, `SUPABASE_SERVICE_ROLE_KEY`, `NUXT_SUPABASE_SERVICE_KEY` and `NUXT_SUPABASE_SERVICE_ROLE_KEY`, and last to the config's `serviceKey`.
- Each tool reads the `.env` of its own directory. The bins and drizzle-kit read `packages/nuxt-galaxy/.env` when run from here; `pnpm dev` (`nuxi dev playground`) reads `packages/nuxt-galaxy/playground/.env` unless given `--dotenv ../.env`. Neither directory has a tracked example. Two other apps track one: the root app's `playground/.env.example` (local Supabase on 54322) and `@gaas/ui`'s `packages/ui/.playground/env.example` (a placeholder database URL). `packages/nuxt-galaxy/playground/.env.test` holds only the tests' fake settings.

## Tests

`pnpm test` runs three Vitest configurations in turn, and a failure in one stops the rest: `vitest.config.ts` (module and app code), `vitest.config.server.ts` (`test/server/`) and `vitest.config.playground.ts` (`playground/test/`). Run one file under its own configuration, from this directory: `pnpm vitest run --config vitest.config.server.ts test/server/api/galaxy/instance.test.ts`.

- **blendtype is the built one.** Its `exports` name only `dist/`, so after a change to blendtype's source run `pnpm --filter blendtype build`, or these tests run the old code. Most tests mock the fetch layer and stay green; only one that inspects a URL or a body fails, and it reads like a bug in the new code.
- **A `vi.mock('blendtype', …)` lists its exports by hand.** A new value import from `blendtype` in runtime code breaks every such mock ("No X export is defined on the blendtype mock"): add the export to each, from `await vi.importActual<typeof import('blendtype')>('blendtype')` inside an async factory. `grep -rl "vi.mock('blendtype'" test` lists them. A type-only import costs nothing.
- **A new `addImports` name** is live in tests at once but fails `@gaas/ui`'s typecheck until a root `pnpm dev:prepare` regenerates the `.nuxt` types. Pin the registration in `test/module/imports.test.ts`: an unregistered name in a template renders empty rather than failing.
- **`@gaas/ui` reaches a server util only through `src/runtime/types/nuxt-galaxy.ts`**, the entry `module.ts` re-exports. Export it there with a comment saying why it is public. The `dist` stub that `dev:prepare` builds lists the module's value exports when it is built, so run a root `pnpm dev:prepare` before `@gaas/ui` can import the new one.
- **The fixture app** `test/fixtures/basic` is the Nuxt environment of every test under `vitest.config.ts`, so a change to its config reaches all of them. A module test loads it through `test/module/loadFixture.ts`, which applies the module's options and installs the modules and layers a test adds after this one, as an app's own list would.
- **The database tests** connect to `GALAXY_DRIZZLE_DATABASE_URL`, or to local Supabase on port 54322, and skip when nothing answers, as in CI. They need GaaS's own Supabase (`pnpm supabase:start`): "relation galaxy_rbac… does not exist" or "schema galaxy does not exist" means another project's Supabase holds the port (`docker ps`). `GALAXY_DRIZZLE_DATABASE_URL='postgresql://postgres:postgres@127.0.0.1:1/postgres' pnpm test` skips them as CI does.
- **Four database tests also need Supabase keys.** `test/server/db/syncOutputDataset.test.ts` (#263) runs the output sync through a real service-role client. `test/server/db/deleteAnalysis.test.ts` (#265) removes an analysis's files, and `test/server/db/storageInsertPolicy.test.ts` (#269) uploads files, through a real signed-in user's session, so those two need the publishable key too. `test/server/db/storagePairing.test.ts` (#351) probes the stack's storage pairing. When Postgres answers but a key is missing — `SERVICE_KEY_CHAIN` and `PUBLISHABLE_KEY_CHAIN` in `test/server/db/supabaseClients.ts` name the variables; the package's gitignored `.env` holds both — they fail rather than skip, so a green run always ran them. Copy a colleague checkout's `packages/nuxt-galaxy/.env` into a fresh worktree or set a variable (`pnpm supabase:status` prints the local key's name); the closed-port URL above skips it too.
- **The server run's `globalSetup` fails the run once on a stack whose storage-api cannot work with its database volume (#351).** `test/server/globalSetup.ts` runs before any test file: with no database, a volume without the storage guard, no service key, or a Storage-API failure that is neither the guard's rejection of a removal nor the migrated schema's rejection of an upload, it says nothing and the tests fail or skip with their own signal; on the broken pairing — the guard refusing the removal, or, once the volume has moved past object versioning, the schema refusing the upload — it names it and the refresh, which the get-started guide's Supabase setup page documents. `test/server/db/storagePairing.ts` holds the probe and the explanation. The `globalSetup` entry in `vitest.config.server.ts` that runs it is pinned by `test/server/globalSetupConfig.test.ts` (R14 of !336's fourth review), so a config edit cannot silently switch the check off.
- **Server tests run in the shell's time zone.** The `threads` pool fixes the zone before any test runs, so `process.env.TZ` in a test and Vitest's `test.env` change nothing. CI runs in UTC; reproduce it with `TZ=UTC pnpm test:server`, and check a time-zone change with `TZ=Europe/Paris`.
- **The playground's tests** load the tracked `playground/.env.test`, whose Supabase URL is on `.invalid`, so a request a test fails to fake fails rather than reaching a local Supabase. They replace the client with `mockNuxtImport('useSupabaseClient', …)` and answer the app's own endpoints with `registerEndpoint`, which matches a path literally. The Colada cache outlives a mount, so a file that reads queries empties it before each test.

## Results views

The results-view convention lives here, not in `@gaas/ui`, so an app's views outlive a swap of the UI layer (ADR 0003's 2026-10-19 amendment, #168).

- `src/results-views/` runs at build time: `setupResultsViews` scans every layer's `app/workflows/` and writes the registry to `#build/nuxt-galaxy/results-views.mjs`, with its types beside it. In development it rescans when a `workflows/` entry is added or removed.
- `matchResultsView` and `useResultsView` are auto-imported. `ResultsViewProps` is in `runtime/types/nuxt-galaxy.ts`, which the `#nuxt-galaxy` alias points at. A view imports it through the alias: Vue resolves a `defineProps` type only through an import, and the alias is an absolute path, so it resolves even where the app cannot resolve `nuxt-galaxy` by name.
- `@gaas/ui` keeps the page that hosts a view, the generic results view and `resultsViewReading`.

## The playground is the second UI

`playground/` is the second UI that ADR 0009 uses to prove the line between this module and `@gaas/ui` holds. It is plain HTML on this module alone: no Tailwind, no Nuxt UI, and its pages import only `nuxt-galaxy`, Vue and Nuxt. Logic a page needs that lives in `@gaas/ui` moves to this module in a ticket of its own, landed first.

A `no-restricted-imports` rule in the root `eslint.config.mjs` refuses `@gaas/ui`, `@nuxt/ui` and `#layers/**` under `playground/`, static imports only. Review catches what it cannot see: a dynamic `import()`, a relative path into `packages/ui`, and a layer or module named in `playground/nuxt.config.ts`.

The playground names its sign-in routes, `/login` and `/confirm`, because this module sets none. No page is served at `/confirm`: a password sign-in never comes back through it.

`/start` starts an analysis (#165). It validates through `startAnalysisSchema`, refuses through `startAnalysisRefused` and starts through `useStartAnalysis`. `start` applies neither the schema nor the gate itself, so a page that skips them sends what they would refuse. It sends the parameters saved in the revision its version pins, as the reader edited them (#167).

What a parameter's widget decides, as against how it looks, is in `runtime/app/utils/parameterRules.ts` (#166), shared by both UIs: a repeat's instances by position, a group's bag, a conditional's saved case, a select's options and saved labels, how a boolean reads and is written, what a number out of its range is told, and which parameters get a widget (those the saved bag holds, by name). The map from a parameter type to its widget stays in each UI: here it is `playground/components/ParameterWidget.vue`, one plain widget per type `@gaas/ui`'s start form renders. An analysis cannot add or remove a repeat's instances, and a conditional's test parameter is shown and never written (#94).

Where the two UIs differ, on purpose:

- `ParameterWidget.vue` shows `undefined` as it shows `null`; a text widget shows no text for a non-string; a multiple select reads a saved string as a list of one.
- A number is written as the string typed, as Galaxy's own form sends it; `@gaas/ui` writes a number. An emptied box is sent as `''`, which Galaxy refuses for a number not declared optional (chosen on !193); `@gaas/ui`'s integer widget leaves the parameter out (#187).
- A repeat is headed by its title, or by its name when the tool gave none. Galaxy's form shows the title alone, so an untitled repeat reads "1: null" there at 26.1.

## Keep the Life of an analysis page true

Whoever changes the order of the steps that start an analysis (`api/db/analyses.post.ts`), the status one of them is refused with (its `statuses` map, the 401 and the 500/503 fallback in `utils/httpError.ts`, the body's 400 in `utils/analysisBody.ts`), what a failure takes back out (`addHistoryEffect` and `discardPreparedHistoryEffect` in `utils/grizzle/histories.ts`), what triggers a sync (the `galaxy:sync-analyses` schedule in `src/module.ts`, `api/db/analyses/[id]/sync.post.ts`, the Galaxy events wake-up in `plugins/galaxyEvents.server.ts` and `utils/galaxyEvents.ts`), the order of a sync's steps or which outputs it copies (`utils/grizzle/sync/analysis.ts`), which jobs it fetches (`utils/grizzle/sync/job.ts`), the lock's lifetime (`syncLockTtlSeconds` in `src/module.ts`) or which analyses the schedule takes up (`tasks/galaxy/sync-analyses.ts`) updates the Life of an analysis page: `docs/content/2.concepts/2.life-of-an-analysis.md`, its chart's steps and arrows, `docs/app/utils/lifeOfAnAnalysisChart.ts`, the component that draws them, `docs/app/components/content/LifeOfAnAnalysisChart.vue`, and what each of the chart's nodes says when clicked, `docs/app/utils/lifeOfAnAnalysisExplanations.ts`.

`docs/test/lifeOfAnAnalysis.test.ts` checks the chart and the page against these files on five points only: the order of the start endpoint's steps, the status each refusal answers with (from the `statuses` map and the 401), the order of a sync's steps, its loop over the invocation's steps, and that the analysis is marked synced after the history row (#262). It finds each step by a call it names in its `SERVER_STEPS` and `SYNC_STEPS` tables, so a renamed call fails it, and the table changes with the call. It also fails when this section stops naming the files it reads and the docs files above. Nothing checks the rest of this section's list, or the page's prose.
