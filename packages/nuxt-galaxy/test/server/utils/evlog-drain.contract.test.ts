import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * The contract between this module's drain wiring and the real evlog — not the
 * mock the setup file installs. It runs the module's plugin and evlog's own
 * Nitro plugin the way Nitro does, without awaiting them, and asserts that a
 * task event and a request event each reach the file drain exactly once, next
 * to an app-configured drain. evlog before 2.36.0 cleared the drain a plugin
 * set with `initLogger` (https://github.com/evloghq/evlog/issues/1033); a later evlog that changes how
 * either path drains fails here instead of dropping or doubling every event.
 */
vi.unmock('evlog')

const mockUseRuntimeConfig = vi.hoisted(() => vi.fn())
vi.mock('#imports', () => ({ useRuntimeConfig: mockUseRuntimeConfig }))

// The module's plugin imports the full `nitropack/runtime` index, which only
// loads inside a bundled Nitro app (its storage imports a build-time virtual).
// The real evlog plugin imports the `internal/plugin` subpath, which is a bare
// identity wrapper, so mocking the exact specifier leaves it untouched.
vi.mock('nitropack/runtime', () => ({
  defineNitroPlugin: (fn: unknown) => fn,
}))

const SLOT = Symbol.for('evlog.config.file')
const slotOwner = globalThis as typeof globalThis & Record<symbol, unknown>

// `evlog/nitro` exports the module; the plugin Nitro executes is its sibling
// dist file, resolved through the package root.
const evlogNitroPlugin = await import(
  pathToFileURL(join(dirname(createRequire(import.meta.url).resolve('evlog/package.json')), 'dist/nitro/plugin.mjs')).href,
).then(mod => (mod as { default: (nitroApp: unknown) => Promise<void> }).default)

const plugin = await import('../../../src/runtime/server/plugins/evlog.server').then(mod => mod.default as (nitroApp: unknown) => void)
const { createRequestLogger } = await import('evlog')

function fakeNitroApp() {
  const registered = new Map<string, Array<(arg?: unknown) => unknown>>()
  return {
    registered,
    hooks: {
      hook(name: string, handler: (arg?: unknown) => unknown) {
        const list = registered.get(name) ?? []
        list.push(handler)
        registered.set(name, list)
      },
      async callHook(name: string, ...args: unknown[]) {
        for (const handler of registered.get(name) ?? []) await handler(...args)
      },
    },
  }
}

// Nitro executes the plugin list without awaiting it: evlog's async body only
// finishes in a microtask, after every synchronous body — ours included — has
// run. The generated `#evlog/config` plugin fills evlog's file-config slot at
// module-eval time, before any body; the direct slot writes below stand in for
// an app's `evlog.config.ts`.
async function runPluginLoop(nitroApp: ReturnType<typeof fakeNitroApp>) {
  plugin(nitroApp as unknown as Parameters<typeof plugin>[0])
  evlogNitroPlugin(nitroApp)
  await new Promise(resolve => setImmediate(resolve))
}

async function readJsonlLines(dir: string): Promise<string[]> {
  try {
    const files = (await readdir(dir)).filter(file => file.endsWith('.jsonl'))
    const contents = await Promise.all(files.map(file => readFile(join(dir, file), 'utf8')))
    return contents.join('\n').split('\n').filter(Boolean)
  }
  catch {
    return []
  }
}

describe('the real evlog nitro plugin and the file drain', () => {
  let dir: string

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'evlog-contract-'))
    mockUseRuntimeConfig.mockReturnValue({
      galaxy: { logs: { file: { dir } } },
      evlog: { enabled: true, silent: true, pretty: false, redact: false },
    })
    process.env.__EVLOG_CONFIG = JSON.stringify({ enabled: true, silent: true, pretty: false, redact: false })
  })

  afterEach(async () => {
    delete slotOwner[SLOT]
    delete process.env.__EVLOG_CONFIG
    await rm(dir, { recursive: true, force: true })
  })

  it('writes a task event to the file once, next to an app-configured drain', async () => {
    const appDrain = vi.fn()
    const appPluginDrain = vi.fn()
    // An `evlog.config.ts` can declare its own `drain` and its own `plugins`;
    // both must keep receiving events next to the injected file drain.
    slotOwner[SLOT] = {
      service: 'my-app',
      drain: appDrain,
      plugins: [{ name: 'app-plugin', drain: appPluginDrain }],
    }

    await runPluginLoop(fakeNitroApp())

    const taskLog = createRequestLogger({ path: '/_nitro/tasks/galaxy:sync-analyses', requestId: 'contract-task-1' })
    taskLog.emit({ status: 200 })

    await expect.poll(async () => (await readJsonlLines(dir)).some(line => line.includes('contract-task-1')), { timeout: 2000 }).toBe(true)
    const lines = await readJsonlLines(dir)
    expect(lines).toHaveLength(1)
    const event = JSON.parse(lines[0] ?? '{}') as { requestId?: string }
    expect(event.requestId).toBe('contract-task-1')
    expect(appDrain).toHaveBeenCalledTimes(1)
    expect(appDrain.mock.calls[0]?.[0]).toMatchObject({ event: { requestId: 'contract-task-1' } })
    expect(appPluginDrain).toHaveBeenCalledTimes(1)
    expect(appPluginDrain.mock.calls[0]?.[0]).toMatchObject({ event: { requestId: 'contract-task-1' } })
  })

  it('writes a task event to the file when the app has no evlog config', async () => {
    // The generated `#evlog/config` plugin writes `undefined` into the slot
    // when the app has no `evlog.config.ts`.
    await runPluginLoop(fakeNitroApp())

    const taskLog = createRequestLogger({ path: '/_nitro/tasks/galaxy:sync-analyses', requestId: 'contract-task-2' })
    taskLog.emit({ status: 200 })

    await expect.poll(async () => (await readJsonlLines(dir)).some(line => line.includes('contract-task-2')), { timeout: 2000 }).toBe(true)
    const lines = await readJsonlLines(dir)
    expect(lines).toHaveLength(1)
    const event = JSON.parse(lines[0] ?? '{}') as { requestId?: string }
    expect(event.requestId).toBe('contract-task-2')
  })

  it('writes a request event to the file once, next to an app-configured drain', async () => {
    const appDrain = vi.fn()
    const appPluginDrain = vi.fn()
    slotOwner[SLOT] = {
      service: 'my-app',
      drain: appDrain,
      plugins: [{ name: 'app-plugin', drain: appPluginDrain }],
    }
    const nitroApp = fakeNitroApp()
    await runPluginLoop(nitroApp)

    // The smallest h3 v1 event evlog's request hooks read: its method, path,
    // headers and response status.
    const event = {
      method: 'GET',
      path: '/api/galaxy/contract',
      headers: new Headers(),
      context: { requestId: 'contract-request-1' } as Record<string, unknown>,
      node: { req: { headers: {} }, res: { statusCode: 200 } },
    }
    await nitroApp.hooks.callHook('request', event)
    await nitroApp.hooks.callHook('afterResponse', event)

    await expect.poll(async () => (await readJsonlLines(dir)).some(line => line.includes('contract-request-1')), { timeout: 2000 }).toBe(true)
    const lines = await readJsonlLines(dir)
    expect(lines).toHaveLength(1)
    const written = JSON.parse(lines[0] ?? '{}') as { requestId?: string, path?: string, status?: number }
    expect(written).toMatchObject({ requestId: 'contract-request-1', path: '/api/galaxy/contract', status: 200 })
    expect(appDrain).toHaveBeenCalledTimes(1)
    expect(appDrain.mock.calls[0]?.[0]).toMatchObject({ event: { requestId: 'contract-request-1' } })
    expect(appPluginDrain).toHaveBeenCalledTimes(1)
    expect(appPluginDrain.mock.calls[0]?.[0]).toMatchObject({ event: { requestId: 'contract-request-1' } })
  })
})
