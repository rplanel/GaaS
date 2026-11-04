# blendtype

The Galaxy API client, on Effect. It is published to npm on its own, so it has to run in any JavaScript runtime, in a host that may be neither Nuxt nor GaaS.

## An operation's shape

Each Galaxy call comes as a pair, as in `src/workflows.ts`:

- `<name>Effect(…)` yields `GalaxyFetch`, fails with the domain's tagged error from `src/errors.ts` (its message from `formatErrorMessage`, its status from `extractStatusCode`, the caught error as `cause`). A read ends in `withRetry`. A write (a POST or DELETE) runs once, because a retried write can land twice in Galaxy.
- `<name>(…, layer)` is the Promise wrapper for callers outside Effect: it takes a `Layer<GalaxyFetch>` (a host builds one with `makeGalaxyLayer`), applies `toGalaxyServiceUnavailable`, provides the layer and runs the effect.

Export a new module from `src/index.ts`, which is the package's whole public surface.

## Runtime and logging

- No runtime import of a Node built-in. A type-only import, such as `import type { Buffer } from 'node:buffer'` in `histories.ts`, is erased and fine.
- Log through `blendTypeLog` (`src/logger.ts`), which reaches the host's `BlendTypeLogger`. `Effect.log*` and `Console` go around the host's logger. Five `Console.log` calls in `histories.ts` predate the tag and have not been migrated.

## Tests

Tests provide a mock `GalaxyFetch` layer and never reach a real Galaxy. `test/fixtures.ts` holds the mock data and layers to reuse. One file, from this directory: `pnpm vitest run test/tools.test.ts`. `pnpm test` here also runs lint and typecheck before the suite, with coverage.

`README.md`'s `<!-- automd -->` blocks are generated: `pnpm lint:fix` rewrites them.
