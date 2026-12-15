# @gaas/ui

The Nuxt layer of [GaaS](https://github.com/rplanel/GaaS) (Galaxy as a Service): the pages, layouts and components of a web application that runs [Galaxy](https://galaxyproject.org) workflows for its users. It is built with [Nuxt UI](https://ui.nuxt.com) and Tailwind CSS over the [`nuxt-galaxy`](https://www.npmjs.com/package/nuxt-galaxy) module, which it installs.

- **Workflows:** each published workflow drawn as a graph, with the start form that starts an analysis, its parameters set on the graph or in a list.
- **Analyses:** each analysis's jobs as they run, its results in the results view written for its workflow (or the generic one), and a rerun page. Tabular outputs open as summary tables you can filter, sort and search, queried in the browser.
- **Datasets:** upload and manage the datasets an analysis takes.
- **Administration:** publish a Galaxy workflow as a version, read whether each version can still run, retire versions, manage users, and read usage statistics.
- **Accounts:** sign-in, sign-up, email confirmation and profile pages.
- **Wiki:** Markdown pages from your app's `content/`, with search, navigation and DOI citations followed by a bibliography.

GaaS is in beta: install from the `beta` tag. [Documentation](https://gaas-27bbb8.pages.pasteur.fr/packages/gaas-ui) · [Release notes](https://github.com/rplanel/GaaS/blob/main/CHANGELOG.md)

## Quick setup

In a Nuxt 4 app created with the Nuxt UI module (`pnpm create nuxt`, then select Nuxt UI when prompted):

```bash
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

The app also needs the Galaxy and Supabase settings `nuxt-galaxy` reads. The [installation guide](https://gaas-27bbb8.pages.pasteur.fr/get-started/installation) walks through each step, and the [package documentation](https://gaas-27bbb8.pages.pasteur.fr/packages/gaas-ui) covers the landing page, results views and the wiki.

## Contributing

`@gaas/ui` is developed in the [GaaS monorepo](https://github.com/rplanel/GaaS). Its root README covers setting up the workspace and running the checks, and [`AGENTS.md`](https://github.com/rplanel/GaaS/blob/main/packages/ui/AGENTS.md) holds the rules this package follows.

## Licence

MIT, copyright Institut Pasteur.
