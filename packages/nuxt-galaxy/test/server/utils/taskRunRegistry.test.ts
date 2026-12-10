import { afterEach, describe, expect, it, vi } from 'vitest'

// `interruptTaskRuns` closes the holder for good, so every test needs a
// fresh copy of the module: a static import would pin the first one.
async function loadRegistry() {
  vi.resetModules()
  return await import('../../../src/runtime/server/utils/taskRunRegistry')
}

describe('taskRunRegistry', () => {
  it('aborts the controller of every registered run and waits for their completions', async () => {
    const { registerTaskRun, interruptTaskRuns } = await loadRegistry()
    const controller = new AbortController()
    let completed = false
    const completion = new Promise<void>((resolve) => {
      controller.signal.addEventListener('abort', () => {
        // a real run unwinds and settles its completion
        setTimeout(resolve, 5)
      })
    }).then(() => {
      completed = true
    })
    const unregister = registerTaskRun(controller, completion)
    expect(unregister).toBeTypeOf('function')

    await interruptTaskRuns(1000)

    expect(controller.signal.aborted).toBe(true)
    expect(completed).toBe(true)
  })

  it('refuses a registration once the server is closing', async () => {
    const { registerTaskRun, interruptTaskRuns } = await loadRegistry()
    await interruptTaskRuns(1000)

    const controller = new AbortController()
    expect(registerTaskRun(controller, Promise.resolve())).toBeNull()
  })

  describe('a scheduled wake-up (#308)', () => {
    afterEach(() => {
      vi.useRealTimers()
    })

    it('wakes once its delay has passed', async () => {
      vi.useFakeTimers()
      const { scheduleTaskWake } = await loadRegistry()
      const wake = vi.fn()

      expect(scheduleTaskWake(5000, wake)).toBe(true)
      vi.advanceTimersByTime(4999)
      expect(wake).not.toHaveBeenCalled()
      vi.advanceTimersByTime(1)
      expect(wake).toHaveBeenCalledOnce()
    })

    it('waits for the runs in flight when it is due, so it is not folded into one', async () => {
      // Nitro hands a wake-up landing mid-run the run in flight, whose page
      // query was read before the follow-up was due.
      vi.useFakeTimers()
      const { registerTaskRun, scheduleTaskWake } = await loadRegistry()
      let settle!: () => void
      const completion = new Promise<void>((resolve) => {
        settle = resolve
      })
      const unregister = registerTaskRun(new AbortController(), completion)!
      const wake = vi.fn()

      scheduleTaskWake(5000, wake)
      await vi.advanceTimersByTimeAsync(10_000)
      expect(wake).not.toHaveBeenCalled()

      settle()
      unregister()
      await vi.advanceTimersByTimeAsync(0)
      expect(wake).toHaveBeenCalledOnce()
    })

    it('is cancelled when the server closes before it is due', async () => {
      vi.useFakeTimers()
      const { scheduleTaskWake, interruptTaskRuns } = await loadRegistry()
      const wake = vi.fn()
      scheduleTaskWake(5000, wake)

      await interruptTaskRuns(1000)
      // The close clears the timer itself, not only its effect (R4 of the
      // !298 first review): once the close's own cap has run out, no timer
      // is left.
      vi.advanceTimersByTime(1000)
      expect(vi.getTimerCount()).toBe(0)
      vi.advanceTimersByTime(10_000)

      // A run woken after the close would only be refused.
      expect(wake).not.toHaveBeenCalled()
    })

    it('does not wake when the server closes while it waits for a run in flight', async () => {
      // R5 of the !298 first review: the wake-up fell due mid-run and waits
      // on it, then the close interrupts that run.
      vi.useFakeTimers()
      const { registerTaskRun, scheduleTaskWake, interruptTaskRuns } = await loadRegistry()
      const controller = new AbortController()
      let unregister!: () => void
      const completion = new Promise<void>((resolve) => {
        controller.signal.addEventListener('abort', () => {
          unregister()
          resolve()
        })
      })
      unregister = registerTaskRun(controller, completion)!
      const wake = vi.fn()

      scheduleTaskWake(5000, wake)
      await vi.advanceTimersByTimeAsync(10_000)
      expect(wake).not.toHaveBeenCalled()

      await interruptTaskRuns(1000)
      await vi.advanceTimersByTimeAsync(10_000)

      expect(wake).not.toHaveBeenCalled()
    })

    it('is refused once the server is closing', async () => {
      vi.useFakeTimers()
      const { scheduleTaskWake, interruptTaskRuns } = await loadRegistry()
      await interruptTaskRuns(1000)
      const wake = vi.fn()

      expect(scheduleTaskWake(5000, wake)).toBe(false)
      vi.advanceTimersByTime(10_000)
      expect(wake).not.toHaveBeenCalled()
    })
  })

  it('does not wait for a run that never settles, only up to its cap', async () => {
    const { registerTaskRun, interruptTaskRuns } = await loadRegistry()
    registerTaskRun(new AbortController(), new Promise(() => {}))

    const before = Date.now()
    await interruptTaskRuns(25)
    const waited = Date.now() - before

    expect(waited).toBeGreaterThanOrEqual(20)
    expect(waited).toBeLessThan(500)
  })

  it('aborts nothing once a run has unregistered itself', async () => {
    const { registerTaskRun, interruptTaskRuns } = await loadRegistry()
    const controller = new AbortController()
    const unregister = registerTaskRun(controller, Promise.resolve())
    unregister!()

    await interruptTaskRuns(1000)

    expect(controller.signal.aborted).toBe(false)
  })
})
