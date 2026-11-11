import type { DrainFn } from 'evlog'
import { useRuntimeConfig } from '#imports'
import { drainPlugin, initLogger } from 'evlog'

/**
 * evlog's file-config slot: the plugin generated from `evlog.config.ts` fills
 * it with the file's default export (or `undefined` when there is none), and
 * evlog's own Nitro plugin reads it through `withEvlogFileConfig`, whose
 * `evlogFileConfigPlugins()` carries the config's `drain`, `enrich` and
 * `keep` into the `initLogger` call. Putting the file drain here therefore
 * makes evlog's own call — the last one, applying the fully merged config —
 * wire it, instead of a second `initLogger` from this module: that one would
 * reset every setting it does not pass, `evlog.config.ts`'s plugins and
 * `sampling`/`silent`/`stringify`/`dev` included, since `initLogger` assigns
 * each field unconditionally. The slot key and the extraction are evlog
 * internals; the catalog pins evlog to the exact version they hold for, and
 * the follow-up this MR asks for — an upstream issue against evlog, a public
 * channel for a module-contributed drain — would replace this.
 */
const EVLOG_FILE_CONFIG_SLOT = 'evlog.config.file'

/** The plugin name the file drain rides under; the runner de-dupes by name. */
const FILE_DRAIN_PLUGIN_NAME = 'nuxt-galaxy-file'

/**
 * Adds the file drain to evlog's file-config slot as a named plugin, so
 * evlog's own `initLogger` call carries it for request events and standalone
 * ones alike — the plugin runner drains both. An `evlog.config.ts` that
 * declares its own `drain` keeps it: both drains receive every event, the
 * multi-sink behaviour `main`'s request-side hook had, and the rest of the
 * config is preserved.
 */
export function injectEvlogFileDrain(drain: DrainFn): void {
  const slot = Symbol.for(EVLOG_FILE_CONFIG_SLOT)
  const owner = globalThis as typeof globalThis & Record<symbol, unknown>
  const existing = owner[slot] as { plugins?: Array<{ name?: string }> } | undefined
  const plugins = existing?.plugins?.filter(plugin => plugin?.name !== FILE_DRAIN_PLUGIN_NAME) ?? []
  owner[slot] = { ...existing, plugins: [...plugins, drainPlugin(FILE_DRAIN_PLUGIN_NAME, drain)] }
}

/**
 * Applies the file drain through `initLogger`, for the window before evlog's
 * own plugin settles: its `initLogger` lands only as a microtask after
 * Nitro's un-awaited plugin loop, and a standalone logger — the migrations
 * plugin's startup warning — emits during that loop, reaching only
 * `initLogger`'s global drain. The call passes the module options' settings
 * and transiently resets what evlog's later call re-applies, which is the
 * standing behaviour on `main` before the fix, narrowed to the start-up
 * window.
 */
export function initEvlogFileDrain(drain: DrainFn): void {
  const evlogConfig = (useRuntimeConfig().evlog ?? {}) as Record<string, any>
  initLogger({
    enabled: evlogConfig.enabled ?? true,
    env: evlogConfig.env,
    pretty: evlogConfig.pretty,
    minLevel: evlogConfig.minLevel,
    redact: evlogConfig.redact,
    drain,
  })
}
