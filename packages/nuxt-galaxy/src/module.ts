import process from 'node:process'
import {
  addImports,
  addImportsDir,
  addPlugin,
  addServerHandler,
  addServerImportsDir,
  addServerPlugin,
  createResolver,
  defineNuxtModule,
  installModule,
  logger,
} from '@nuxt/kit'
import { defu } from 'defu'
import * as logOptions from './log-options'
import { setupResultsViews } from './results-views'
import { GALAXY_CACHE_MOUNT } from './runtime/server/utils/galaxyCacheMount'

const log = logger.withTag('nuxt-galaxy')
export type { EncodedGalaxyWorkflowParameter, WorkflowParametersModel } from './runtime/app/composables/galaxy/types'
export type { StartAnalysisRequest } from './runtime/app/composables/useStartAnalysis'
export type { UsageStatisticsRange, UsageStatisticsRequest } from './runtime/app/queries/db/usageStatistics'
export type { DatasetBlob } from './runtime/app/queries/supabase/datasetsBlob'
export * from './runtime/app/utils/errors'
export type { ResultsViewKey, ResultsViewMatch, ResultsViewRung, ResultsViewScope } from './runtime/app/utils/resultsViews'
export type { StartAnalysisGate, StartAnalysisInput, StartAnalysisWorkflowParameter, StartAnalysisWorkflowParameterValue } from './runtime/app/utils/startAnalysis'
export type { StartAnalysisFailure } from './runtime/app/utils/startAnalysisFailure'
export type { CompositeTypes, Database, Enums, Json, Tables, TablesInsert, TablesUpdate } from './runtime/types/database'
export * from './runtime/types/nuxt-galaxy'
export interface ModuleOptions {
  /**
   * Galaxy server URL
   * @default process.env.GALAXY_URL
   * @example 'http://localhost:9000/'
   * @type string
   * @docs https://bioblend.readthedocs.io/en/latest/api_docs/galaxy/all.html#bioblend.galaxy.GalaxyInstance
   */
  url: string

  /**
   * Galaxy API key
   * @default process.env.GALAXY_API_KEY
   * @example 'fakekey'
   * @type string
   * @docs https://bioblend.readthedocs.io/en/latest/api_docs/galaxy/all.html#bioblend.galaxy.GalaxyInstance
   */
  apiKey: string

  /**
   * Galaxy user email
   * @default process.env.GALAXY_EMAIL
   * @example 'email@example.com'
   * @type string
   * @docs https://bioblend.readthedocs.io/en/latest/api_docs/galaxy/all.html#bioblend.galaxy.GalaxyInstance
   */
  email: string

  /**
   * PostgreSQL connection string of the Supabase database. The server's
   * requests and the migrations plugin both connect with it. On a built
   * server, `NUXT_GALAXY_DRIZZLE_DATABASE_URL` overrides it at run time.
   * @default process.env.GALAXY_DRIZZLE_DATABASE_URL || 'postgresql://postgres:postgres@127.0.0.1:54322/postgres'
   * @example 'postgres://postgres:postgres@localhost:5432/postgres'
   * @type string
   */
  databaseUrl: string

  /**
   * Automatically run database migrations on server startup.
   * When enabled, the module will apply all pending migrations
   * before the server starts handling requests.
   *
   * For production, you may prefer running migrations manually via the CLI:
   *   npx nuxt-galaxy-migrate
   *
   * @default false
   * @type boolean
   */
  runMigrations: boolean

  /**
   * Force blob upload mode for dataset uploads.
   * When enabled, datasets are always uploaded as binary blobs directly to Galaxy
   * instead of using signed URLs (useful for Galaxy instances that cannot reach Supabase storage).
   * When undefined, the module auto-detects based on Supabase URL.
   * @default undefined
   * @type boolean | undefined
   */
  useBlobUpload?: boolean

  /**
   * Logging configuration for the module.
   * Uses evlog under the hood.
   */
  logs?: logOptions.LogOptions

