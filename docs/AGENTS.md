# @gaas/docs

The documentation site: Docus over Nuxt Content. Docus supplies the pages, layouts, navigation, search and OG images, so the site itself is `content/` plus a few files under `app/`.

## What the site serves

- Only `content/` is published. The rest of `docs/` (`adr/`, `agents/`, `design/`, `LOGGING-SPEC.md`) is repository documentation and never reaches the site, so a page links an ADR on the GitHub mirror (`https://github.com/rplanel/GaaS/blob/main/docs/adr/…`), as the existing pages do.
- A component a page's MDC renders goes in `app/components/content/`, where MDC finds it (`LifeOfAnAnalysisChart.vue`, the Life of an analysis chart). Pages, layouts and site-wide components come from Docus; adding one here overrides Docus's.

## Checking a change

Merge request CI never builds this site. Run `pnpm --filter @gaas/docs lint` and `pnpm --filter @gaas/docs generate`.

- `generate` exits 0 even when it prerenders nothing, so read its `Prerendered N routes` line. Docus writes a route as a flat `.output/public/<route>.html`, not `<route>/index.html`.
- A run that prerenders nothing and answers 500 on every route has most likely picked up h3 2.x. `nuxt-og-image`, which Docus pulls in, imports `h3` without declaring it, so it gets whichever h3 the workspace root hoists, and an install over a reused `node_modules` can hoist 2.x. Declaring h3 in this package does not help (#81). Remove every `node_modules` and run `pnpm install --frozen-lockfile` before believing such a result.
- `pnpm --filter @gaas/docs typecheck` fails on two Docus files under `node_modules` (`app.vue` and `pages/[[lang]]/[...slug].vue`) whatever the content, which is why no gate runs it. Treat an error anywhere else as yours.
