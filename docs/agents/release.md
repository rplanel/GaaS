# Releasing the npm packages

`blendtype`, `nuxt-galaxy` and `@gaas/ui` are released together, at one version, from a clean `main`. gaas-cli is released separately, from a `gaas-cli-v*` tag (see `packages/gaas-cli/AGENTS.md`).

GaaS is in beta: release with `pnpm release:beta` unless the maintainer asks for a stable release.

## What a release does

`pnpm release` and `pnpm release:beta` run, in order:

1. `release:check`: the CI gates (build, dev:prepare, lint, typecheck, test, docs:generate), which include the root `scripts/` tests.
2. `commit-and-tag-version` (configured in `.versionrc.json`): bumps the files `.versionrc.json` lists under `bumpFiles` (the root, the three packages and `codemeta.json`; a new package is bumped only once it is listed there), writes `CHANGELOG.md` from the Conventional Commits since the last tag, commits `chore(release): X` and tags `vX`. The bump comes from the commits; below 1.0 a breaking change is a minor bump. `release:beta` always bumps at patch level: 0.0.4-beta.3 → 0.0.4-beta.4, 0.0.4 → 0.0.5-beta.0.
3. `release:push`: pushes `main` and the release tag alone, atomically, to GitLab, then to the GitHub mirror only if GitLab accepted.
4. `release:await`: watches the mirror's publish run for that version, and fails if it fails.

Nothing is published from your machine (ADR 0006). The tag starts the mirror's `publish` workflow (`.github/workflows/publish.yml`), which publishes the three packages to npm through trusted publishing (no token, no passkey): a `vX.Y.Z-beta.N` tag under the `beta` dist-tag, a `vX.Y.Z` tag under `latest`. The release scripts under `scripts/release/` are plain Node and need Node 22.18 or later, which strips their types.

To preview, run `pnpm release:dry-run` or `pnpm release:beta:dry-run`. They write nothing.

## Before you start

- Check with `ps` that no other session is building or running gates in the checkout: one build per checkout (see `AGENTS.md`).
- Unstage everything. The release commit sweeps the whole index, not just the files it bumped. Untracked and unstaged files stay out.

## Pitfalls

- **Use the `:dry-run` scripts, never `pnpm release --dry-run`.** pnpm hands extra arguments to the last command of the chain only, so that bumps, tags and pushes for real.
- **Push a release tag only through `pnpm release:push`.** `git push all` pushes to GitHub first, so if GitLab then refused, the mirror would already have published a release GitLab never received. `--follow-tags` is not atomic (a refused `main` still lands the tag) and pushes every missing tag; GitHub starts no run for more than three tags at once, and an older `v` tag would start a publish run of its own.
- **When a step fails after the bump, re-run only that step.** `pnpm release` again would bump again.
  - A push failed: `pnpm release:push`.
  - The watch failed or timed out: `pnpm release:await`.
  - The publish run failed: re-run it on GitHub. It publishes only the packages the registry says are not out yet. Wait a few minutes first: that answer lags behind an upload, and npm refuses a package that is already out.
- **The mirror's publish run tests the release logic before it installs anything.** A `scripts/release/*.test.mts` imports only `node:` modules and sibling scripts. A test that imports a dependency passes in `release:check` and fails the publish run with "Cannot find module", after the tag is already pushed. To prove a test is dependency-free, copy `scripts/release`, `package.json` and the JSON files they read into an empty directory and run `node --test` there.
- **npm's metadata cache lags** by minutes after a publish, so `npm view` can answer "not published" for a version that is out. Check with a cache-busted request, as `scripts/release/confirm-published.mts` does.

## Manual fallback, when the mirror cannot publish

Run each package's `release:publish` or `release:publish:beta` from its directory, one package at a time, in a terminal: blendtype, nuxt-galaxy, then ui. npm then waits for the passkey. A recursive `pnpm --filter … run` pipes npm's output, so npm cannot ask for the passkey and fails with EOTP.
