import { describe, expect, it, vi } from 'vitest'

// A Nitro build would pass the plugin through `defineNitroPlugin`; an
// identity here hands the plugin function back, so the tests can call it
// the way Nitro does.
vi.mock('nitropack/runtime', () => ({
  defineNitroPlugin: (plugin: unknown) => plugin,
}))

/**
 * The plugin and the run holder on fresh modules: the close the tests run
 * marks the holder closing for good, and a fresh instance keeps that from
 * reaching a test that runs after it.
 */
async function loadPlugin() {
  vi.resetModules()
  const [{ default: plugin }, { registerTaskRun }] = await Promise.all([
    import('../../../src/runtime/server/plugins/syncShutdown.server'),
    import('../../../src/runtime/server/utils/taskRunRegistry'),
  ])
  return { plugin, registerTaskRun }
}

/** Installs the plugin on a Nitro stand-in and answers its `close` hook. */
async function installCloseHook() {
  const { plugin, registerTaskRun } = await loadPlugin()
  const hook = vi.fn()
  ;(plugin as unknown as (nitroApp: unknown) => void)({ hooks: { hook } })
  expect(hook).toHaveBeenCalledWith('close', expect.any(Function))
  const close = hook.mock.calls[0]![1] as () => Promise<void>
  return { close, registerTaskRun }
}

describe('the syncShutdown plugin', () => {
  it('interrupts the live runs and waits for them to finish when Nitro closes', async () => {
    const { close, registerTaskRun } = await installCloseHook()

    // A live run: aborted by the close, its completion settled only once
    // the run has fully unwound — every finalizer ran, a held sync lock
    // released on the way — which is what the holder waits on.
    const controller = new AbortController()
    let finished!: () => void
    const completion = new Promise<void>((resolve) => {
      finished = resolve
    })
    let settled = false
    void completion.then(() => {
      settled = true
    })
    expect(registerTaskRun(controller, completion)).not.toBeNull()

    const closing = close()

    // The close asked the run to stop at once …
    expect(controller.signal.aborted).toBe(true)
    // … but has not returned while the run's completion is unsettled: a
    // close that went on could let the process go away before the run's
    // finalizers, and leave its lock to expire on its lease.
    expect(settled).toBe(false)

    // The run finished unwinding, and only then did the close return.
    finished()
    await closing
    expect(settled).toBe(true)
  })

  it('gives up waiting after ten seconds, leaving the run to the lease its lock expires on', async () => {
    vi.useFakeTimers()
    try {
      const { close, registerTaskRun } = await installCloseHook()

      // A run that never settles: one hung on what the interrupt cannot
      // reach, the uninterruptible lock acquire among them (#254).
      const controller = new AbortController()
      expect(registerTaskRun(controller, new Promise<never>(() => {}))).not.toBeNull()

      const closing = close()
      expect(controller.signal.aborted).toBe(true)
      let returned = false
      void closing.then(() => {
        returned = true
      })

      // Ten seconds less a millisecond: still waiting …
      await vi.advanceTimersByTimeAsync(9_999)
      expect(returned).toBe(false)
      // … and at ten the close gives up, as its cap says it may, rather
      // than holding the process for a run that will not answer.
      await vi.advanceTimersByTimeAsync(1)
      await closing
      expect(returned).toBe(true)
    }
    finally {
      vi.useRealTimers()
    }
  })
})
