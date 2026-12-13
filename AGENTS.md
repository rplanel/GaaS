# GaaS

GaaS (Galaxy as a Service) lets users run Galaxy workflows through a web application. This file holds what the repository cannot show you; for anything else, look.

## Orientation

- **Packages, and the direction they depend in:** `@gaas/ui` (`packages/ui`, a Nuxt layer) → `nuxt-galaxy` (`packages/nuxt-galaxy`, a Nuxt module) → `blendtype` (`packages/blendtype`, the Galaxy API client). An import goes rightward only. `blendtype` is published on its own and imports no Nuxt.
- **Also in the workspace:** `docs/` (the documentation site, `@gaas/docs`) and `playground/` (a test app, `gaas-playground`).
- **gaas-cli** (`packages/gaas-cli`) is a Python project managed with uv. It sits outside the pnpm workspace, and no `pnpm` command reaches it.
- **Each package has its own `AGENTS.md`.** Read it before working in that package.
- **Scripts and dependency catalogs** live in `package.json` and `pnpm-workspace.yaml`. Read them there. Keep one package's behaviour in that package's scripts, reached from the root with a filter. Change the root `release*` scripts only with a ticket or an ADR (ADR 0006).
- **There is no production deployment**, only throwaway development environments. A schema change is a drop-and-republish, with no data to backfill or seed.

## CodeGraph

The `.codegraph/` index covers the main checkout only; a linked worktree holds just the tracked `.gitignore` skeleton. The codegraph MCP servers in `opencode.jsonc` and `.mcp.json` are pinned to the main checkout (`scripts/codegraph-mcp.sh`), so their tools answer from any worktree — but the index describes whatever the main checkout has checked out (usually `main`, as of its last sync), never your branch: use it for structure and call paths, and when it disagrees with a file you can read, read the file. Where a checkout's tools report "not indexed", point `projectPath` at the main checkout; `codegraph init` is the user's call.

## Dependencies

- Declare a dependency with `catalog:` (or a named catalog such as `catalog:nuxt`) and a workspace package with `workspace:*`.
- Install with `pnpm install --frozen-lockfile`. Never let the lockfile re-resolve: a plain `pnpm install` or `--lockfile-only` re-resolves far beyond the package you touched, and the workspace's `trustPolicy: no-downgrade` can refuse an unrelated package on the way. To add or bump a dependency, edit `pnpm-lock.yaml` by hand: copy the importer entry from an importer that already locks that version, or, for a version nothing locks yet, edit the catalog entry, the importers' `version:` lines, the `packages:` entry (integrity from `npm view <pkg>@<version> dist.integrity`) and its `snapshots:` entry. Then confirm with `pnpm install --frozen-lockfile` in a tree whose `node_modules` you removed first.
- Change `pnpm-workspace.yaml` only when a ticket asks for it.

## Before you call work done

CI is GitLab (`.gitlab-ci.yml`); `.github/workflows/` holds only the mirror's publish workflow. Three jobs gate a merge request:

- **`test:packages`**: `pnpm install --frozen-lockfile`, then `pnpm build`, `pnpm dev:prepare`, `pnpm lint`, `pnpm typecheck`, `pnpm test`, `pnpm docs:generate` and `pnpm docs:check`. Run the same sequence before you hand work over; `pnpm release:check` runs it after the install. `pnpm build` comes first because the `nuxt-galaxy` and `ui` tests load their dependencies' built `dist`, so a stale build makes a test fail, or pass, against old code.
- **`test:gaas-cli`**: gaas-cli's pytest suite; its commands are in `packages/gaas-cli/AGENTS.md`.
- **`reuse:lint`**: `reuse lint` in the `fsfe/reuse:6` image; fails on a file with no licence label (`## Licence labels` below, ADR 0007).

