import { describe, expect, it, vi } from 'vitest'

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
