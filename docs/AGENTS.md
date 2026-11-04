# @gaas/docs

The documentation site: Docus over Nuxt Content. Docus supplies the pages, layouts, navigation, search and OG images, so the site itself is `content/` plus a few files under `app/`.

## What the site serves

- Only `content/` (the pages) and `public/` (their images and other static files, served from `/`) are published. The rest of `docs/` (`adr/`, `agents/`, `design/`, `LOGGING-SPEC.md`) is repository documentation and never reaches the site, so a page links an ADR on the GitHub mirror (`https://github.com/rplanel/GaaS/blob/main/docs/adr/…`), as the existing pages do.
- A component a page's MDC renders goes in `app/components/content/`, where MDC finds it (`LifeOfAnAnalysisChart.vue`, the Life of an analysis chart). Pages, layouts and site-wide components come from Docus; adding one here overrides Docus's.

## Checking a change

The root guide names the checks. Reading their results:

- Docus writes a route as a flat `.output/public/<route>.html`, not `<route>/index.html`.
- `generate` fails with "Exiting due to prerender errors" when any route answers an error (`failOnError` in `nuxt.config.ts`). Without it, a run that answered 500 everywhere exited 0.
- A run that answers 500 on every route has most likely picked up h3 2.x. `nuxt-og-image`, which Docus pulls in, imports `h3` without declaring it, so it gets whichever h3 the workspace root hoists, and an install over a reused `node_modules` can hoist 2.x. Declaring h3 in this package does not help (#81). Remove every `node_modules` and run `pnpm install --frozen-lockfile` before believing such a result.
- `pnpm --filter @gaas/docs typecheck` is in no gate. It can fail inside Docus's own files under `node_modules`: on 2026-11-04 one worktree reported `app.vue` and `pages/[[lang]]/[...slug].vue` while a fresh copy of the same commit reported nothing. An error in a Docus file is not yours; one in `app/` or `content/` is.
