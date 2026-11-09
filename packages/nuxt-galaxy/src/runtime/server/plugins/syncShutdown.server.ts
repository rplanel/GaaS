import { defineNitroPlugin } from 'nitropack/runtime'
import { interruptTaskRuns } from '../utils/taskRunRegistry'

/**
 * Interrupts the scheduled tasks' runs when Nitro closes (#238), so the
 * process cannot go away under a sync holding a lock. The cap is 10 s: a
 * run that does not finish by then is left to the lease its lock expires
 * on, whose token-based release deletes nothing it does not own.
 */
export default defineNitroPlugin((nitroApp) => {
  nitroApp.hooks.hook('close', async () => {
    await interruptTaskRuns(10_000)
  })
})
