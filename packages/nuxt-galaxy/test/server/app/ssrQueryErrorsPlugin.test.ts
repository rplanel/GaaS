/**
 * The plugin that writes a query failing during server rendering onto the
 * page request's wide event (#316). It runs against a real Pinia Colada query
 * cache and a real evlog request logger; only `#app` is stood in for, since
 * outside a Nuxt render there is no request event to hand it.
 */
import type { H3Event } from 'h3'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { PiniaColada, useQueryCache } from '@pinia/colada'
import { createRequestLogger } from 'evlog'
import { createError } from 'h3'
import { createPinia } from 'pinia'
import { describe, expect, it, vi } from 'vitest'
import { createApp } from 'vue'

vi.unmock('evlog')

const { requestEvent } = vi.hoisted(() => ({
  requestEvent: { current: undefined as H3Event | undefined },
}))

vi.mock('#app', () => ({
  defineNuxtPlugin: (plugin: unknown) => plugin,
  useRequestEvent: () => requestEvent.current,
  isNuxtError: (value: unknown) => typeof value === 'object' && value !== null && '__nuxt_error' in value,
}))

interface PluginDefinition { setup: () => unknown }

/**
 * One page render: a fresh app with Pinia and Pinia Colada, as Nuxt builds
 * per request, the plugin set up inside it, and the query cache it watches.
 */
async function renderPage(log: ReturnType<typeof createRequestLogger> | undefined) {
  requestEvent.current = { context: log ? { log } : {} } as unknown as H3Event
  const app = createApp({})
  app.use(createPinia())
  app.use(PiniaColada)
  const { default: plugin } = await import('../../../src/runtime/app/plugins/ssrQueryErrors.server')
  await app.runWithContext(() => (plugin as unknown as PluginDefinition).setup())
  return app.runWithContext(() => useQueryCache())
}

/** Runs one query to completion the way `useQuery` does while the page renders. */
async function runQuery(queryCache: ReturnType<typeof useQueryCache>, key: string[], query: () => Promise<unknown>) {
  const entry = queryCache.ensure({ key, query })
  await queryCache.refresh(entry).catch(() => {})
}

