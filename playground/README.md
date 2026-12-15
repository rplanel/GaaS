# gaas-playground

A GaaS application used to try the packages while developing them. It extends `@gaas/ui` from the workspace, so it runs the packages' source, and adds what an application built on GaaS adds: results views under `app/workflows/`, wiki pages and a bibliography under `content/`, and a landing page (`content/index.yml`).

## Running it

From the repository root, `pnpm dev` starts the local Supabase and then this app at <http://localhost:3000>. Build the packages and prepare them first (`pnpm build` then `pnpm dev:prepare`, as the root README says).

The app reads its settings from `.env` in this directory, which git ignores: the Galaxy URL, API key and account email, the Supabase URL and keys, and `GALAXY_DRIZZLE_DATABASE_URL`. The [installation guide](https://gaas-27bbb8.pages.pasteur.fr/get-started/installation) lists them.

## Database

The playground runs against the local Supabase that the `nuxt-galaxy` package
manages: `pnpm supabase:start` from the repository root brings it up.

Apply the schema from the package, then seed from here, where the CLI reads
this directory's `.env` for `GALAXY_DRIZZLE_DATABASE_URL`:

```bash
# from packages/nuxt-galaxy, after a schema change
pnpm drizzle:migrate

# from here; start from the example if you have no seed.json yet
cp ../packages/nuxt-galaxy/src/runtime/server/db/seed.example.json seed.json
pnpm exec nuxt-galaxy-seed seed.json --dry-run
pnpm exec nuxt-galaxy-seed seed.json
```

Seeding inserts instances, the Galaxy service users linked to them and the
role permissions, each ignoring a row that already exists, so running it again
is how a newly added permission is applied. It creates no accounts and runs no
migration.

`seed.json` carries a real instance URL and account email, so it is ignored by
git. It lives here rather than in the package because everything under the
package's `src/runtime/` is copied into `dist`, which is published to npm.
