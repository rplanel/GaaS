import { useRuntimeConfig } from '#imports'
import { createFsDrain } from 'evlog/fs'
import { defineNitroPlugin } from 'nitropack/runtime'
import { initEvlogFileDrain } from '../utils/evlog-drain'

export default defineNitroPlugin((nitroApp) => {
  const file = useRuntimeConfig().galaxy?.logs?.file
  if (!file)
    return

  const drain = createFsDrain(file)

  // Standalone loggers (the sync task's, the migrations plugin's start-up
  // warning) drain only through initLogger's global drain. evlog's own Nitro
  // plugin calls initLogger again once its async config resolution settles,
  // and since evlog 2.36.0 it carries the drain already set into that call
  // (https://github.com/evloghq/evlog/issues/1033), so setting it here, synchronously, covers both the
  // plugin loop and everything after it.
  initEvlogFileDrain(drain)

  // Request events never reach the global drain: evlog's Nitro plugin defers
  // their drain and runs it through the `evlog:drain` hook (and the plugins of
  // the app's `evlog.config.ts`). The same drain serves both paths, so each
  // event is written to the file once.
  nitroApp.hooks.hook('evlog:drain', drain)
})
