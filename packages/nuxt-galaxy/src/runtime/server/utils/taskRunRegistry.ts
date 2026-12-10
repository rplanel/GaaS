/**
 * The runs of the scheduled tasks this server is still holding (#238).
 *
 * A Nitro `close` needs the runs it already started to stop before the
 * process goes away — a run torn down under would leak its lock for its
 * whole lease and leave half-written rows for the next run to puzzle
 * over. Each run registers the AbortController its effect runs under and
 * the promise that settles when it is done; the shutdown hook aborts
 * them all and waits. A run that asks for a registration once the
 * server is closing is refused: the close that already ran would never
 * have interrupted it, so starting it would defeat the very shutdown it
 * races with.
 */

/** One running task, as the shutdown hook sees it. */
interface RegisteredRun {
  controller: AbortController
  /** Settles when the run is done, in success or in failure. */
  completion: Promise<unknown>
}

const runs = new Map<symbol, RegisteredRun>()
/** The wake-ups still to come, which the close cancels (#308). */
const wakes = new Set<ReturnType<typeof setTimeout>>()
let closing = false

/**
 * Calls `wake` once `delayMs` has passed and no run is in flight, unless the
 * server closes first (#308): a run woken after the close would only be
 * refused. Nitro hands a wake-up that lands mid-run the run in flight, whose
 * page query may predate what the wake-up was for, so it waits for the runs
 * in flight to settle. Answers false, scheduling nothing, once the server is
 * closing. The timer holds no process open.
 */
export function scheduleTaskWake(delayMs: number, wake: () => void): boolean {
  if (closing) {
    return false
  }
  const wakeWhenIdle = (): void => {
    if (closing) {
      return
    }
    const live = [...runs.values()].map(run => run.completion)
    if (live.length === 0) {
      wake()
      return
    }
    void Promise.allSettled(live).then(wakeWhenIdle)
  }
  const timer = setTimeout(() => {
    wakes.delete(timer)
    wakeWhenIdle()
  }, delayMs)
  ;(timer as unknown as { unref?: () => void }).unref?.()
  wakes.add(timer)
  return true
}

/**
 * Registers a starting run, answering the function that unregisters it
 * once it is done — or null once the server is closing.
 */
export function registerTaskRun(
  controller: AbortController,
  completion: Promise<unknown>,
): (() => void) | null {
  if (closing) {
    return null
  }
  const key = Symbol('task run')
  runs.set(key, { controller, completion })
  return () => {
    runs.delete(key)
  }
}

/**
 * Marks the server closing, aborts every live run and waits at most
 * `capMs` for them to finish. A run that misses the cap is left to the
 * lease its lock expires on, whose token-based release deletes nothing
 * it does not own.
 */
export async function interruptTaskRuns(capMs: number): Promise<void> {
  closing = true
  for (const timer of wakes) {
    clearTimeout(timer)
  }
  wakes.clear()
  const live = [...runs.values()]
  for (const run of live) {
    run.controller.abort()
  }
  const cap = new Promise<null>((resolve) => {
    // A server closing with every run already done must not wait the cap
    // out: the timer gives up its hold on the process as soon as the
    // runs settle the race instead.
    const timer = setTimeout(resolve, capMs) as unknown as { unref?: () => void }
    timer.unref?.()
  })
  await Promise.race([
    Promise.allSettled(live.map(run => run.completion)),
    cap,
  ])
}
