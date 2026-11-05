# @gaas/docs

The documentation site: Docus over Nuxt Content. Docus supplies the pages, layouts, navigation, search and OG images, so the site itself is `content/` plus a few files under `app/`.

## What the site serves

- Only `content/` (the pages) and `public/` (their images and other static files, served from `/`) are published. The rest of `docs/` (`adr/`, `agents/`, `design/`, `LOGGING-SPEC.md`) is repository documentation and never reaches the site, so a page links an ADR on the GitHub mirror (`https://github.com/rplanel/GaaS/blob/main/docs/adr/…`), as the existing pages do.
- A component a page's MDC renders goes in `app/components/content/`, where MDC finds it (`LifeOfAnAnalysisChart.vue`, the Life of an analysis chart). Pages, layouts and site-wide components come from Docus; adding one here overrides Docus's.

## Checking a change

The root guide names the checks. Reading their results:

- `pnpm --filter @gaas/docs test` runs vitest on `test/`. `lifeOfAnAnalysis.test.ts` checks the Life of an analysis chart and page against each other and against the code they describe (`packages/nuxt-galaxy/AGENTS.md` says which code). `LifeOfAnAnalysisChart.test.ts` mounts the chart in the Nuxt environment, which boots Docus and takes about 30 s. The chart's nodes and edges are in `app/utils/lifeOfAnAnalysisChart.ts` so that tests can read them.
- A component test that mounts in `beforeEach` and unmounts in `afterEach` must let one turn of the event loop pass after the unmount (`await new Promise(resolve => setTimeout(resolve))`). Without it, every unmounted chart stays in memory: the chart test grew to 2.4 GB over its 127 tests, and CI's worker died with "Worker exited unexpectedly" while every test was passing.
- `pnpm docs:check` runs `scripts/generated.test.mts` on `.output/public`, so it needs a `generate` first, and fails without one. It checks the prerendered Life of an analysis page and every link in the chart's explanations, which render only in the browser, where `generate`'s crawler never sees them.
- The component test stubs `matches(':focus-visible')` to tell a keyboard focus from a click, since happy-dom matches it for neither. Its zero layout puts every node out of view, so one case is left to review: a focused node already in view does not pan.
- Docus writes a route as a flat `.output/public/<route>.html`, not `<route>/index.html`.
- `generate` fails with "Exiting due to prerender errors" when any route answers an error (`failOnError` in `nuxt.config.ts`). Without it, a run that answered 500 everywhere exited 0.
- A run that answers 500 on every route has most likely picked up h3 2.x. `nuxt-og-image`, which Docus pulls in, imports `h3` without declaring it, so it gets whichever h3 the workspace root hoists, and an install over a reused `node_modules` can hoist 2.x. Declaring h3 in this package does not help (#81). Remove every `node_modules` and run `pnpm install --frozen-lockfile` before believing such a result.
- `pnpm --filter @gaas/docs typecheck` is in no gate. It can fail inside Docus's own files under `node_modules`: on 2026-11-04 one worktree reported `app.vue` and `pages/[[lang]]/[...slug].vue` while a fresh copy of the same commit reported nothing. An error in a Docus file is not yours; one in `app/` or `content/` is.
