# @gaas/docs

The GaaS documentation site, built with [Docus](https://docus.dev) on Nuxt Content. It is published at <https://gaas-27bbb8.pages.pasteur.fr>.

The pages are the Markdown files under `content/`, and their images and other static files are in `public/`. Nothing else in this directory reaches the site. `adr/`, `agents/`, `design/`, `research/` and `LOGGING-SPEC.md` are repository documentation.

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
