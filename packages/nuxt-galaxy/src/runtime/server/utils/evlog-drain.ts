import type { DrainFn } from 'evlog'
import { useRuntimeConfig } from '#imports'
import { initLogger } from 'evlog'

/**
 * Sets the file drain as evlog's global drain, through `initLogger` with the
 * module options' settings, and nothing else: an app's `evlog.config.ts`
 * applies only from evlog's own Nitro plugin's `initLogger` call, once its
 * config resolves, so an event emitted before that reaches this drain alone.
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
