# GaaS: Galaxy as a Service

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/public/gaas-wordmark-dark.svg">
    <img src="docs/public/gaas-wordmark-light.svg" alt="GaaS, Galaxy as a Service" width="560">
  </picture>
</p>

GaaS is a toolkit for building a web application that runs [Galaxy](https://galaxyproject.org) workflows for people who don't want to learn Galaxy. An administrator chooses which workflows the application offers. Users upload their data, start an analysis and read its results, and Galaxy does the computing behind the scenes.

GaaS is built on [Nuxt](https://nuxt.com), [Supabase](https://supabase.com) and [Effect](https://effect.website). It is in **beta**: the packages are published under npm's `beta` tag, and their APIs can still change between releases.

**Documentation:** <https://gaas-27bbb8.pages.pasteur.fr>

## What a GaaS application does

- **For users:** upload datasets, start an analysis of a workflow from a start form (laid out on the workflow's graph or as a list), follow its jobs as they run, and read the results. Results show in a results view the application's developer wrote for that workflow, or in a generic one. Tabular outputs open as summary tables you can filter and search.
- **For administrators:** publish a Galaxy workflow as a named version, check whether each version can still run on the Galaxy instance, retire versions, manage users and roles, and read usage statistics.
- **For the application:** Supabase handles sign-in and role-based access. GaaS copies analyses, jobs and datasets from Galaxy into its own Postgres database, and keeps that copy in sync, woken by Galaxy events when the instance sends them. A wiki built on Nuxt Content publishes the application's own pages, with DOI citations and a bibliography.

## Packages

| Package | Kind | What it is |
| --- | --- | --- |
| [`blendtype`](packages/blendtype) | TypeScript library | A Galaxy REST API client built on Effect: workflows, invocations, histories, datasets, tools, jobs, TUS resumable uploads and Galaxy events. It has no Nuxt dependency and can be used on its own. |
| [`nuxt-galaxy`](packages/nuxt-galaxy) | Nuxt module | Everything a GaaS application needs except its look: Galaxy access, the database schema and migrations, the server routes and their access rules, the sync, and the queries and composables. Ships `nuxt-galaxy-migrate` and `nuxt-galaxy-seed`. |
| [`@gaas/ui`](packages/ui) | Nuxt layer | The pages, layouts and components of a GaaS application, built with [Nuxt UI](https://ui.nuxt.com), plus the wiki. |
| [`gaas-cli`](packages/gaas-cli) | Python CLI | Content chores: Zotero and CrossRef bibliography, and Nuxt Content collections. It sits outside the pnpm workspace and is managed with [uv](https://docs.astral.sh/uv/). |

Imports only go one way: `@gaas/ui` → `nuxt-galaxy` → `blendtype`. Keeping the UI layer separate means another one could replace it ([ADR 0009](docs/adr/0009-nuxt-galaxy-holds-everything-but-presentation.md)).

The workspace also holds [`docs/`](docs), the documentation site, and [`playground/`](playground), a GaaS application used during development.

## Build an application with GaaS

To start a Nuxt 4 application on the UI layer:

```bash
pnpm create nuxt my-gaas-app   # select the Nuxt UI module when prompted
cd my-gaas-app
pnpm add @gaas/ui@beta @nuxtjs/supabase tailwindcss better-sqlite3
rm app/app.vue   # the starter's page would hide the layer's
```

```ts
// nuxt.config.ts
export default defineNuxtConfig({
  extends: ['@gaas/ui'],
  css: ['~/assets/css/main.css'],
})
```

```css
/* app/assets/css/main.css */
@import 'tailwindcss';
@import '@nuxt/ui';

@source "../../../node_modules/@gaas/ui";
```

The application also needs a Supabase project, a Postgres connection string and a Galaxy account with its API key. The [installation guide](https://gaas-27bbb8.pages.pasteur.fr/get-started/installation) and the [Supabase setup](https://gaas-27bbb8.pages.pasteur.fr/get-started/supabase-setup) cover each step. To build your own interface, install `nuxt-galaxy` without the UI layer. To call Galaxy from any TypeScript code, use `blendtype`.

## Develop GaaS

### Prerequisites

- Node.js 22.22.3 or a later 22.x, 24.15 or a later 24.x, or 26 or later: the range Nuxt 4.6 requires
- pnpm 10.27, which `corepack enable` provides from `packageManager` in `package.json`
- Docker, for the local Supabase stack
- uv, only if you work on `gaas-cli`

### Set up

```bash
pnpm install --frozen-lockfile
pnpm build          # the packages' dist, which the playground and some tests load
pnpm dev:prepare    # Nuxt types for the packages and the playground
```

`pnpm dev` starts the local Supabase that `nuxt-galaxy` manages, then the playground at <http://localhost:3000>. Before the first run, give the playground a `.env` holding the variables in the installation guide, and apply the schema and seed data as [`playground/README.md`](playground/README.md) shows. `pnpm supabase:stop` stops the stack.

`pnpm docs:dev` serves the documentation site.

### Checks

A merge request must pass the same checks CI runs. To run them all after an install:

```bash
pnpm release:check   # build, dev:prepare, lint, typecheck, test, docs:generate, docs:check
```

To run one package's script, filter by package name, as in `pnpm --filter nuxt-galaxy test`. `gaas-cli` has its own commands in [`packages/gaas-cli/AGENTS.md`](packages/gaas-cli/AGENTS.md). CI also runs `reuse lint`, which fails on any file that has no licence label in [`REUSE.toml`](REUSE.toml).

### Where to read next

- [`AGENTS.md`](AGENTS.md), and the one in each package: how the repository works and the rules each package follows. They are written for coding agents, and they are just as useful to people.
- [`CONTEXT.md`](CONTEXT.md): the glossary. Name every user-visible concept with one of its terms.
- [`docs/adr/`](docs/adr): the architecture decisions and the reasons behind them.
- [`docs/LOGGING-SPEC.md`](docs/LOGGING-SPEC.md): how GaaS logs, with [evlog](https://evlog.dev).

## Contributing

Issues and merge requests live on GitLab at [gitlab.pasteur.fr/gaas/GaaS](https://gitlab.pasteur.fr/gaas/GaaS). [github.com/rplanel/GaaS](https://github.com/rplanel/GaaS) is a read-only mirror that is updated at each release and publishes the npm packages.

Commit messages follow [Conventional Commits](https://www.conventionalcommits.org), scoped by package (`fix(ui): …`, `feat(nuxt-galaxy): …`), because the changelog is generated from them. A pre-commit hook runs ESLint on staged files. Releases follow [`docs/agents/release.md`](docs/agents/release.md), and [`CHANGELOG.md`](CHANGELOG.md) lists what each release changed.

## Galaxy resources

- [Galaxy documentation](https://docs.galaxyproject.org) and its [API reference](https://docs.galaxyproject.org/en/latest/api/api.html)
- [Galaxy Training Network](https://training.galaxyproject.org)
- [Galaxy Community Hub](https://galaxyproject.org)

## Licence

GaaS is MIT licensed, copyright Institut Pasteur: see [LICENSE](LICENSE). Each published package ships the same file. [ADR 0007](docs/adr/0007-mit-copyright-institut-pasteur-checked-with-reuse.md) explains why Institut Pasteur holds the copyright while Rémi Planel is named as author.
