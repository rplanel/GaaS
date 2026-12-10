# blendtype

The Galaxy API client, on Effect. It is published to npm on its own, so it has to run in any JavaScript runtime, in a host that may be neither Nuxt nor GaaS.

## An operation's shape

Each Galaxy call comes as a pair, as in `src/workflows.ts`:

- `<name>Effect(…)` yields `GalaxyFetch`, fails with the domain's tagged error from `src/errors.ts` (its message from `formatErrorMessage`, its status from `extractStatusCode`, the caught error as `cause`). Two exceptions keep a credential out of the error. An operation handed a URL that carries a credential, such as `uploadFileToHistoryFromUrlEffect`'s signed `srcUrl`: its message goes through `redactUrl`, and its `cause` is the caught error through `withoutUrl` (`src/redact.ts`, #255), since a fetch error keeps the request that sent the URL. Galaxy's event stream passes its `cause` through `withoutRequest` instead, since a fetch error keeps the request's headers too, and with them the `x-api-key`. A read retries each Galaxy request it sends with one `withRetry`, and never two: an effect that calls another read inherits its retries, and a second `withRetry` around it multiplies them, so a read that sends its own request wraps that request, not the whole effect. A write (a POST or DELETE) runs once, because a retried write can land twice in Galaxy. Galaxy's event stream (`src/events.ts`) is neither: it opens through `galaxyOpenStream`, with no retry, no `callTimeoutMs` and no reconnect, since a gap in it is for its caller to handle (ADR 0012). `test/retries.test.ts` holds every operation to this; add a new one to its lists.
- `<name>(…, layer)` is the Promise wrapper for callers outside Effect: it takes a `Layer<GalaxyFetch>` (a host builds one with `makeGalaxyLayer`), applies `toGalaxyServiceUnavailable`, provides the layer and runs the effect. The event stream's twin is an async iterable rather than a Promise, so it maps a 503 with `serviceUnavailableOr`, the function `toGalaxyServiceUnavailable` applies, on the stream itself.

Export a new module from `src/index.ts`, which is the package's whole public surface. A module a caller never names stays out of `index.ts` instead: `src/galaxyCall.ts`, the one wrapper every Galaxy call goes through (#246), is not exported from the package.

## Writing Effect code

blendtype is on Effect 4, a peer dependency the host installs. Before writing Effect code, read `node_modules/effect/AGENTS.md` completely: it is the version's own guide, and v4 renamed or removed much of what v3 code and older examples show. Keep `Data.TaggedError` for an error class; `Schema.TaggedError` is for an error that crosses a wire as data, and none here does (#249).

## Runtime and logging

- Import a Node built-in for its types only (`import type { Buffer } from 'node:buffer'` in `histories.ts`), since the import is then erased. Lint refuses a value import of a `node:` module under `src/`.
- Log through `Effect.log*`, the variant naming the level, with identifiers in `Effect.annotateLogs` rather than in the message, and a failure as its message in an `error` annotation, never as its `Cause`: blendtype runs on nuxt-galaxy's sync path, which may not log the stack trace a `Cause` carries (`docs/LOGGING-SPEC.md`, "Sync trace field allowlist"). A host routes the lines by replacing Effect's default logger; nuxt-galaxy's `runGalaxyEffect` / `runTaskEffect` do. `Console` writes to stdout around any host's logger, so none is left under `src/`. Assert on a line with `createLogEntryCaptureLayer` (`test/fixtures.ts`).
- The wide event's Galaxy fields are written here, not by the host (ADR 0010): the call wrapper (`src/galaxyCall.ts`) keeps `galaxy.calls`, and the TUS upload keeps `galaxy.upload`, through `evlog/effect`'s `set()` and `EvlogLogger`, declared as a dependency from the catalog. A total is read back through the logger's `getContext()` and written whole in one synchronous step — `set()` alone replaces a number, so a write that only added would keep the totals at their first value. With no `EvlogLogger` in context nothing is written, so standalone blendtype behaves as before. `docs/LOGGING-SPEC.md` defines the fields.

`README.md`'s `<!-- automd -->` blocks are generated: `pnpm lint:fix` rewrites them.

## Tests

Build a test's `GalaxyFetch` from the mock data and layers in `test/fixtures.ts`. One file, from this directory: `pnpm vitest run test/tools.test.ts`. `pnpm test` here also runs lint and typecheck before the suite, with coverage.
