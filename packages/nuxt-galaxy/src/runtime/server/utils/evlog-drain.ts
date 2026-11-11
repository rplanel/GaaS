import type { ResolvedLogFileOptions } from '../../../log-options'
import { useRuntimeConfig } from '#imports'
import { initLogger } from 'evlog'
import { createFsDrain } from 'evlog/fs'

export interface EvlogDrainNitroApp {
  hooks: {
    hook: (name: 'evlog:drain', handler: (ctx: any) => void | Promise<void>) => void
  }
}

export function registerEvlogFsDrain(nitroApp: EvlogDrainNitroApp, fileOptions: ResolvedLogFileOptions | false): void {
  if (!fileOptions)
    return
  nitroApp.hooks.hook('evlog:drain', createFsDrain({
    dir: fileOptions.dir,
    maxFiles: fileOptions.maxFiles,
    pretty: fileOptions.pretty,
  }))
}

/**
 * Applies the file drain through `initLogger`, the global drain a standalone
 * logger's wide event reaches — request loggers drain through the
 * `evlog:drain` hook instead, so this matters only for loggers created
 * outside a request, such as the sync task's. `file` is the resolved
 * `galaxy.logs.file`; `false` means file logging is off and nothing is
 * applied.
 *
 * evlog's own Nitro plugin also calls `initLogger` — without a drain, once
 * its async config resolution settles — and Nitro runs plugins without
 * awaiting them, so evlog's call can land after this one and clear the drain
 * (`initLogger` assigns `state.drain = config.drain` unconditionally). A
 * caller that must survive that race applies this once evlog's plugin has
 * settled: in a bundled app its config resolution is microtask-only (the
 * build-time-inlined `__EVLOG_CONFIG__`), so a timer macrotask runs after
 * it.
 */
export function initEvlogFileDrain(file: ResolvedLogFileOptions | false | undefined): boolean {
  if (!file)
    return false
  const evlogConfig = (useRuntimeConfig().evlog ?? {}) as Record<string, any>
  initLogger({
    enabled: evlogConfig.enabled ?? true,
    env: evlogConfig.env,
    pretty: evlogConfig.pretty,
    minLevel: evlogConfig.minLevel,
    redact: evlogConfig.redact,
    drain: createFsDrain(file),
  })
  return true
}