describe('the server-rendering query errors plugin (#316)', () => {
  it('writes a query that fails while the page renders onto the request\'s event, at error level', async () => {
    const log = createRequestLogger({ method: 'GET', path: '/' })
    const queryCache = await renderPage(log)

    await runQuery(queryCache, ['datasets', 'count'], async () => {
      throw new Error('Supabase count query failed: connection refused')
    })

    const event = log.emit({ status: 200 })
    expect(event?.level).toBe('error')
    expect(event?.ssrQueryErrors).toEqual([
      { key: ['datasets', 'count'], name: 'Error', message: 'Supabase count query failed: connection refused' },
    ])
  })

  it('writes nothing for a query that succeeds', async () => {
    const log = createRequestLogger({ method: 'GET', path: '/' })
    const queryCache = await renderPage(log)

    await runQuery(queryCache, ['datasets', 'count'], async () => 3)

    const event = log.emit({ status: 200 })
    expect(event?.level).toBe('info')
    expect(event).not.toHaveProperty('ssrQueryErrors')
  })

  it('lists every failed query on the one event, with only the fields the payload sends the browser', async () => {
    const log = createRequestLogger({ method: 'GET', path: '/analyses/7' })
    const queryCache = await renderPage(log)
    // What ofetch throws: a status, and the request and response hung on it.
    const fetchError = Object.assign(new Error('[GET] "/api/galaxy/histories/7": 503 Service Unavailable', {
      cause: new Error('upstream'),
    }), {
      name: 'FetchError',
      statusCode: 503,
      statusMessage: 'Service Unavailable',
      request: '/api/galaxy/histories/7',
      options: { headers: { authorization: 'Bearer secret-token' } },
      data: { message: 'Galaxy down' },
    })

    await runQuery(queryCache, ['analyses', '7'], async () => {
      throw fetchError
    })
    await runQuery(queryCache, ['datasets', 'count'], async () => {
      throw new Error('Supabase count query failed: connection refused')
    })
    await runQuery(queryCache, ['workflows'], async () => [])

    const event = log.emit({ status: 200 })
    expect(event?.ssrQueryErrors).toEqual([
      {
        key: ['analyses', '7'],
        name: 'FetchError',
        message: '[GET] "/api/galaxy/histories/7": 503 Service Unavailable',
        statusCode: 503,
        statusMessage: 'Service Unavailable',
      },
      { key: ['datasets', 'count'], name: 'Error', message: 'Supabase count query failed: connection refused' },
    ])
    expect(JSON.stringify(event)).not.toContain('secret-token')
  })

  it('names a query that rejects with something other than an Error for what it is', async () => {
    const log = createRequestLogger({ method: 'GET', path: '/' })
    const queryCache = await renderPage(log)

    await runQuery(queryCache, ['datasets', 'count'], async () => {
      // eslint-disable-next-line no-throw-literal
      throw 'connection refused'
    })

    expect(log.emit({ status: 200 })?.ssrQueryErrors).toEqual([
      { key: ['datasets', 'count'], name: 'string', message: 'connection refused' },
    ])
  })

  it('lists a query once per failed fetch: one a layout and its page both fetch, failing twice, is listed twice', async () => {
    // The rule LOGGING-SPEC states (!315 R1, R2): each entry is a request
    // that failed, so the same key can appear more than once.
    const log = createRequestLogger({ method: 'GET', path: '/workflows' })
    const queryCache = await renderPage(log)
    const failing = async () => {
      throw new Error('Supabase query failed: TypeError: fetch failed')
    }

    await runQuery(queryCache, ['supabase', 'workflows', 'list'], failing)
    await runQuery(queryCache, ['supabase', 'workflows', 'list'], failing)

    expect(log.emit({ status: 200 })?.ssrQueryErrors).toEqual([
      { key: ['supabase', 'workflows', 'list'], name: 'Error', message: 'Supabase query failed: TypeError: fetch failed' },
      { key: ['supabase', 'workflows', 'list'], name: 'Error', message: 'Supabase query failed: TypeError: fetch failed' },
    ])
  })

  it('writes a query that rejects with a NuxtError by the same four fields, under the name h3 gives it (!315 R3, R5)', async () => {
    const log = createRequestLogger({ method: 'GET', path: '/analyses/7' })
    const queryCache = await renderPage(log)
    // As Nuxt's `createError` builds it: h3's error, marked as Nuxt's.
    const nuxtError = Object.defineProperty(
      createError({ statusCode: 404, statusMessage: 'Analysis not found', data: { analysisId: 7 } }),
      '__nuxt_error',
      { value: true },
    )

    await runQuery(queryCache, ['supabase', 'analyses', '7'], async () => {
      throw nuxtError
    })

    expect(log.emit({ status: 200 })?.ssrQueryErrors).toEqual([
      { key: ['supabase', 'analyses', '7'], name: 'Error', message: 'Analysis not found', statusCode: 404, statusMessage: 'Analysis not found' },
    ])
  })

  it('runs after the plugin that sets up Pinia Colada, by the name that plugin registers (!315 R4)', async () => {
    // Set up first, the plugin's `useQueryCache()` would find no Pinia Colada
    // options and every server-rendered page would fail. The name is read
    // from `@pinia/colada-nuxt`'s own plugin, so an upstream rename fails here.
    const coladaPluginSource = readFileSync(
      join(dirname(createRequire(import.meta.url).resolve('@pinia/colada-nuxt')), 'runtime/plugin.js'),
      'utf8',
    )
    const coladaPluginName = /defineNuxtPlugin\(\{\s*name: "([^"]+)"/.exec(coladaPluginSource)?.[1]
    const { default: plugin } = await import('../../../src/runtime/app/plugins/ssrQueryErrors.server')

    expect(coladaPluginName).toBeTypeOf('string')
    expect((plugin as unknown as { dependsOn?: string[] }).dependsOn).toContain(coladaPluginName)
  })

  it('writes nothing, and throws nothing, when the request has no evlog logger', async () => {
    const queryCache = await renderPage(undefined)

    await expect(runQuery(queryCache, ['datasets', 'count'], async () => {
      throw new Error('Supabase count query failed')
    })).resolves.toBeUndefined()
    expect(queryCache.getEntries({ key: ['datasets', 'count'] })[0]?.state.value.error).toBeInstanceOf(Error)
  })

  it('writes nothing for a fetch a newer one superseded', async () => {
    const log = createRequestLogger({ method: 'GET', path: '/' })
    const queryCache = await renderPage(log)
    let call = 0
    const entry = queryCache.ensure({
      key: ['datasets', 'count'],
      query: async () => {
        call += 1
        if (call === 1)
          throw new Error('stale failure')
        return 3
      },
    })

    // The second fetch starts before the first settles, so the first's
    // rejection never reaches the entry.
    await Promise.allSettled([queryCache.fetch(entry), queryCache.fetch(entry)])

    expect(entry.state.value.status).toBe('success')
    expect(log.emit({ status: 200 })).not.toHaveProperty('ssrQueryErrors')
  })
})