  /**
   * The cache behind `GET /api/galaxy/workflows/:workflowId/revisions/:revision/description`
   * (ADR 0004, #87): tool definitions keyed by Galaxy URL, tool id and the
   * version Galaxy served. Galaxy treats a tool's version string as the
   * tool's identity, so the entry is immutable and never expires. The
   * revision itself is not cached — since #88 it is read from the stored
   * definition, which is a local query rather than a Galaxy round trip.
   *
   * The substrate is a Nitro storage mount rather than an in-process map,
   * because this package is distributed and a consumer running more than one
   * replica needs one cache behind all of them. `storage` is passed straight
   * to `nitro.storage` as the mount's options, so pointing it at Redis is
   * `{ driver: 'redis', url: '…' }`.
   */
  cache?: {
    /**
     * Whether anything is cached at all. Turning it off is the escape hatch:
     * there is no expiry and no runtime invalidation.
     * @default true
     * @type boolean
     */
    enabled?: boolean

    /**
     * Nitro storage mount options for the cache.
     * @default { driver: 'memory' }
     */
    storage?: Record<string, unknown>
  }

  /**
   * Sync lock TTL in seconds.
   * How long a sync lock remains valid before another worker can reclaim it.
   * A crashed holder leaves its lock for at most this long, and a sync can
   * never outlive its lease: setup refuses a `syncAnalysisTimeoutSeconds`
   * not below it (#238).
   * @default 420
   * @type number
   */
  syncLockTtlSeconds?: number

  /**
   * Maximum number of analyses to sync in one scheduled task batch.
   * @default 20
   * @type number
   */
  syncBatchSize?: number

  /**
   * How many analyses one batch page syncs at once (#239). Each runs in
   * its own fiber, with its own lock and time limits (#238). Galaxy copes
   * with many connections; 4 is enough. An integer of at least 1,
   * refused by setup otherwise.
   * @default 4
   * @type number
   */
  syncConcurrency?: number

  /**
   * Time limit on one Galaxy call the sync makes, in seconds (#238). The
   * sync builds its Galaxy layer with `syncCallTimeoutSeconds × 1000` as
   * blendtype's `callTimeoutMs`; request handlers keep a layer with no
   * timeout, since a limit for them is a separate decision. A call that
   * reaches the limit is interrupted — its HTTP request aborted — and
   * fails with the operation's own error.
   * @default 60
   * @type number
   */
  syncCallTimeoutSeconds?: number

  /**
   * Time limit on one analysis's sync, in seconds (#238). A sync that
   * reaches the limit is cut off, its lock released, the analysis counted
   * as a failed attempt, and a backoff saved. Must stay below
   * `syncLockTtlSeconds`, so a sync can never outlive its lease.
   * @default 300
   * @type number
   */
  syncAnalysisTimeoutSeconds?: number

  /**
   * Cap, in seconds, on the backoff a failed sync saves before its
   * analysis is due again (#240). Every failure backs off: the delay
   * starts at one tick of the sync schedule (30 s) and doubles with each
   * successive failure, capped here. The cap must stay at or above one
   * tick, and finite — refused by setup otherwise, since a smaller cap
   * would leave a failing analysis due on every tick. A successful sync
   * resets the backoff, and a Sync asked for from the analysis page is due
   * on the next tick whatever the backoff says (#237).
   * @default 600
   * @type number
   */
  syncBackoffMaxSeconds?: number

  /**
   * The safety net, in seconds (#311, ADR 0012): while the server's
   * **Galaxy events** connection is up, an unfinished analysis whose sync
   * succeeded is next read by the schedule this long after, rather than at
   * every 30 s tick. Events, the Sync requests each connect makes and the
   * completion follow-up bring it in sooner. When the connection is down,
   * off or not offered by Galaxy, the schedule reads every unfinished
   * analysis at every tick, as before events, and a drop brings the
   * analyses waiting on the safety net back at the next tick. A failing
   * analysis keeps its backoff either way. Must be finite and at least one
   * tick, refused by setup otherwise.
   * @default 300
   * @type number
   */
  syncSafetyNetSeconds?: number

  /**
   * Whether the sync is woken by **Galaxy events** (#309, ADR 0012). When
   * on, and Galaxy's `GET /api/configuration` reports
   * `enable_sse_updates: true` (Galaxy 26.1 and later), the server holds
   * one connection to Galaxy's event stream with the service account's
   * key, and a change to an analysis's history brings its sync forward.
   * The schedule keeps running either way. A built server takes
   * `NUXT_GALAXY_EVENTS_ENABLED=false` to turn it off without a rebuild.
   * @default true
   * @type boolean
   */
  galaxyEvents?: boolean
}

