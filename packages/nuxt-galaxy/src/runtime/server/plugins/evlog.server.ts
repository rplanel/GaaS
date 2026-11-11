import { useRuntimeConfig } from '#imports'
import { createFsDrain } from 'evlog/fs'
import { defineNitroPlugin } from 'nitropack/runtime'
import { initEvlogFileDrain, injectEvlogFileDrain } from '../utils/evlog-drain'

export default defineNitroPlugin(() => {
  const file = useRuntimeConfig().galaxy?.logs?.file
  if (!file)
    return

  const drain = createFsDrain(file)

  // evlog's own Nitro plugin calls initLogger() without a drain once its
  // async config resolution settles — a microtask after this un-awaited
  // plugin loop — and `initLogger` assigns `state.drain` unconditionally, so
  // evlog's call lands last and clears the drain any synchronous call set. A
  // standalone logger (the sync task's) drains only through that global
  // state. The fs drain therefore goes into evlog's file-config slot, which
  // evlog's plugin reads and carries into its own initLogger through
  // `evlogFileConfigPlugins()`: one initLogger call in total, the fully
  // merged config applied with the drain in it, and the app's own
  // `evlog.config.ts` settings untouched. The request-side `evlog:drain`
  // hook is gone with it: the runner drains request events too, and both
  // paths firing would write each request event to the file twice.
  injectEvlogFileDrain(drain)

  // evlog's call lands only after the plugin loop, so this immediate call
  // covers the standalone loggers that emit during it — the migrations
  // plugin's startup warning. It is the same partial initLogger `main` had;
  // evlog's later call re-applies the full config over it.
  initEvlogFileDrain(drain)
})
