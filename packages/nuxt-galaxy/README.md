# nuxt-galaxy

[![npm version][npm-version-src]][npm-version-href]
[![npm downloads][npm-downloads-src]][npm-downloads-href]
[![License][license-src]][license-href]
[![Nuxt][nuxt-src]][nuxt-href]

The Nuxt module of [GaaS](https://github.com/rplanel/GaaS) (Galaxy as a Service): everything a web application needs to run [Galaxy](https://galaxyproject.org) workflows for its users, except its look. The pages and components live in [`@gaas/ui`](https://www.npmjs.com/package/@gaas/ui), which you can replace with your own.

- **Galaxy access** through [blendtype](https://www.npmjs.com/package/blendtype), with one Galaxy account the server holds the API key of.
- **Database:** the Postgres schema (on Supabase) for workflows, versions, analyses, their histories, jobs and datasets, with its migrations and role permissions.
- **Server routes** under `/api/galaxy` and `/api/db`, each with an access level: open, any signed-in user, or administrator.
- **The sync**, which keeps each analysis up to date with Galaxy, woken by Galaxy events when the instance sends them and backed by a schedule.
- **Queries and composables** ([Pinia Colada](https://pinia-colada.esm.dev)) to list workflows, start an analysis and read its results, kept current by Supabase Realtime.
- **Command line tools:** `nuxt-galaxy-migrate` applies the schema and `nuxt-galaxy-seed` registers Galaxy instances, their accounts and role permissions.

GaaS is in beta: install from the `beta` tag. [Documentation](https://gaas-27bbb8.pages.pasteur.fr/packages/nuxt-galaxy) · [Release notes](https://github.com/rplanel/GaaS/blob/main/CHANGELOG.md)

## Quick setup

Install the module with `effect` 4, its peer dependency:

```bash
pnpm add nuxt-galaxy@beta effect
```

Add it to your `nuxt.config.ts`:

```ts
export default defineNuxtConfig({
  modules: ['nuxt-galaxy'],
})
```

The module installs `@nuxtjs/supabase`, `@pinia/nuxt` and `@pinia/colada-nuxt`. Configure it in your `.env`:

```bash
GALAXY_URL="<galaxy-server-url>"
GALAXY_API_KEY="<api-key>"
GALAXY_EMAIL="<the email of the account the API key belongs to>"
SUPABASE_URL="<supabase-url>"
SUPABASE_KEY="<supabase-key>"
GALAXY_DRIZZLE_DATABASE_URL="<postgres-connection-string>"
```

Then apply the schema with `nuxt-galaxy-migrate` and register your Galaxy instance with `nuxt-galaxy-seed`. The [installation guide](https://gaas-27bbb8.pages.pasteur.fr/packages/nuxt-galaxy) covers the sign-in pages, a local Supabase, and the variables a built server reads.

## Using Database Types

The module exports Supabase database types that are automatically available in your Nuxt application. You can use them in several ways:

### 1. Direct Import from Module

Import types directly from the module for use in your components or composables:

```typescript
import type { Database } from 'nuxt-galaxy'

// Access table types directly from the Database type
type Analysis = Database['galaxy']['Tables']['analyses']['Row']
type AnalysisInsert = Database['galaxy']['Tables']['analyses']['Insert']
type AnalysisUpdate = Database['galaxy']['Tables']['analyses']['Update']

// Access enum types
type JobState = Database['galaxy']['Enums']['job_state']
type InvocationState = Database['galaxy']['Enums']['invocation_state']

// Use in your code
const analysis: Partial<Analysis> = {
  name: 'My Analysis',
  state: 'new',
  // TypeScript will provide autocomplete for all fields
}
```

### 2. Through the `#nuxt-galaxy` alias

The module points the `#nuxt-galaxy` alias at its domain types. A component the app cannot resolve `nuxt-galaxy` from by name, such as a results view in a layer, imports them there:

```typescript
import type { AnalysisRow, JobRow } from '#nuxt-galaxy'

function latestJob(analysis: AnalysisRow, jobs: JobRow[]) {
  return jobs.filter(job => job.analysis_id === analysis.id).at(-1)
}
```

### 3. With Supabase Client

When using the Supabase client provided by `@nuxtjs/supabase`, the database types are automatically typed:

```typescript
import type { Database } from 'nuxt-galaxy'

const client = useSupabaseClient<Database>()

// The tables are in the `galaxy` schema, so name it before the table
const { data } = await client
  .schema('galaxy')
  .from('analyses')
  .select('*')
  .eq('id', 1)
  .single()
// data is typed as Database['galaxy']['Tables']['analyses']['Row']
```

### Available Database Types

- `Database` - Complete database schema including all tables, views, functions, and enums for all schemas (galaxy, storage, etc.)
- `Tables<TableName>` - Helper type for public schema tables
- `TablesInsert<TableName>` - Helper type for insert payloads in public schema
- `TablesUpdate<TableName>` - Helper type for update payloads in public schema
- `Enums<EnumName>` - Helper type for public schema enums
- `CompositeTypes<TypeName>` - Helper type for composite types
- `Json` - Generic JSON type

**Note:** Since this module uses the `galaxy` schema (not `public`), it's recommended to access types directly via the `Database` type as shown in the examples above.

## Using Galaxy Types

The module also exports domain-specific types for working with Galaxy analyses, workflows, and other entities:

### Available Galaxy Types

### Example: Working with Analyses

```typescript
import type {
  AnalysisBody,
  AnalysisDetail,
  RoleType
} from 'nuxt-galaxy'

// Create a new analysis request. `AnalysisBody` is inferred from the schema
// `POST /api/db/analyses` checks the body against, so a body this type
// accepts is one the endpoint accepts: `datamap` is keyed by the workflow's
// step index and each entry names the uploaded dataset's storage object.
const analysisRequest: AnalysisBody = {
  name: 'My RNA-Seq Analysis',
  workflowId: 1,
  datamap: {
    0: { storage_object_id: '3f1c2a0e-…' }
  },
  parameters: {}
}

// Type for analysis with related data
function displayAnalysis(analysis: AnalysisDetail) {
  console.log(`Analysis: ${analysis.name}`)
  console.log(`Workflow: ${analysis.workflows.name}`)
  console.log(`History: ${analysis.histories.name}`)

  if (analysis.jobs) {
    for (const job of analysis.jobs) {
      console.log(`  Job ${job.id}: ${job.state}`)
    }
  }
}

// Role-based access
const userRole: RoleType = 'admin' // or 'user'
```

### Example: Synchronization Types

```typescript
import type { SyncHistory, SyncJob, UpdatedAnalysisLog } from 'nuxt-galaxy'

function handleSyncResult(result: UpdatedAnalysisLog) {
  if (result.updated) {
    console.log(`Analysis ${result.analysisId} updated to state: ${result.state}`)

    if (result.history.updated) {
      console.log(`History synced: ${result.history.state}`)

      for (const job of result.history.jobs ?? []) {
        if (job.updated) {
          console.log(`Job ${job.jobId}: ${job.state}`)
        }
      }
    }
  }
}
```

### Example: Complete Type-Safe Query

```typescript
import type { Database } from 'nuxt-galaxy'

type Analysis = Database['galaxy']['Tables']['analyses']['Row']
type AnalysisInsert = Database['galaxy']['Tables']['analyses']['Insert']
type InvocationState = Database['galaxy']['Enums']['invocation_state']

const client = useSupabaseClient<Database>()

// Insert with full type safety
const newAnalysis: AnalysisInsert = {
  name: 'RNA-Seq Analysis',
  galaxy_id: 'abc123',
  history_id: 1,
  workflow_id: 1,
  owner_id: 'user-123',
  datamap: {},
  parameters: {},
  invocation: {},
  state: 'new' as InvocationState,
}

const { data, error } = await client
  .schema('galaxy')
  .from('analyses')
  .insert(newAnalysis)
  .select()
  .single()

// data is typed as Analysis
if (data) {
  console.log(data.name) // TypeScript knows all properties
}
```

### Regenerating Types

To regenerate database types after schema changes:

```bash
cd packages/nuxt-galaxy
pnpm run supabase:generate:types
```

This will update `src/runtime/types/database.ts` with the latest schema from your Supabase instance.

### Database schema

If you are using kubernetes to deploy a webservices using GaaS nuxt-galaxy module, you might need to get the database schema as yaml.
To do that you can use this script like :

```bash
# Using xclip as an example
./scripts/kube-db-migrations.sh supabase/migrations/ | xclip -sel clipboard
```

## Contributing

nuxt-galaxy is developed in the [GaaS monorepo](https://github.com/rplanel/GaaS). Its root README covers setting up the workspace and running the checks, and [`AGENTS.md`](https://github.com/rplanel/GaaS/blob/main/packages/nuxt-galaxy/AGENTS.md) holds the rules this package follows.

## Licence

MIT, copyright Institut Pasteur.

<!-- Badges -->

[npm-version-src]: https://img.shields.io/npm/v/nuxt-galaxy/latest.svg?style=flat&colorA=020420&colorB=00DC82
[npm-version-href]: https://npmjs.com/package/nuxt-galaxy
[npm-downloads-src]: https://img.shields.io/npm/dm/nuxt-galaxy.svg?style=flat&colorA=020420&colorB=00DC82
[npm-downloads-href]: https://npm.chart.dev/nuxt-galaxy
[license-src]: https://img.shields.io/npm/l/nuxt-galaxy.svg?style=flat&colorA=020420&colorB=00DC82
[license-href]: https://npmjs.com/package/nuxt-galaxy
[nuxt-src]: https://img.shields.io/badge/Nuxt-020420?logo=nuxt.js
[nuxt-href]: https://nuxt.com
