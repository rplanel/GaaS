import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { createError, useNuxtApp } from '#app'
import { beforeAll, describe, expect, it } from 'vitest'
import { reduceError, reviveError } from '../../../src/runtime/app/payload/errorPayload'

interface Devalue {
  stringify: (value: unknown, reducers?: Record<string, (value: unknown) => unknown>) => string
  parse: (text: string, revivers?: Record<string, (value: any) => unknown>) => any
}

/**
 * The devalue Nuxt serialises its payload with, resolved from Nuxt's own
 * dependencies rather than whatever the workspace hoists (#302).
 */
async function nuxtDevalue(): Promise<Devalue> {
  const fromNuxt = createRequire(createRequire(import.meta.url).resolve('nuxt/package.json'))
  return import(pathToFileURL(fromNuxt.resolve('devalue')).href)
}

/** A failed `$fetch` as ofetch builds it: the request and its options ride on the error. */
function fetchError(): Error {
  return Object.assign(new Error('[GET] "/api/galaxy/instance": 503 Service Unavailable'), {
    name: 'FetchError',
    statusCode: 503,
    statusMessage: 'Service Unavailable',
    request: '/api/galaxy/instance',
    options: { headers: { 'x-api-key': 'secret' } },
    data: { stack: 'at handler (/srv/server.mjs:1:1)' },
    stack: 'FetchError: [GET] "/api/galaxy/instance"\n    at $fetch (/srv/chunks/build/client.mjs:42:7)',
  })
}

/** The Pinia Colada cache entry of a failed query: data, error, when. */
function cacheWith(error: unknown) {
  return { pinia_colada: { '["galaxy","instance"]': [undefined, error, 0] } }
}

describe('a failed query\'s error in the Nuxt payload (#302)', () => {
  let devalue: Devalue

  beforeAll(async () => {
    devalue = await nuxtDevalue()
  })

  it('cannot be serialised without the reducer', () => {
    expect(() => devalue.stringify(cacheWith(new Error('No count returned from Supabase count query'))))
      .toThrow(/non-POJOs/)
  })

  it('comes back as an Error with its name, message and status', () => {
    const text = devalue.stringify(cacheWith(fetchError()), { Error: reduceError })
    const revived = devalue.parse(text, { Error: reviveError }).pinia_colada['["galaxy","instance"]'][1]

    expect(revived).toBeInstanceOf(Error)
    expect(revived.name).toBe('FetchError')
    expect(revived.message).toBe('[GET] "/api/galaxy/instance": 503 Service Unavailable')
    expect(revived.statusCode).toBe(503)
    expect(revived.statusMessage).toBe('Service Unavailable')
  })

  it('sends neither the request, its options, the body nor the stack', () => {
    const text = devalue.stringify(cacheWith(fetchError()), { Error: reduceError })

    expect(text).not.toContain('secret')
    expect(text).not.toContain('x-api-key')
    expect(text).not.toContain('/srv/server.mjs')
    expect(text).not.toContain('/srv/chunks/build/client.mjs')
    const revived = devalue.parse(text, { Error: reviveError }).pinia_colada['["galaxy","instance"]'][1]
    expect(Object.keys(revived)).not.toContain('request')
    expect(Object.keys(revived)).not.toContain('options')
    expect(Object.keys(revived)).not.toContain('data')
    expect(revived.stack).not.toContain('/srv/chunks/build/client.mjs')
  })

  it('drops a status that is not of its type', () => {
    // A Supabase `StorageApiError` carries its `statusCode` as a string ('404').
    const storageError = Object.assign(new Error('Object not found'), {
      name: 'StorageApiError',
      statusCode: '404',
      statusMessage: { reason: 'not found' },
    })
    const text = devalue.stringify(cacheWith(storageError), { Error: reduceError })
    const revived = devalue.parse(text, { Error: reviveError }).pinia_colada['["galaxy","instance"]'][1]

    expect(revived.message).toBe('Object not found')
    expect('statusCode' in revived).toBe(false)
    expect('statusMessage' in revived).toBe(false)
  })

  it('keeps a plain Error with no status free of one', () => {
    const text = devalue.stringify(cacheWith(new Error('No count returned from Supabase count query')), { Error: reduceError })
    const revived = devalue.parse(text, { Error: reviveError }).pinia_colada['["galaxy","instance"]'][1]

    expect(revived).toBeInstanceOf(Error)
    expect(revived.message).toBe('No count returned from Supabase count query')
    expect('statusCode' in revived).toBe(false)
  })

  it('leaves a NuxtError to Nuxt\'s own reducer', () => {
    expect(reduceError(createError({ statusCode: 404, statusMessage: 'Page not found' }))).toBe(false)
  })

  it('is revived in the browser, where the module registers the reviver', () => {
    // The reducer runs on the server and the reviver in the browser: a payload
    // holding an `Error` entry with no reviver throws `Unknown type Error` on
    // parse, so the browser side must have it (!308 R1).
    const revive = useNuxtApp()._payloadRevivers.Error
    expect(revive).toBeTypeOf('function')
    const revived = revive!({ name: 'FetchError', message: 'boom', statusCode: 503 })
    expect(revived).toBeInstanceOf(Error)
    expect(revived.name).toBe('FetchError')
    expect(revived.statusCode).toBe(503)
  })

  it('leaves what is not an Error alone', () => {
    expect(reduceError({ message: 'not an error' })).toBe(false)
    expect(reduceError('boom')).toBe(false)
  })
})
