# @gaas/docs

The documentation site: Docus over Nuxt Content. Docus supplies the pages, layouts, navigation, search and OG images, so the site itself is `content/` plus a few files under `app/`.

## What the site serves

- Only `content/` (the pages) and `public/` (their images and other static files, served from `/`) are published. The rest of `docs/` (`adr/`, `agents/`, `design/`, `LOGGING-SPEC.md`) is repository documentation and never reaches the site, so a page links an ADR on the GitHub mirror (`https://github.com/rplanel/GaaS/blob/main/docs/adr/…`), as the existing pages do.
- A component a page's MDC renders goes in `app/components/content/`, where MDC finds it (`LifeOfAnAnalysisChart.vue`, the Life of an analysis chart). Pages, layouts and site-wide components come from Docus; adding one here overrides Docus's.

## Checking a change

The root guide names the checks. Reading their results:

- `pnpm --filter @gaas/docs test` runs vitest on `test/`. `lifeOfAnAnalysis.test.ts` checks the Life of an analysis chart and page against each other and against the code they describe (`packages/nuxt-galaxy/AGENTS.md` says which code). `LifeOfAnAnalysisChart.test.ts` mounts the chart in the Nuxt environment, which boots Docus and takes about 30 s. The chart's nodes and edges are in `app/utils/lifeOfAnAnalysisChart.ts` so that tests can read them.
- A component test that mounts in `beforeEach` must, after each unmount, wait one `setTimeout` and then force a full GC, as `test/LifeOfAnAnalysisChart.test.ts` does. Otherwise @nuxt/test-utils's wrapper list and happy-dom's query caches keep every unmounted component alive through WeakRefs. The chart test grew by 28 MB a test, and CI's worker died with "Worker exited unexpectedly" while every test was passing. Either step alone is not enough. Check a fix under `NODE_OPTIONS=--max-old-space-size=256`: this machine has the memory to hide the leak.
- `pnpm docs:check` runs `scripts/generated.test.mts` on `.output/public`, so it needs a `generate` first, and fails without one. It checks the prerendered Life of an analysis page and every link in the chart's explanations, which render only in the browser, where `generate`'s crawler never sees them.
- The component test stubs `matches(':focus-visible')` to tell a keyboard focus from a click, since happy-dom matches it for neither. Its zero layout puts every node out of view, so one case is left to review: a focused node already in view does not pan.
- `generate` writes a route as `.output/public/<route>/index.html`. Docus defaults to a flat `<route>.html`, which GitLab Pages never serves beside the `<route>/` folder holding its `_payload.json`: `/a/b` redirected to `/a/b/` and answered 404. `nuxt.config.ts` sets `autoSubfolderIndex` back to true, and `docs:check` fails on any flat page left beside a folder.
- `generate` fails with "Exiting due to prerender errors" when any route answers an error (`failOnError` in `nuxt.config.ts`). Without it, a run that answered 500 everywhere exited 0.
- A run that answers 500 on every route has most likely picked up h3 2.x. `nuxt-og-image`, which Docus pulls in, imports `h3` without declaring it, so it gets whichever h3 the workspace root hoists, and an install over a reused `node_modules` can hoist 2.x. Declaring h3 in this package does not help (#81). Remove every `node_modules` and run `pnpm install --frozen-lockfile` before believing such a result.
- `pnpm --filter @gaas/docs typecheck` is in no gate. It can fail inside Docus's own files under `node_modules`: on 2026-11-04 one worktree reported `app.vue` and `pages/[[lang]]/[...slug].vue` while a fresh copy of the same commit reported nothing. An error in a Docus file is not yours; one in `app/` or `content/` is.