export default defineNuxtModule<ModuleOptions>({
  meta: {
    // Usually the npm package name of your module
    name: 'nuxt-galaxy',
    // The key in `nuxt.config` that holds your module options
    configKey: 'galaxy',
    // Compatibility constraints
    compatibility: {
      // Semver version of supported nuxt versions
      nuxt: '>=4.0.0',
    },
  },
  // Nuxt checks a `version` against the copy it loads, which is the app's
  // own when the app lists the module and this package's otherwise, and a
  // mismatch fails the build. So a range must hold both (#191).
  moduleDependencies: {
    // No sign-in redirect options: the pages they name are the UI layer's,
    // and Nuxt concatenates a dependency's array defaults with the app's, so
    // a public page set here is one no app could remove (ADR 0009, #162).
    '@nuxtjs/supabase': {
      version: '^2.0.3',
      defaults: {
        clientOptions: {
          db: {
            schema: 'galaxy',
          },
        },
      },
    },
    // The queries under `runtime/app/queries` are Pinia Colada query
    // options, so the module installs what runs them rather than relying on
    // the UI layer to. An app that lists either module itself gets it once.
    // The ranges are the `catalog:nuxt` ones package.json declares, and
    // `@pinia/nuxt`'s takes 1.x as well, on Pinia 4: nothing here imports
    // `pinia`, and Pinia Colada accepts 4 from 1.4.1, below the `catalog:vue`
    // floor.
    '@pinia/nuxt': {
      version: '^0.11.3 || ^1.0.0',
    },
    '@pinia/colada-nuxt': {
      version: '^1.0.1',
    },
  },
  // Default configuration options for your module, can also be a function returning those
  defaults: {
    url: process.env.GALAXY_URL || 'http://localhost:9000',
    apiKey: process.env.GALAXY_API_KEY || 'fakekey',
    email: process.env.GALAXY_EMAIL || 'admin@example.org',
    databaseUrl: process.env.GALAXY_DRIZZLE_DATABASE_URL || 'postgresql://postgres:postgres@127.0.0.1:54322/postgres',
    runMigrations: false,
    useBlobUpload: undefined,
    logs: {},
    cache: { enabled: true, storage: { driver: 'memory' } },
    syncLockTtlSeconds: 420,
    syncBatchSize: 20,
    syncConcurrency: 4,
    syncCallTimeoutSeconds: 60,
    syncAnalysisTimeoutSeconds: 300,
    syncBackoffMaxSeconds: 600,
    syncSafetyNetSeconds: 300,
    galaxyEvents: true,
  },

  // The function holding your module logic, it can be asynchronous
  async setup(moduleOptions, nuxt) {
    // We create the `experimental` object if it doesn't exist yet
    const resolver = createResolver(import.meta.url)

    const syncBatchSize = moduleOptions.syncBatchSize ?? 20
    const syncConcurrency = moduleOptions.syncConcurrency ?? 4
    const syncLockTtlSeconds = moduleOptions.syncLockTtlSeconds ?? 420
    const syncCallTimeoutSeconds = moduleOptions.syncCallTimeoutSeconds ?? 60
    const syncAnalysisTimeoutSeconds = moduleOptions.syncAnalysisTimeoutSeconds ?? 300
    const syncBackoffMaxSeconds = moduleOptions.syncBackoffMaxSeconds ?? 600
    const syncSafetyNetSeconds = moduleOptions.syncSafetyNetSeconds ?? 300

    if (!(syncBatchSize > 0))
      throw new Error('syncBatchSize must be positive')
    // The check is on the integer, not only the sign (#239): 2.5 syncs at
    // once is no number of fibers.
    if (!(Number.isInteger(syncConcurrency) && syncConcurrency >= 1))
      throw new Error('syncConcurrency must be an integer of at least 1')
    if (!(syncLockTtlSeconds > 0))
      throw new Error('syncLockTtlSeconds must be positive')
    // Effect reads a duration of zero or less as zero, so a non-positive
    // limit would fail every call — every analysis — at once (#238).
    if (!(syncCallTimeoutSeconds > 0))
      throw new Error('syncCallTimeoutSeconds must be positive')
    if (!(syncAnalysisTimeoutSeconds > 0))
      throw new Error('syncAnalysisTimeoutSeconds must be positive')
    // A sync that outlived its lease would release a lock another sync now
    // holds, so the timeout must stay under it (#238). The call timeout may
    // equal the analysis one: a call cut off by either fails the attempt
    // either way.
    if (!(syncAnalysisTimeoutSeconds < syncLockTtlSeconds))
      throw new Error('syncAnalysisTimeoutSeconds must be below syncLockTtlSeconds')
    if (!(syncCallTimeoutSeconds <= syncAnalysisTimeoutSeconds))
      throw new Error('syncCallTimeoutSeconds must not exceed syncAnalysisTimeoutSeconds')
    // One tick of the schedule is the cap's floor: a cap below it caps
    // nothing, and a failing analysis is due again on the very next tick —
    // the bug #240 fixes. A non-finite cap never caps the doubling, and
    // once the failures pile up the delay leaves `Date`'s range, throwing
    // inside the failure handler itself. The 30 is `SYNC_BACKOFF_BASE_MS`
    // in the sync, and the cron that registers the tick names it too:
    // change them together.
    if (!(Number.isFinite(syncBackoffMaxSeconds) && syncBackoffMaxSeconds >= 30))
      throw new Error('syncBackoffMaxSeconds must be finite and at least one tick of the sync schedule (30 s)')
    // A safety net shorter than the tick slows nothing. One that is not a
    // number, or so long that now plus it leaves `Date`'s range (1e13 s
    // does), makes a successful sync's own write throw while events flow,
    // so every connected sync would fail and back off (#311). A day is far
    // past any useful net and well inside the range; the task names it
    // `SYNC_SAFETY_NET_MAX_SECONDS`. The same 30 as above.
    if (!(syncSafetyNetSeconds >= 30 && syncSafetyNetSeconds <= 86_400))
      throw new Error('syncSafetyNetSeconds must be between one tick of the sync schedule (30 s) and one day (86400 s)')

    const _resolvedLogs = logOptions.resolveLogOptions(nuxt.options.dev, moduleOptions.logs)

    // The description endpoint's cache (#87). Mounted whatever the setting,
    // so that turning the cache off and on again is a runtime-config change
    // rather than a different Nitro build; `enabled` is what the endpoint
    // reads, and a disabled cache never touches the mount.
    const cacheEnabled = moduleOptions.cache?.enabled ?? true
    const cacheStorage = moduleOptions.cache?.storage ?? { driver: 'memory' }

    await installModule('evlog/nuxt', {
      enabled: _resolvedLogs.enabled,
      env: { service: _resolvedLogs.service },
      minLevel: _resolvedLogs.minLevel,
      pretty: _resolvedLogs.pretty,
      console: _resolvedLogs.console,
      redact: _resolvedLogs.redact,
    })

    // The database types `@nuxtjs/supabase` types its client with. No
    // extension: it resolves the path with Nuxt's extensions, which finds
    // `database.ts` in `src` and the `database.js` the build ships in its
    // place, next to its `.d.ts`. Naming the `.ts` left every app on the
    // packed module with `Database = unknown`, and a warning on each build:
    // "Database types configured at ... but file not found" (#193).
    nuxt.options.supabase = defu(nuxt.options.supabase || {}, {
      types: resolver.resolve('./runtime/types/database'),
    })

    // public runtime
    // Leftmost arguments have more priority when assigning defaults.
    const runtimeConfig = nuxt.options.runtimeConfig
    nuxt.options.runtimeConfig.public.galaxy = defu(
      runtimeConfig.public.galaxy || {},
      { url: moduleOptions.url, useBlobUpload: moduleOptions.useBlobUpload },
    ) as typeof nuxt.options.runtimeConfig.public.galaxy

    // Add supabase URL to public runtime config for server-side detection
    nuxt.options.runtimeConfig.public.supabaseUrl = runtimeConfig.public.supabaseUrl || process.env.SUPABASE_URL || ''

    // Private runtime

    // Leftmost arguments have more priority when assigning defaults.
    nuxt.options.runtimeConfig.galaxy = defu(
      runtimeConfig.galaxy || {},
      {
        apiKey: moduleOptions.apiKey,
        email: moduleOptions.email,
        drizzle: {
          databaseUrl: moduleOptions.databaseUrl,
        },
        logs: _resolvedLogs,
        cache: { enabled: cacheEnabled },
        sync: {
          lockTtlSeconds: syncLockTtlSeconds,
          batchSize: syncBatchSize,
          concurrency: syncConcurrency,
          callTimeoutSeconds: syncCallTimeoutSeconds,
          analysisTimeoutSeconds: syncAnalysisTimeoutSeconds,
          backoffMaxSeconds: syncBackoffMaxSeconds,
          safetyNetSeconds: syncSafetyNetSeconds,
        },
        events: { enabled: moduleOptions.galaxyEvents ?? true },
      },
    ) as typeof nuxt.options.runtimeConfig.galaxy

    // Make sure url and key are set
    if (!nuxt.options.runtimeConfig.public.galaxy.url) {
      log.warn('Missing galaxy url, set it either in `nuxt.config.js` or via env variable')
    }
    if (!nuxt.options.runtimeConfig.galaxy.apiKey) {
      log.warn('Missing galaxy api key, set it either in `nuxt.config.js` or via env variable')
    }
    if (!nuxt.options.runtimeConfig.galaxy.email) {
      log.warn('Missing galaxy email, set it either in `nuxt.config.js` or via env variable')
    }
    if (!nuxt.options.runtimeConfig.galaxy.drizzle.databaseUrl) {
      log.warn('Missing galaxy database url, set it either in `nuxt.config.js` or via env variable')
    }

    // From the runtime directory

    const composables = [
      { name: 'useUserRole', path: './runtime/app/composables/useUserRole' },
      { name: 'useErrorStatus', path: './runtime/app/composables/useErrorStatus' },
      { name: 'useErrorMessage', path: './runtime/app/composables/useErrorMessage' },
      { name: 'useGalaxyHint', path: './runtime/app/composables/galaxy/useGalaxyHint' },
      // one composable for a workflow revision and its tools (#87); it
      // replaced `useGalaxyTool` and `useGalaxyWorkflow`, which used raw
      // `$fetch` and so deduplicated nothing
      { name: 'useGalaxyWorkflowDescription', path: './runtime/app/composables/galaxy/useGalaxyWorkflowDescription' },
      { name: 'describeUnavailableTool', path: './runtime/app/composables/galaxy/useGalaxyWorkflowDescription' },
      { name: 'describeUnconnectedDatasetInputs', path: './runtime/app/composables/galaxy/useGalaxyWorkflowDescription' },
      // Galaxy's own naming of an input step, which the graph labels a node
      // with and `describedInputsOf` labels the datamap with (#89). Shared so
      // that the two cannot disagree about what a step is called; registered
      // here because the graph reads it from a layer that cannot import
      // `runtime/shared/` by path.
      { name: 'inputStepLabel', path: './runtime/shared/stepLabel' },
      { name: 'isInputStep', path: './runtime/shared/stepLabel' },
      // The word the Unknown workflow travels under, which the usage
      // endpoints parse and a UI's usage pages compare a selection against
      // (#169); registered for the same reason.
      { name: 'UNKNOWN_WORKFLOW_SELECTION', path: './runtime/shared/unknownWorkflow' },
      // Parameter encoding and decoding, one format tested as a round trip
      // (#163): what an analysis is started with and what copying one, or
      // its jobs panel, reads back. `isParameterGroupValue` tells a group's
      // bag from a scalar; the rest stay unregistered. The widgets read the
      // bag through `parameterGroupValue` in `runtime/app/utils` (#166).
      { name: 'useGalaxyEncodeParameters', path: './runtime/app/composables/galaxy/useGalaxyEncodeParameters' },
      { name: 'useGalaxyDecodeParameters', path: './runtime/app/composables/galaxy/useGalaxyDecodeParameters' },
      { name: 'isParameterGroupValue', path: './runtime/app/composables/galaxy/parameterValue' },
      // Starting an analysis (#163): the request, its encoding and the
      // description of a refused start. The rules for what may be sent and
      // the gate that refuses it first are in `runtime/app/utils/startAnalysis`.
      { name: 'useStartAnalysis', path: './runtime/app/composables/useStartAnalysis' },
      { name: 'useUploadFileToStorage', path: './runtime/app/composables/useUploadFileToStorage' },
      { name: 'useDiskUsage', path: './runtime/app/composables/useDiskUsage' },
      { name: 'useSupabaseRealtime', path: './runtime/app/composables/useSupabaseRealtime' },
      { name: 'useDatasetSignedUrl', path: './runtime/app/composables/useDatasetSignedUrl' },
      { name: 'useParse', path: './runtime/app/composables/parser/useParse' },
      { name: 'useParseCsv', path: './runtime/app/composables/parser/useParseCsv' },
      { name: 'useParseTsv', path: './runtime/app/composables/parser/useParseTsv' },
      // The results view that applies to a workflow (ADR 0003), looked up in
      // the registry `setupResultsViews` builds below.
      { name: 'useResultsView', path: './runtime/app/composables/useResultsView' },

    ]

    for (const composable of composables) {
      addImports({
        name: composable.name, // name of the composable to be used
        as: composable.name,
        from: resolver.resolve(composable.path), // path of composable
      })
    }

    // Lets a failed query's `Error` through the payload (#302, see `reduceError`).
    addPlugin(resolver.resolve('./runtime/app/plugins/errorPayload'))
    // Logs a query that fails while a page renders on the server, onto the
    // page request's wide event (#316, see the plugin).
    addPlugin({ src: resolver.resolve('./runtime/app/plugins/ssrQueryErrors.server'), mode: 'server' })

    // Query imports from pinia-colada
    addImportsDir(resolver.resolve('./runtime/app/queries'))

    // addImportsDir(resolver.resolve('./runtime/app/composables'))
    // addImportsDir(resolver.resolve('./runtime/app/composables/galaxy'))
    addImportsDir(resolver.resolve('./runtime/app/utils'))

    // Results views (ADR 0003): every layer's `app/workflows/` is scanned
    // into the registry the results page imports. They are here, not in the
    // UI layer that hosts that page, so that an app's views outlive a swap of
    // that layer (ADR 0009). A view needs an import for its props type, since
    // Vue resolves a `defineProps` type only through an import in the file.
    // The alias is an absolute path into this module, so it resolves in any
    // app that installs it, even one that reaches `nuxt-galaxy` only through
    // a layer under a strict pnpm install, where the bare package name does
    // not resolve from the app's own files (the gap #160 hit for the bins).
    await setupResultsViews(nuxt)
    nuxt.options.alias['#nuxt-galaxy'] = resolver.resolve('./runtime/types/nuxt-galaxy')

    addServerImportsDir(resolver.resolve('./runtime/server/utils'))
    addServerImportsDir(resolver.resolve('./runtime/server/db'))
    // Nitro tasks
    nuxt.options.nitro = defu(nuxt.options.nitro || {}, {
      storage: { [GALAXY_CACHE_MOUNT]: cacheStorage },
      experimental: { tasks: true },
      // The tick is the saved backoff's base (#240): a failed sync waits
      // one tick, then double that, and so on. Change it together with
      // `SYNC_BACKOFF_BASE_MS` in `runtime/server/utils/grizzle/sync/analysis.ts`.
      scheduledTasks: { '*/30 * * * * *': ['galaxy:sync-analyses'] },
      tasks: {
        'galaxy:sync-analyses': {
          handler: resolver.resolve('./runtime/server/tasks/galaxy/sync-analyses'),
          description: 'Sync pending Galaxy analyses to Supabase',
        },
      },
    })

    // Galaxy
    // Who may call the proxies below (#99): `galaxyAccess.ts` holds each
    // route's level and answers `admin` for one it has never heard of.
    addServerHandler({
      handler: resolver.resolve('./runtime/server/middleware/galaxyGuard'),
      middleware: true,
    })
    addServerHandler({
      route: '/api/galaxy/instance',
      handler: resolver.resolve('./runtime/server/api/galaxy/instance.get'),

    })
    addServerHandler({
      route: '/api/galaxy/health',
      handler: resolver.resolve('./runtime/server/api/galaxy/health.get'),
      method: 'get',
    })
    addServerHandler({
      route: '/api/galaxy/histories',
      handler: resolver.resolve('./runtime/server/api/galaxy/histories.get'),
      method: 'get',
    })
    addServerHandler({
      route: '/api/galaxy/workflows',
      handler: resolver.resolve('./runtime/server/api/galaxy/workflows.get'),
      method: 'get',
    })

    addServerHandler({
      route: '/api/probe',
      handler: resolver.resolve('./runtime/server/api/probe.get'),
      method: 'get',
    })
    // workflows
    addServerHandler({
      route: '/api/galaxy/workflows/:workflowId/versions',
      handler: resolver.resolve('./runtime/server/api/galaxy/workflows/[workflowId]/versions.get'),
      method: 'get',
    })
    // the tool check of one revision, for the publish dialog (#75)
    addServerHandler({
      route: '/api/galaxy/workflows/:workflowId/revisions/:revision/tools',
      handler: resolver.resolve('./runtime/server/api/galaxy/workflows/[workflowId]/revisions/[revision]/tools.get'),
      method: 'get',
    })
    // one revision described in one call — steps, inputs, tool definitions
    // and the tools that are unusable — for the invoke form and the analysis
    // panel (#87)
    addServerHandler({
      route: '/api/galaxy/workflows/:workflowId/revisions/:revision/description',
      handler: resolver.resolve('./runtime/server/api/galaxy/workflows/[workflowId]/revisions/[revision]/description.get'),
      method: 'get',
    })

    // db
    addServerHandler({
      route: '/api/db/analyses',
      handler: resolver.resolve('./runtime/server/api/db/analyses.post'),
      method: 'post',
    })

    addServerHandler({
      route: '/api/db/analyses/monitoring',
      handler: resolver.resolve('./runtime/server/api/db/analyses/monitoring.get'),
      method: 'get',
    })

    addServerHandler({
      route: '/api/db/analyses/monitoring/admin',
      handler: resolver.resolve('./runtime/server/api/db/analyses/monitoring/admin.get'),
      method: 'get',
    })

    addServerHandler({
      route: '/api/db/analyses/:analysisId',
      handler: resolver.resolve('./runtime/server/api/db/analyses/[analysisId].delete'),
      method: 'delete',
    })

    addServerHandler({
      route: '/api/db/analyses/:id/sync',
      handler: resolver.resolve('./runtime/server/api/db/analyses/[id]/sync.post'),
      method: 'post',
    })

    addServerHandler({
      route: '/api/db/workflows',
      handler: resolver.resolve('./runtime/server/api/db/workflows.post'),
      method: 'post',
    })
    // one version row (ADR 0004): retire it or make it active again (#71),
    // or delete it while no analysis references it (#72)
    addServerHandler({
      route: '/api/db/workflows/:workflowId',
      handler: resolver.resolve('./runtime/server/api/db/workflows/[workflowId].patch'),
      method: 'patch',
    })
    addServerHandler({
      route: '/api/db/workflows/:workflowId',
      handler: resolver.resolve('./runtime/server/api/db/workflows/[workflowId].delete'),
      method: 'delete',
    })
    // the state of one version, read live from Galaxy for the admin page (#76)
    addServerHandler({
      route: '/api/db/workflows/:workflowId/state',
      handler: resolver.resolve('./runtime/server/api/db/workflows/[workflowId]/state.get'),
      method: 'get',
    })

    /*********************/
    // Add server plugin
    /*********************/
    addServerPlugin(resolver.resolve('./runtime/server/plugins/galaxy.server'))
    addServerPlugin(resolver.resolve('./runtime/server/plugins/evlog.server'))
    // The graceful shutdown of the scheduled tasks' runs (#238)
    addServerPlugin(resolver.resolve('./runtime/server/plugins/syncShutdown.server'))
    // The Galaxy events connection, which wakes the sync (#309)
    addServerPlugin(resolver.resolve('./runtime/server/plugins/galaxyEvents.server'))

    // Optionally run database migrations on server startup
    if (moduleOptions.runMigrations) {
      addServerPlugin(resolver.resolve('./runtime/server/plugins/migrations.server'))
      log.info('Database migrations will run on server startup')
    }
  },
})

declare module '@nuxt/schema' {
  interface PublicRuntimeConfig {
    galaxy: {
      url: string
      useBlobUpload?: boolean
    }
  }
  interface RuntimeConfig {
    galaxy: {
      apiKey: string
      email: string
      drizzle: {
        databaseUrl: string
      }
      logs: logOptions.ResolvedLogOptions
      cache: {
        enabled: boolean
      }
      sync: {
        lockTtlSeconds: number
        batchSize: number
        concurrency: number
        callTimeoutSeconds: number
        analysisTimeoutSeconds: number
        backoffMaxSeconds: number
        safetyNetSeconds: number
      }
      events: {
        enabled: boolean
      }
    }
  }
}
