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

    it('waits for a run that started while it waited, too', async () => {
      // R11 of the !298 second review: the wake-up waits on one run, and
      // another registers before that one settles.
      vi.useFakeTimers()
      const { registerTaskRun, scheduleTaskWake } = await loadRegistry()
      let settleFirst!: () => void
      const unregisterFirst = registerTaskRun(new AbortController(), new Promise<void>((resolve) => {
        settleFirst = resolve
      }))!
      const wake = vi.fn()

      scheduleTaskWake(5000, wake)
      await vi.advanceTimersByTimeAsync(10_000)
      let settleSecond!: () => void
      const unregisterSecond = registerTaskRun(new AbortController(), new Promise<void>((resolve) => {
        settleSecond = resolve
      }))!

      unregisterFirst()
      settleFirst()
      await vi.advanceTimersByTimeAsync(0)
      expect(wake).not.toHaveBeenCalled()

      unregisterSecond()
      settleSecond()
      await vi.advanceTimersByTimeAsync(0)
      expect(wake).toHaveBeenCalledOnce()
    })

    it('fires two wake-ups due together one after the other, each once the run the first started has settled', async () => {
      // R10 of the !298 second review: both fall due during one run. Nitro
      // starts the run a wake-up asks for only after `runTask` has
      // returned, so until that run settles the wake-up itself is the run
      // in flight.
      vi.useFakeTimers()
      const { registerTaskRun, scheduleTaskWake } = await loadRegistry()
      let settleRun!: () => void
      const unregisterRun = registerTaskRun(new AbortController(), new Promise<void>((resolve) => {
        settleRun = resolve
      }))!
      let settleWoken!: () => void
      const first = vi.fn(() => new Promise<void>((resolve) => {
        settleWoken = resolve
      }))
      const second = vi.fn()

      scheduleTaskWake(5000, first)
      scheduleTaskWake(6000, second)
      await vi.advanceTimersByTimeAsync(10_000)

      unregisterRun()
      settleRun()
      await vi.advanceTimersByTimeAsync(0)
      expect(first).toHaveBeenCalledOnce()
      expect(second).not.toHaveBeenCalled()

      settleWoken()
      await vi.advanceTimersByTimeAsync(0)
      expect(second).toHaveBeenCalledOnce()
    })

    it('counts a woken run that rejects as settled', async () => {
      vi.useFakeTimers()
      const { scheduleTaskWake } = await loadRegistry()
      const first = vi.fn(() => Promise.reject(new Error('crashed')))
      const second = vi.fn()

      scheduleTaskWake(5000, first)
      scheduleTaskWake(5000, second)
      await vi.advanceTimersByTimeAsync(5000)

      expect(first).toHaveBeenCalledOnce()
      expect(second).toHaveBeenCalledOnce()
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

  it('holds no process open while a wake-up is pending (#308)', async () => {
    // R13 of the !298 third review: a woken run can schedule the next
    // wake-up, so a ref'd timer would keep a process with nothing else to
    // do alive for as long as an analysis sits at a Pause step.
    const { scheduleTaskWake, interruptTaskRuns } = await loadRegistry()
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout')
    try {
      scheduleTaskWake(60_000, vi.fn())
      const timer = setTimeoutSpy.mock.results[0]!.value as NodeJS.Timeout
      expect(timer.hasRef()).toBe(false)
    }
    finally {
      setTimeoutSpy.mockRestore()
      await interruptTaskRuns(0)
    }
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
