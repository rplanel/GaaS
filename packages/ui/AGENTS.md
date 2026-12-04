# @gaas/ui

The Nuxt layer that presents GaaS: pages and components on Nuxt UI and Tailwind, over `nuxt-galaxy`, plus the wiki (ADR 0008). An app extends it: in this repository, `.playground/` (its dev app) and the root `playground/`.

## What belongs here

- A file that renders, styles or decides how something looks (Nuxt UI, Tailwind, icons, colours, sizes), or that imports something still in this layer. A new framework-free file whose imports are all `nuxt-galaxy`, Vue or Nuxt goes in `nuxt-galaxy` instead (ADR 0009). An existing one moves only in a ticket that `nuxt-galaxy`'s second UI pulls.
- Galaxy and the database are reached through `nuxt-galaxy`'s queries, composables and endpoints. `blendtype` types and pure helpers such as `getWorkflowTagName` are fine; a Galaxy call is not.
- No content. `content.config.ts` declares `landing`, `content` and `bibliography` as placeholders, and each app redeclares them over its own `content/`, since a layer's collections read the layer's own directory (ADR 0008).
- Results views: `nuxt-galaxy` owns the `app/workflows/` convention and the registry. This layer keeps the page that hosts a view, the generic results view and `resultsViewReading`.
- Charts: result data a reader explores (summary tables and the plots beside them) is queried in the browser by Mosaic over DuckDB-WASM, through the page's one `usePageEngine()` (ADR 0011). Usage statistics are filtered on the server and drawn with Observable Plot (ADR 0001).

## Reading and writing data

A query that calls this application's server is handed the request's fetch, read in setup: the global `$fetch` sends no cookie while the page renders on the server, so a reload is answered 401 (#139).

```typescript
const requestFetch = useRequestFetch()
const { data: workflows } = useQuery(() => galaxyWorkflowsListQuery({ requestFetch }))
```

**After a write, refetch or invalidate, never refresh** (#72, #80). A write is a POST, PATCH or DELETE, an update through the Supabase client, an upload, or a realtime change announcing one. Colada's `refresh()` reads again only an entry older than its `staleTime` (5 s by default), so right after a write it answers from the cache.

- When other components show the same rows, call `useQueryCache().invalidateQueries({ key })` on the key prefix of every list the write changed. The shared key is the link: hand no `refresh` or `refetch` down with `provide`.
- When the query is the component's own and nothing else shows its rows, `refetch()` is enough.
- Catch the promise `invalidateQueries` returns (`.catch(() => {})`): it rejects when a read fails, and the failure is already the entry's error.
- To test one, freeze the clock (`vi.useFakeTimers({ toFake: ['Date'] })`): Colada judges staleness by `Date.now()`, so only a read that ignores the stale time passes. Give each mock query its real factory's key (`mockNuxtImport<typeof q>('q', original => o => ({ ...original(o), query }))`) and mount a probe that reads every other key the write must reach (`test/components/AnalysisListPanel.test.ts`).

## Access

Pages are not gated by route: the server refuses, and the navigation hides what a user may not open. Raising an endpoint's access level therefore blanks any page that reads it, drawing an empty list rather than an error. The one exception is a page that can reach an `admin` endpoint, which declares `middleware: 'admin'`; `test/pageAccess.test.ts` fails the suite when one does not, and its header lists the reaches it cannot see. Before raising a level, use the `endpoint-blast-radius` skill.

## Development

`pnpm dev` serves `.playground/`. A new `.vue` file's Tailwind classes are generated only when the dev server restarts, so a correct new component looks unstyled until then.

## Tests

Run one file from this directory: `pnpm vitest run test/pages/datasets.test.ts`. Tests live in `test/`, run in the Nuxt environment on happy-dom, and mount with `mountSuspended`. A `test/*.test-d.ts` file holds code that must or must not compile (`@ts-expect-error`); `pnpm typecheck` checks it and Vitest does not run it.

- **The Colada cache outlives a mount.** Every mount in a file shares one app, so a key fetched in one test stays fresh for the next, which gets the cached answer and never reaches its endpoint. Put the cold-cache test first; a later test swaps what the endpoint returns and clicks the page's refresh button. For a query whose `staleTime` is infinite, `remove` each entry once the page is unmounted, reaching the cache from a throwaway mount (`forgetWorkflowsAnswers` in `test/pages/adminWorkflows.test.ts`). A negative test waits on `queryCache.getEntries({ key })` until the entry is defined and no longer pending.
- **Dialogs and toasts outlive a mount.** A `UModal` portals to `document.body` (mount with `attachTo: document.body`), and toasts are app-wide. In `afterEach`: `wrapper.unmount()`, `useToast().clear()`, `document.body.innerHTML = ''`.
- **Driving a `USelectMenu`:** click its `button[aria-haspopup="listbox"]`, find its menu by the trigger's `aria-controls` with `document.getElementById`, set the value of the menu's `input[role="combobox"]` and dispatch a bubbling `input` event, then read and `.click()` the `[role="option"]` elements. A `UDropdownMenu` opens on `click`, not `pointerdown`, and its items are `[role="menuitem"]`. Pair a negative assertion with a positive control, since a menu that never opened passes it (`test/components/InvokeForm.test.ts`).
- **`registerEndpoint` matches a path literally**, so a per-id route needs one registration per id. A registered path containing `%2B` is never reached: register a toolshed id's `+` literally (`encodeParam(toolId).replace(/%2B/gi, '+')`).
- **Vue Flow renders but never measures** under happy-dom. Nodes and edges are in the DOM, but edge geometry is a fallback and `@pane-ready` never fires. Assert what tells elements apart (handle ids, edge ids, offsets), never the drawn path. Reach the store with `useVueFlow(flowId)`; the flow id is in any node's `aria-describedby`.
- **A summary table runs over a real DuckDB.** Start DuckDB-WASM's Node build with `createNodeDuckDB` (`test/nodeDuckDB.ts`), which maps each signed URL to a fixture, and hand it to `usePageEngine({ duckdb })` before the first mount. A virtualised `UTable` draws no row until its scroll root has a height, so stub `offsetHeight` (`test/components/SummaryTable.test.ts`).
- **`console.log` from a test prints nothing.** To read a value out of a scratch test, write it to a file.
