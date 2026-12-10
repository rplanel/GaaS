/**
 * A stand-in for Supabase, serving local files to a summary table (#289).
 * The benchmark points the app's `NUXT_PUBLIC_SUPABASE_URL` here, so the
 * summary table asks it what it asks Storage: a file's size (`info`), a
 * signed URL (`sign`), then the file at that URL, a Parquet file by range
 * reads. The files never go through the local Supabase, whose limit is 50 MB
 * a file. Its database is empty: the app's layout reads it while rendering,
 * and fails the page on an error.
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import { createServer } from 'node:http'

export interface FakeSupabaseOptions {
  /** The one bucket it has. */
  bucket: string
  /** Its objects: each Storage path, and the local file it serves. */
  files: Record<string, string>
}

export interface FakeSupabase {
  /** Its origin, the Supabase URL to give the app. */
  url: string
  close: () => Promise<void>
}

const STORAGE = '/storage/v1'
const DATABASE = '/rest/v1/'

export async function startFakeSupabase({ bucket, files }: FakeSupabaseOptions): Promise<FakeSupabase> {
  const server = createServer((request, response) => {
    answer(request, response).catch((error: unknown) => {
      if (!response.headersSent)
        send(response, 500, { error: String(error) })
      else
        response.destroy()
    })
  })

  /** The local file of a request path `prefix/<bucket>/<path>`, if it names one. */
  function fileOf(pathname: string, prefix: string) {
    const own = `${STORAGE}${prefix}/${bucket}/`
    if (!pathname.startsWith(own))
      return undefined
    const path = decodeURIComponent(pathname.slice(own.length))
    const file = files[path]
    return file ? { path, file } : undefined
  }

  async function answer(request: IncomingMessage, response: ServerResponse) {
    const { pathname } = new URL(request.url ?? '/', 'http://storage')
    // Any page may read it: the app runs on another port.
    response.setHeader('access-control-allow-origin', '*')
    response.setHeader('access-control-expose-headers', 'content-range, content-length, accept-ranges')
    if (request.method === 'OPTIONS') {
      response.writeHead(204, {
        'access-control-allow-methods': 'GET, HEAD, POST, OPTIONS',
        'access-control-allow-headers': request.headers['access-control-request-headers'] ?? '*',
        'access-control-max-age': '3600',
      })
      response.end()
      return
    }
    if (pathname.startsWith(DATABASE)) {
      // Every table empty, as PostgREST answers one: a count is the total
      // after the slash of its `Content-Range`.
      request.resume()
      response.writeHead(200, { 'content-type': 'application/json', 'content-range': '*/0' })
      response.end(request.method === 'HEAD' ? undefined : '[]')
      return
    }
    const signed = fileOf(pathname, '/object/sign')
    if (request.method === 'POST' && signed) {
      request.resume()
      // The path as Storage answers it, unencoded: supabase-js encodes the URL it builds.
      send(response, 200, { signedURL: `/object/sign/${bucket}/${signed.path}?token=benchmark` })
      return
    }
    if ((request.method === 'GET' || request.method === 'HEAD') && signed) {
      await serveFile(request, response, signed.file)
      return
    }
    const described = fileOf(pathname, '/object/info')
    if (request.method === 'GET' && described) {
      const { size } = await stat(described.file)
      send(response, 200, { name: described.path, size })
      return
    }
    send(response, 404, { statusCode: '404', error: 'not_found', message: 'Object not found' })
  }

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string')
    throw new Error('The fake Supabase has no port')
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: () => new Promise((resolve, reject) => {
      server.closeAllConnections()
      server.close(error => error ? reject(error) : resolve())
    }),
  }
}

async function serveFile(request: IncomingMessage, response: ServerResponse, file: string) {
  const { size } = await stat(file)
  response.setHeader('accept-ranges', 'bytes')
  if (request.method === 'HEAD') {
    response.writeHead(200, { 'content-length': size })
    response.end()
    return
  }
  const range = /^bytes=(\d+)-(\d*)$/.exec(request.headers.range ?? '')
  if (range) {
    const start = Number(range[1])
    const end = Math.min(range[2] ? Number(range[2]) : size - 1, size - 1)
    response.writeHead(206, {
      'content-length': end - start + 1,
      'content-range': `bytes ${start}-${end}/${size}`,
    })
    createReadStream(file, { start, end }).pipe(response)
    return
  }
  response.writeHead(200, { 'content-length': size })
  createReadStream(file).pipe(response)
}

function send(response: ServerResponse, status: number, body: unknown) {
  response.writeHead(status, { 'content-type': 'application/json' })
  response.end(JSON.stringify(body))
}
