import type { DrainFn } from 'evlog'
import { useRuntimeConfig } from '#imports'
import { initLogger } from 'evlog'

/**
 * Sets the file drain as evlog's global drain, through `initLogger` with the
 * module options' settings. `initLogger` assigns every field it is given, so
 * until evlog's own Nitro plugin re-applies the merged config, the settings
 * this call does not pass are reset.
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
