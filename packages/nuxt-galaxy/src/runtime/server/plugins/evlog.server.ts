import { useRuntimeConfig } from '#imports'
import { defineNitroPlugin } from 'nitropack/runtime'
import { initEvlogFileDrain, registerEvlogFsDrain } from '../utils/evlog-drain'

export default defineNitroPlugin(async (nitroApp) => {
  const file = useRuntimeConfig().galaxy?.logs?.file

  registerEvlogFsDrain(nitroApp, file)

  if (!file)
    return

  // evlog's own Nitro plugin calls initLogger() without a drain once its
  // async config resolution settles, and Nitro runs plugins without awaiting
  // them — so evlog's call lands after this plugin's and clears the drain
  // set here. Request loggers keep draining through the evlog:drain hook
  // registered above, but a standalone logger (the sync task's) drains only
  // through initLogger's global drain and would lose every event. A timer
  // macrotask runs after every pending microtask, and evlog's config
  // resolution in a bundled app is microtask-only (the build-time-inlined
  // `__EVLOG_CONFIG__`), so this lands after evlog's call whatever the
  // registration order.
  await new Promise(resolve => setTimeout(resolve, 0))

  initEvlogFileDrain(file)
})
