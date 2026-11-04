# AGENTS.md - @gaas/ui Nuxt UI Layer

## Section 1: Stack Definition With Exact Versions

| Component | Version | Purpose |
|-----------|---------|---------|
| **Nuxt** | ^4.6.2 (catalog:nuxt) | Framework |
| **@nuxt/ui** | ^4.6.1 (catalog:nuxt) | UI component library |
| **nuxt-galaxy** | workspace:* | Galaxy module integration |
| **@pinia/colada** | ^0.21.5 (catalog:vue) | Data fetching |
| **Mosaic** | ^0.21.1 (catalog:dataviz) | Data visualization |
| **D3** | ^7.9.0 (catalog:dataviz) | Charts & visualizations |
| **Meilisearch** | ^0.53.0 (catalog:) | Search engine |

### Layer Dependencies
- `nuxt-galaxy`: workspace:* (auto-registered)
- `@nuxt/ui`: ^4.6.1 (extends base)
- `@pinia/nuxt`: ^0.11.3 and `@pinia/colada-nuxt` (state management and
  server state). `nuxt-galaxy` installs both too (#162); listing them here
  as well is fine
- `blendtype`: workspace:* (Galaxy types and pure helpers)
- `evlog`: catalog: (client logging, required by `docs/LOGGING-SPEC.md` §3)
- `@nuxt/content`: catalog:nuxt (the landing page and the wiki's pages,
  navigation, search and bibliography; ADR 0008)
- `h3`: catalog: (devDependency only: the tests answer `registerEndpoint`
  with its `createError` and `readBody`, so it is declared rather than left to
  whatever the root hoists, which once was h3 2.x; #81)

## Section 2: Executable Commands With Full Flags

### Development (in .playground/)
```bash
pnpm dev                                    # Start dev server in .playground/
pnpm dev:prepare                           # Prepare playground
pnpm build                                 # Build playground
pnpm generate                              # Static generate
pnpm preview                               # Preview production build
```

### Quality Assurance
```bash
pnpm lint                                   # ESLint
pnpm typecheck                              # vue-tsc --noEmit
pnpm test                                   # Vitest
```

### Release
```bash
pnpm release:publish                        # Manual fallback only: the GitHub mirror publishes (docs/agents/release.md, ADR 0006)
pnpm cleandep                              # Clean node_modules + generated files
```

## Section 3: Coding Conventions and Patterns

### Layer Architecture
```
app/
├── assets/css/main.css     # Global styles
├── components/             # Reusable UI components; `content/` holds the wiki's
│                           # MDC components (`Ref`, `BibliographySection`)
├── composables/            # Shared composables
├── layouts/                # Page layouts; `wiki/` holds the wiki's `wiki-article`
│                           # and `wiki-datatable`
├── middleware/             # Route middleware. `admin` refuses a non-administrator;
│                           # a page reading an `admin`-level endpoint must declare it,
│                           # and `test/pageAccess.test.ts` fails the suite if one doesn't (#99)
├── pages/                  # Pages, `wiki/[...slug].vue` included (ADR 0008)
├── plugins/                # Nuxt plugins
├── types/                  # Shared types
├── utils/                  # Utility functions; `content/search.ts` finds a wiki
│                           # page's DOIs for the bibliography hook in nuxt.config.ts;
│                           # `resultsViewReading.ts` reads a results-view match as
│                           # exact, fallback or none for the admin workflows page
└── workflows/              # Results views (ADR 0003), each declaring `defineProps<ResultsViewProps>()`
                            # imported from '#nuxt-galaxy': <name>/<version>/results.vue (exact),
                            # <name>/results.vue (name-level), results.vue (app-wide). nuxt-galaxy
                            # scans every layer and builds the registry; the app's file wins over
                            # a layer's, and dev logs the shadowed one once. This layer keeps the
                            # results page that hosts a view and the generic results view (ADR 0009)
content.config.ts           # `landing`, `content` and `bibliography`, as placeholders:
                            # each app redeclares them over its own `content/` (ADR 0008)
nuxt.config.ts              # Layer configuration, and the hook appending a wiki page's bibliography
.playground/                # Development playground
```

### Component Patterns
```vue
<!-- Uses @nuxt/ui components like <UButton>, <UCard> -->
<script setup lang="ts">
// Auto-imported from nuxt-galaxy
const { data: workflows, isLoading } = useGalaxyWorkflows()

async function handleAction() {
  // Use blendtype through nuxt-galaxy composables
  await invokeWorkflowEffect(workflowId)
}
</script>

<template>
  <UButton
    color="primary"
    :loading="isLoading"
    @click="handleAction"
  >
    {{ buttonText }}
  </UButton>
</template>
```

### Data Visualization Pattern
```typescript
// Use Mosaic for reactive data viz
import { vg } from '@uwdata/vgplot'

function createChart(data: Ref<any[]>) {
  return vg.plot(
    vg.dot(data.value, { x: 'timestamp', y: 'value' }),
    vg.ruleY([0])
  )
}
```

### State Management
```typescript
// Pinia Colada for server state, through nuxt-galaxy's query options. One
// that calls this application's server is handed the request's fetch, read
// in setup: the global `$fetch` sends no cookie while the page is rendered on
// the server, so a reload was answered 401 (#139).
const requestFetch = useRequestFetch()
const { data: workflows } = useQuery(() => galaxyWorkflowsListQuery({ requestFetch }))
```

**After a write, refetch or invalidate, never refresh** (#72, #80). A write is
a POST, PATCH or DELETE, an update through the Supabase client, an upload, or
a realtime change announcing one. Colada's `refresh()` reads again only an
entry older than its stale time (`staleTime`, 5 s by default), so right after a
write it answers from the cache.
- When other components show the same rows, call
  `useQueryCache().invalidateQueries({ key })` on the key prefix of every list
  the write changed. Active entries read again, and the rest are marked stale.
  Do not hand a `refresh` or `refetch` down with `provide`: the shared key is
  the link.
- When the query is the component's own and nothing else shows its rows,
  `refetch()` is enough.
- Catch the promise `invalidateQueries` returns
  (`.catch(() => {})`): it rejects when a read fails. The failure is already
  the entry's error, which is where `useQuery`'s `refresh` and `refetch` leave
  it, since both catch.
- To test one, freeze the clock (`vi.useFakeTimers({ toFake: ['Date'] })`).
  Colada judges staleness by `Date.now()`, so every entry then stays inside
  its stale time and only a read that ignores it passes. Give each mock query
  its real factory's key
  (`mockNuxtImport<typeof q>('q', original => o => ({ ...original(o), query }))`),
  and mount a probe beside the component that reads every other key the
  write must reach (`test/components/AnalysisListPanel.test.ts`).

## Section 4: Testing Rules

### Test Commands
```bash
pnpm test                   # Run vitest
pnpm test:watch             # Watch mode
```

### Testing Standards
- **Framework**: Vitest + @vue/test-utils + happy-dom
- **Mocking**: Mock composables from nuxt-galaxy
- **Visual Testing**: Playwright for visual regression (optional)
- **E2E**: Use .playground/ for integration testing
- **Type tests**: a `test/*.test-d.ts` file holds code that must or must not
  compile, with `@ts-expect-error` for the second. `pnpm typecheck` checks
  it against `.playground`, an app on the layer. Vitest does not run it, as
  its typecheck mode is off

### Test File Pattern
```typescript
import { mount } from '@vue/test-utils'
import MyComponent from './MyComponent.vue'

// Mock nuxt-galaxy composables
vi.mock('nuxt-galaxy', () => ({
  useGalaxyWorkflows: () => ({
    data: ref([]),
    isLoading: ref(false),
  }),
}))

describe('MyComponent', () => {
  it('renders correctly', () => {
    const wrapper = mount(MyComponent)
    expect(wrapper.text()).toContain('Expected Text')
  })
})
```

## Section 5: "Don't Touch" Zones and Permission Boundaries

### Protected Areas
1. **.playground/.nuxt/** - Auto-generated
2. **.playground/.output/** - Build output
3. **dist/** (if any) - Build artifacts

### Layer Boundaries
- **DO**: Create reusable UI components using @nuxt/ui
- **DO**: Keep a new file here when it renders, styles or decides how
  something looks (Nuxt UI, Tailwind, icons, colours, sizes), or when it
  imports something that still lives in this layer. A new framework-free file
  whose imports are all `nuxt-galaxy`, Vue or Nuxt goes in `nuxt-galaxy`
  instead. Existing framework-free files move only in a ticket that the
  second UI in `nuxt-galaxy`'s playground pulls (ADR 0009)
- **DO**: Define data visualization utilities with Mosaic/D3
- **DON'T**: Call the Galaxy API from this layer — go through nuxt-galaxy's
  composables and server endpoints. Importing `blendtype` *types*, and its
  pure helpers such as `getWorkflowTagName`, is fine: both are declared
  dependencies of this package. What must not live here is Galaxy access.
- **DON'T**: Ship content. The collections are placeholders, and each app
  supplies its own `content/` (ADR 0008)
- **DON'T**: Access database directly (use API endpoints)

### Dependency Direction
```
Depends on:
  ↓ nuxt-galaxy (server logic, Galaxy access)
  ↓ blendtype (Galaxy types and pure helpers — no API calls from here)
  ↓ evlog (client logging)
  ↓ @nuxt/ui (base components)
  ↓ Mosaic/D3 (visualization)

Extended by:
  ↑ @gaas/docs
  ↑ apps/
```

### Using This Layer
```typescript
// In an extending app
export default defineNuxtConfig({
  extends: ['@gaas/ui'],
  // Auto-inherits all UI components and composables
})
```

### Environment Variables
Access via runtime config (provided by nuxt-galaxy):
```typescript
const config = useRuntimeConfig()
config.public.galaxy.url // Galaxy API URL
config.public.meilisearch // Search config
```

<!-- evlog:start -->
## Logging

This project uses [evlog](https://evlog.dev) for structured, request-scoped logging. The authoritative conventions — which surface uses which logger, what context to attach, and how to handle errors — live in [`../../docs/LOGGING-SPEC.md`](../../docs/LOGGING-SPEC.md). Read that document before adding or changing logging.

Quick orientation:
- **Server API routes** use `const log = useLogger(event)` (auto-imported from `evlog`).
- **Client composables and components** use the `log` symbol from `evlog/client` (auto-imported in Nuxt layers; otherwise `import { log } from 'evlog/client'`).
- **Nuxt module lifecycle and build-time diagnostics** use `@nuxt/kit`'s `logger.withTag(...)`.
- **Standalone scripts and scheduled tasks** with no HTTP event use `initLogger` or `createRequestLogger` from `evlog`.
- **Effect programs** use `Effect.log*` / `Effect.logInfo` / `Effect.logError`; these are routed to evlog by the `runGalaxyEffect` / `runTaskEffect` helpers.

**Never log secrets** — passwords, tokens, API keys such as `GALAXY_API_KEY` and Supabase service keys, full card numbers, session JWTs, or user tokens. Redaction is enabled in production, but choosing safe fields is the first line of defense.
<!-- evlog:end -->