Despite its name, `test:packages` checks the whole workspace: the root scripts reach `packages/`, `docs/` (lint, its tests, `generate`, which fails on any route that answers an error, and `docs:check`, which reads what `generate` wrote) and `playground/` (lint, `dev:prepare` and typecheck), and `pnpm lint:root` and `pnpm test:scripts` cover the root `scripts/` and config files. Unchecked: the `docs/` typecheck (`docs/AGENTS.md` says why), any typecheck of the root `scripts/` and config files, which have no tsconfig, and `scripts/check_package_exists.py`, which ESLint does not read and nothing runs. `scripts/gates/gates.test.mts` fails when a root script stops reaching a workspace project, when `test:packages` stops running a step of `release:check`, when the `reuse:lint` job drops out of CI or drifts from the rules `test:packages` runs on, when a client's codegraph server stops starting through `scripts/codegraph-mcp.sh` or `opencode.jsonc` and `.mcp.json` disagree on its command, or when a skill directory under an `.agents/skills/` folder has files no override annotation in `REUSE.toml` matches, so `reuse:lint` would pass them labelled only by the catch-all. `scripts/gates/appOptions.test.mts` fails when the root app stops setting Pinia Colada's `ssrCatchError`, which renders a page whose query failed on the server rather than answering it with a 500 (#302).

To run one package's script, filter by package name: `pnpm --filter nuxt-galaxy lint`. A `--filter ./path` resolves against the current directory, and a filter that matches nothing prints "No projects matched the filters" and exits 0, so check the output for the `> <package> <script>` line.

Run one build or gate run per checkout at a time. Two builds race on `packages/blendtype/dist`, and the loser's tests fail with `Failed to resolve entry for package "blendtype"`. Give parallel work its own git worktree.

## Commits

- Write Conventional Commits (`fix(ui): …`, `feat(nuxt-galaxy): …`, scoped by package). They feed `CHANGELOG.md` at release.
- No `Co-Authored-By` trailers and no "Generated with…" footers in commits, following the `pr-writing` skill: who did what is said in the merge request description's first line instead.
- GitLab closes an issue when a closing word (`close`, `fix`, `resolve`, `implement`, in any form) comes just before its `#N` in any commit of a merge request. Name an issue a commit does not close with "see #N" or "part of #N".
- In a breaking commit, put the issue reference line (`Part of #N`, or `Closes #N` when the commit closes it) between the `BREAKING CHANGE:` paragraph and any trailer. Any `#N` line ends the note; without one the changelog prints the trailer as part of the breaking note.
- The pre-commit hook (simple-git-hooks, then lint-staged, which runs `eslint --fix` on staged files per package) stays on. A path marked with `git add -N` makes it fail with `git apply --index null`; `git reset` those paths before you commit.

<!-- evlog:start -->
## Logging

This project uses [evlog](https://evlog.dev) for structured, request-scoped logging. The authoritative conventions — which surface uses which logger, what context to attach, and how to handle errors — live in [`docs/LOGGING-SPEC.md`](docs/LOGGING-SPEC.md). Read that document before adding or changing logging.

Quick orientation:
- **Server API routes** use `const log = useLogger(event)` (auto-imported from `evlog`).
- **Client composables and components** use the `log` symbol from `evlog/client` (auto-imported in Nuxt layers; otherwise `import { log } from 'evlog/client'`).
- **Nuxt module lifecycle and build-time diagnostics** use `@nuxt/kit`'s `logger.withTag(...)`.
- **Standalone scripts and scheduled tasks** with no HTTP event use `initLogger` or `createRequestLogger` from `evlog`.
- **Effect programs** use `Effect.log*` / `Effect.logInfo` / `Effect.logError`; these are routed to evlog by the `runGalaxyEffect` / `runTaskEffect` helpers.
- **Queries that fail during server rendering** need nothing from an app: `nuxt-galaxy` writes each onto the page request's wide event as `ssrQueryErrors`.

**Never log secrets** — passwords, tokens, API keys such as `GALAXY_API_KEY` and Supabase service keys, full card numbers, session JWTs, or user tokens. Redaction is enabled in production, but choosing safe fields is the first line of defense.
<!-- evlog:end -->

`blendtype` writes its own Galaxy-call counters and TUS-upload fields onto the
wide event from the inside: it depends on evlog (ADR 0010) for
`evlog/effect`'s `set()` and `EvlogLogger`, so the fields land once, on the
same request or task event as everyone else's. Its lines still go through
`Effect.log*` with `Effect.annotateLogs`, which `runGalaxyEffect` /
`runTaskEffect` route to evlog like any Effect program. With no
`EvlogLogger` in context — standalone blendtype — nothing is written.

## Other projects' source

`repos/` holds, for reading, the source of projects GaaS builds on (effect, drizzle-orm, zod, @nuxt/ui and others; the list is `PROJECTS` in `scripts/repos/repos.mts`), each at the version `pnpm-lock.yaml` names. It is not in git. Run `pnpm repos` if a project you need is missing.

- Read it for idiomatic usage before guessing or searching the web. For Effect code, `repos/effect/` is the reference.
- Import from the installed packages, never from `repos/`.
- Leave its files as they are: every checkout on the machine shares them.

## Licence labels

Every file's copyright holder and licence is declared once, in the root `REUSE.toml` (ADR 0007), and CI's `reuse:lint` job fails a merge request that leaves a file without a label. GaaS's own files need nothing: the first entry covers them. A skill GaaS writes itself, under an `.agents/skills/` folder, is the one exception: it is declared in the gates test's `GAAS_OWN` list (`scripts/gates/gates.test.mts`), or `pnpm test:scripts` fails until it is. The same catch-all also labels a file no entry names, so a third-party file whose entry an author forgets passes the job wrongly labelled as GaaS's work: the job cannot catch that — for a skill under an `.agents/skills/` folder the gates test does (#236), for any other file only an entry review can (#235). A file that is another project's work — a copied component, a vendored skill, a recorded Galaxy payload that is its author's — needs its own entry in `REUSE.toml`, naming its real authors and licence, even where its upstream says otherwise: the `vue` skill is CC-BY-4.0 though antfu/skills calls it MIT. A file that cannot be labelled is neither committed nor parked: GaaS does not redistribute work it holds no licence to (ADR 0007). Parking — an entry that names a file but carries no `SPDX-` fields, last in `REUSE.toml` — is a stopgap for a file already in git history, which the job then fails rather than passing as GaaS's.

## Domain

`CONTEXT.md` is the glossary and `docs/adr/` holds the decisions; `docs/agents/domain.md` says how to use them. Name every user-visible concept with a glossary term. Where the glossary has no word, ask whether to add one to `CONTEXT.md`: review sends back a coined word.

## Tracker and merge requests

- Issues and merge requests live on GitLab (`gaas/GaaS` on gitlab.pasteur.fr, the `origin` remote); use `glab`. Commands are in `docs/agents/issue-tracker.md`.
- Triage uses five labels: `needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix` (`docs/agents/triage-labels.md`).
- Before you open a merge request or write its description, load the `pr-writing` skill and follow it. It ships with the repo (`.agents/skills/`, pinned in `skills-lock.json`); update it with `pnpm dlx skills update -p pr-writing`.
- GitHub (`rplanel/GaaS`) is a mirror that moves only at release. Leave Renovate's pull requests there unmerged: take a wanted update as a GitLab merge request.

## Release

To release the npm packages, follow `docs/agents/release.md`.
