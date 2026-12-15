# @gaas/docs

The GaaS documentation site, built with [Docus](https://docus.dev) on Nuxt Content. It is published at <https://gaas-27bbb8.pages.pasteur.fr>.

The pages are the Markdown files under `content/`, and their images and other static files are in `public/`. `app/` holds the site's own code over Docus: the components that pages render (the Life of an analysis chart), the app config that sets the header and logo, and the error page. `scripts/` and `test/` check the site.

`adr/`, `agents/`, `design/`, `research/`, `superpowers/`, `LOGGING-SPEC.md` and `workflow-graph-design.md` are repository documentation and never reach the site.

## Commands

Run these from the repository root:

```bash
pnpm docs:dev        # serve the site at http://localhost:3000
pnpm docs:generate   # prerender it to .output/public
pnpm docs:check      # check what generate wrote (needs a generate first)
pnpm --filter @gaas/docs test   # the component and page tests
```

CI generates the site and publishes it to GitLab Pages after each merge to `main`.

[`AGENTS.md`](AGENTS.md) explains how to read the checks' results and what the site serves.
