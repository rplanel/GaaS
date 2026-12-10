import type { IncomingMessage, ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { GalaxyEventStreamItem } from '../src/events'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { inspect } from 'node:util'
import { Effect, Fiber, Layer, Stream } from 'effect'
import { afterEach, describe, expect, it } from 'vitest'
import { GalaxyEventStreamError } from '../src/errors'
import { streamGalaxyEvents, streamGalaxyEventsEffect } from '../src/events'
import { GalaxyFetch, GalaxyServiceUnavailable, makeGalaxyLayer } from '../src/galaxy'

/**
 * Galaxy's event stream, as bytes on the wire (#307).
 *
 * `READY` and `KEEPALIVE` were recorded from galaxy-dev.pasteur.fr (Galaxy
 * 26.1.2) on 2026-12-10 with an anonymous `curl -N` on `/api/events/stream`:
 * the first frame at once, the comment 30 s later. A `history_update` needs a
 * history owner's key, so `HISTORY_UPDATE` is what Galaxy's own serializer
 * writes for one (`SSEEvent.to_wire`, `lib/galaxy/managers/sse.py:56-69`, the
 * payload `json.dumps({"history_ids": [...]})`,
 * `lib/galaxy/queue_worker/__init__.py:440-493`, both `release_26.1`), with
 * an id in `make_event_id`'s naive ISO form.
 */
const READY = 'event: ready\ndata: \n\n'
const KEEPALIVE = ': keepalive\n\n'
const HISTORY_UPDATE = 'event: history_update\ndata: {"history_ids": ["f2db41e1fa331b3e"]}\nid: 2026-12-10T14:51:03.123456\n\n'

const encoder = new TextEncoder()

/**
 * A Galaxy stand-in whose event stream sends `chunks`, each as one read of
 * the body, then ends, as Galaxy ends a stream when it shuts down. It answers
 * with an event stream's content type, through the request's `onResponse`
 * hook, as ofetch does.
 */
function galaxySending(...chunks: Array<string | Uint8Array>) {
  return Layer.succeed(
    GalaxyFetch,
    (async (_request: string, options?: { onResponse?: (context: { response: Response }) => unknown }) => {
      await options?.onResponse?.({ response: new Response(null, { headers: { 'content-type': 'text/event-stream' } }) })
      return new ReadableStream<Uint8Array>({
        start(controller) {
          for (const chunk of chunks)
            controller.enqueue(typeof chunk === 'string' ? encoder.encode(chunk) : chunk)
          controller.close()
        },
      })
    }) as unknown as GalaxyFetch['Service'],
  )
}

/**
 * A Galaxy stand-in that answers the stream's request with no body, as a 204
 * or a host's own fetch could.
 */
const galaxyWithNoBody = Layer.succeed(GalaxyFetch, (async () => null) as unknown as GalaxyFetch['Service'])

/** Everything the stream hands its caller, until Galaxy ends it. */
function itemsOf(layer: Layer.Layer<GalaxyFetch>): Promise<GalaxyEventStreamItem[]> {
  return streamGalaxyEventsEffect().pipe(
    Stream.runCollect,
    Effect.map(items => [...items]),
    Effect.provide(layer),
    Effect.runPromise,
  )
}

describe('streamGalaxyEventsEffect, on Galaxy\'s bytes', () => {
  it('decodes a history_update to the ids of the histories it names', async () => {
    expect(await itemsOf(galaxySending(HISTORY_UPDATE))).toEqual([
      { _tag: 'HistoryUpdate', historyIds: ['f2db41e1fa331b3e'] },
    ])
  })

  it('hands on the same event twice when Galaxy sends it twice, as 26.1 sometimes does', async () => {
    expect(await itemsOf(galaxySending(HISTORY_UPDATE, HISTORY_UPDATE))).toEqual([
      { _tag: 'HistoryUpdate', historyIds: ['f2db41e1fa331b3e'] },
      { _tag: 'HistoryUpdate', historyIds: ['f2db41e1fa331b3e'] },
    ])
  })

  it('tells the opening ready and a keepalive comment apart from events', async () => {
    expect(await itemsOf(galaxySending(READY, KEEPALIVE, HISTORY_UPDATE, KEEPALIVE))).toEqual([
      { _tag: 'Ready' },
      { _tag: 'Keepalive' },
      { _tag: 'HistoryUpdate', historyIds: ['f2db41e1fa331b3e'] },
      { _tag: 'Keepalive' },
    ])
  })

  it('joins an event split across two chunks, mid-line and mid-character', async () => {
    const bytes = encoder.encode(HISTORY_UPDATE.replace('f2db41e1fa331b3e', 'f2db41e1fa33é'))
    // `é` is two bytes in UTF-8; the cut falls between them
    const cut = bytes.indexOf(0xA9)
    expect(cut).toBeGreaterThan(0)
    expect(await itemsOf(galaxySending(bytes.slice(0, cut), bytes.slice(cut)))).toEqual([
      { _tag: 'HistoryUpdate', historyIds: ['f2db41e1fa33é'] },
    ])
  })

  it('joins an event whose blank line ends the next chunk', async () => {
    expect(await itemsOf(galaxySending(HISTORY_UPDATE.slice(0, -1), '\n'))).toEqual([
      { _tag: 'HistoryUpdate', historyIds: ['f2db41e1fa331b3e'] },
    ])
  })

  it('reads several events in one chunk', async () => {
    const other = 'event: history_update\ndata: {"history_ids": ["1cd8e2f6b131e891", "ebfb8f50c6abde6d"]}\nid: 2026-12-10T14:51:05.000001\n\n'
    expect(await itemsOf(galaxySending(READY + HISTORY_UPDATE + KEEPALIVE + other))).toEqual([
      { _tag: 'Ready' },
      { _tag: 'HistoryUpdate', historyIds: ['f2db41e1fa331b3e'] },
      { _tag: 'Keepalive' },
      { _tag: 'HistoryUpdate', historyIds: ['1cd8e2f6b131e891', 'ebfb8f50c6abde6d'] },
    ])
  })

  it('passes an event type it does not decode through with its name and raw data', async () => {
    const invocation = 'event: invocation_update\ndata: {"invocations": [{"id": "a799d38679e985db", "state": "scheduled"}]}\nid: 2027-02-20T09:00:00\n\n'
    expect(await itemsOf(galaxySending(invocation))).toEqual([
      { _tag: 'OtherEvent', event: 'invocation_update', data: '{"invocations": [{"id": "a799d38679e985db", "state": "scheduled"}]}' },
    ])
  })

  it('passes a history_update whose data are not history ids through as it came', async () => {
    expect(await itemsOf(galaxySending('event: history_update\ndata: {"history_id": "f2db41e1fa331b3e"}\n\n'))).toEqual([
      { _tag: 'OtherEvent', event: 'history_update', data: '{"history_id": "f2db41e1fa331b3e"}' },
    ])
  })

  it('reads lines ended by CRLF or a lone CR as it reads lines ended by LF', async () => {
    expect(await itemsOf(galaxySending(READY.replaceAll('\n', '\r\n'), HISTORY_UPDATE.replaceAll('\n', '\r')))).toEqual([
      { _tag: 'Ready' },
      { _tag: 'HistoryUpdate', historyIds: ['f2db41e1fa331b3e'] },
    ])
  })

  it('joins a frame\'s data lines with newlines', async () => {
    expect(await itemsOf(galaxySending('event: invocation_update\ndata: first\ndata: second\n\n'))).toEqual([
      { _tag: 'OtherEvent', event: 'invocation_update', data: 'first\nsecond' },
    ])
  })

  it('names a frame with no event line message, as an EventSource does', async () => {
    expect(await itemsOf(galaxySending('data: hello\n\n'))).toEqual([
      { _tag: 'OtherEvent', event: 'message', data: 'hello' },
    ])
  })

  it('drops a frame Galaxy did not finish before the stream ended', async () => {
    expect(await itemsOf(galaxySending(READY, HISTORY_UPDATE.slice(0, -1)))).toEqual([
      { _tag: 'Ready' },
    ])
  })
})

const API_KEY = 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6'

/** What a request to the stand-in Galaxy below carried. */
interface Received {
  readonly url: string | undefined
  readonly headers: IncomingMessage['headers']
  /** Resolves when the connection closes, from either end. */
  readonly closed: Promise<unknown>
}

const servers: Array<ReturnType<typeof createServer>> = []

afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections()
    server.close()
  }
})

/**
 * A Galaxy on a real local port, answering every request with `answer`, and
 * the layer a host builds for it with `makeGalaxyLayer`: the real `$fetch`,
 * so what crosses the wire is what blendtype sends.
 */
async function galaxyServing(answer: (response: ServerResponse) => void, callTimeoutMs?: number) {
  const received: Received[] = []
  const server = createServer((request, response) => {
    received.push({ url: request.url, headers: request.headers, closed: once(response, 'close') })
    answer(response)
  })
  servers.push(server)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address() as AddressInfo
  const layer = makeGalaxyLayer({ url: `http://127.0.0.1:${port}`, apiKey: API_KEY, callTimeoutMs })
  return { received, layer }
}

/** Opens the stream as Galaxy does: its headers, then `frames`, with the connection held open. */
function openWith(...frames: string[]) {
  return (response: ServerResponse) => {
    response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' })
    for (const frame of frames)
      response.write(frame)
  }
}

/**
 * Everything a log could print of `error`, hidden fields and getters
 * included: ofetch keeps the request's options, headers and all, on a field
 * a plain `inspect` does not show.
 */
function everythingIn(error: unknown): string {
  return inspect(error, { depth: 10, showHidden: true, getters: true })
}

/** Opens the stream with `ready`, then drops the connection without a word, as a lost network does. */
function droppingAfterReady(response: ServerResponse) {
  openWith(READY)(response)
  setTimeout(() => response.socket?.destroy(), 20)
}

/** The error the Effect variant failed with, after handing on `items`. */
async function failureOf(layer: Layer.Layer<GalaxyFetch, unknown>) {
  const items: GalaxyEventStreamItem[] = []
  const error = await streamGalaxyEventsEffect().pipe(
    Stream.runForEach(item => Effect.sync(() => items.push(item))),
    Effect.flip,
    Effect.provide(layer),
    Effect.runPromise,
  )
  return { items, error }
}

describe('streamGalaxyEventsEffect, on an answer with no body', () => {
  it('fails with GalaxyEventStreamError', async () => {
    const error = await streamGalaxyEventsEffect().pipe(Stream.runDrain, Effect.flip, Effect.provide(galaxyWithNoBody), Effect.runPromise)

    expect(error).toBeInstanceOf(GalaxyEventStreamError)
    expect(error.message).toBe('Error opening event stream: Galaxy answered with no body')
  })
})

describe('streamGalaxyEventsEffect, against a real HTTP server', () => {
  it('sends the API key in the x-api-key header, never in the URL', async () => {
    const galaxy = await galaxyServing(openWith(READY))

    const iterator = streamGalaxyEvents(galaxy.layer)[Symbol.asyncIterator]()
    expect(await iterator.next()).toEqual({ done: false, value: { _tag: 'Ready' } })
    await iterator.return?.()

    expect(galaxy.received).toHaveLength(1)
    const [request] = galaxy.received
    expect(request!.url).toBe('/api/events/stream')
    expect(request!.url).not.toContain(API_KEY)
    expect(request!.headers['x-api-key']).toBe(API_KEY)
    expect(request!.headers.accept).toBe('text/event-stream')
  })

  it('fails with GalaxyEventStreamError when the connection drops, with no credential in its message or cause', async () => {
    const galaxy = await galaxyServing(droppingAfterReady)

    const { items, error } = await failureOf(galaxy.layer)

    expect(items).toEqual([{ _tag: 'Ready' }])
    expect(error).toBeInstanceOf(GalaxyEventStreamError)
    expect(error.message).toMatch(/^Error reading event stream: /)
    expect(error.cause).toBeInstanceOf(Error)
    expect(everythingIn(error)).not.toContain(API_KEY)
  })

  it('fails with GalaxyEventStreamError when Galaxy refuses the connection, with its status and no credential', async () => {
    const galaxy = await galaxyServing((response) => {
      response.writeHead(403, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ err_msg: 'Provided API key is not valid.', err_code: 403002 }))
    })

    const { items, error } = await failureOf(galaxy.layer)

    expect(items).toEqual([])
    expect(error).toBeInstanceOf(GalaxyEventStreamError)
    expect(error.statusCode).toBe(403)
    expect(error.message).toMatch(/^Error opening event stream: /)
    expect(everythingIn(error)).not.toContain(API_KEY)
  })

  it('fails on opening when Galaxy answers 200 with a page rather than an event stream, and closes the connection', async () => {
    // a front end's maintenance page, sent with the connection held open, so
    // only blendtype can close it
    const galaxy = await galaxyServing((response) => {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      response.write('<html><body>Galaxy is down for maintenance</body></html>\n\n')
    })

    const { items, error } = await failureOf(galaxy.layer)

    expect(items).toEqual([])
    expect(error).toBeInstanceOf(GalaxyEventStreamError)
    expect(error.message).toBe('Error opening event stream: Galaxy answered text/html; charset=utf-8, not an event stream')
    expect(everythingIn(error)).not.toContain(API_KEY)
    await galaxy.received[0]!.closed
  })

  it('fails on opening when Galaxy answers 200 with no content type', async () => {
    const galaxy = await galaxyServing((response) => {
      response.writeHead(200)
      response.write(READY)
    })

    const { items, error } = await failureOf(galaxy.layer)

    expect(items).toEqual([])
    expect(error).toBeInstanceOf(GalaxyEventStreamError)
    expect(error.message).toBe('Error opening event stream: Galaxy answered with no content type, not an event stream')
  })

  it('reads an event stream whatever case and parameters its content type is written with', async () => {
    const galaxy = await galaxyServing((response) => {
      response.writeHead(200, { 'content-type': 'Text/Event-Stream ; charset=UTF-8' })
      response.end(READY + HISTORY_UPDATE)
    })

    const items: GalaxyEventStreamItem[] = []
    for await (const item of streamGalaxyEvents(galaxy.layer))
      items.push(item)

    expect(items).toEqual([{ _tag: 'Ready' }, { _tag: 'HistoryUpdate', historyIds: ['f2db41e1fa331b3e'] }])
  })

  it('ends when Galaxy closes the stream', async () => {
    const galaxy = await galaxyServing((response) => {
      openWith(READY, HISTORY_UPDATE)(response)
      response.end()
    })

    const items: GalaxyEventStreamItem[] = []
    for await (const item of streamGalaxyEvents(galaxy.layer))
      items.push(item)

    expect(items).toEqual([{ _tag: 'Ready' }, { _tag: 'HistoryUpdate', historyIds: ['f2db41e1fa331b3e'] }])
  })

  it('holds a quiet connection open past callTimeoutMs', async () => {
    const galaxy = await galaxyServing((response) => {
      openWith(READY)(response)
      setTimeout(() => response.write(HISTORY_UPDATE), 200)
    }, 50)

    const items: GalaxyEventStreamItem[] = []
    for await (const item of streamGalaxyEvents(galaxy.layer)) {
      items.push(item)
      if (item._tag === 'HistoryUpdate')
        break
    }

    expect(items).toEqual([{ _tag: 'Ready' }, { _tag: 'HistoryUpdate', historyIds: ['f2db41e1fa331b3e'] }])
  })

  it('opens nothing until it runs', async () => {
    const galaxy = await galaxyServing(openWith(READY))

    const stream = streamGalaxyEventsEffect().pipe(Stream.provide(galaxy.layer))
    const iterable = streamGalaxyEvents(galaxy.layer)
    await new Promise(resolve => setTimeout(resolve, 50))

    expect(galaxy.received).toHaveLength(0)
    expect(stream).toBeDefined()
    expect(iterable).toBeDefined()
  })

  it('opens one connection per run, and never a second after a drop', async () => {
    const galaxy = await galaxyServing(droppingAfterReady)

    await failureOf(galaxy.layer)
    await new Promise(resolve => setTimeout(resolve, 100))

    expect(galaxy.received).toHaveLength(1)
  })
  it.each([408, 429, 500, 502, 503, 504])('sends one request when Galaxy refuses with %i, which ofetch would retry', async (status) => {
    const galaxy = await galaxyServing((response) => {
      response.writeHead(status)
      response.end()
    })

    await failureOf(galaxy.layer)
    await new Promise(resolve => setTimeout(resolve, 100))

    expect(galaxy.received).toHaveLength(1)
  })

  it('sends one request when the connection drops before Galaxy answers', async () => {
    const galaxy = await galaxyServing(response => response.socket?.destroy())

    await failureOf(galaxy.layer)
    await new Promise(resolve => setTimeout(resolve, 100))

    expect(galaxy.received).toHaveLength(1)
  })

  it('closes the connection when the run is interrupted before Galaxy answers', async () => {
    const galaxy = await galaxyServing(() => {
      // Galaxy, or a proxy, holds back its headers
    })

    const fiber = Effect.runFork(streamGalaxyEventsEffect().pipe(Stream.runDrain, Effect.provide(galaxy.layer)))
    await expect.poll(() => galaxy.received).toHaveLength(1)
    await Effect.runPromise(Fiber.interrupt(fiber))

    await galaxy.received[0]!.closed
  })

  it('aborts the request when a pull waiting for Galaxy\'s headers is interrupted, with the stream\'s scope still open', async () => {
    const galaxy = await galaxyServing(() => {
      // Galaxy, or a proxy, holds back its headers
    })

    await Effect.gen(function* () {
      const pull = yield* Stream.toPull(streamGalaxyEventsEffect())
      yield* pull.pipe(Effect.timeout(100), Effect.ignore)
      yield* Effect.promise(() => galaxy.received[0]!.closed)
    }).pipe(Effect.scoped, Effect.provide(galaxy.layer), Effect.runPromise)
  })
})

describe('streamGalaxyEvents, the Promise twin', () => {
  it('closes the connection when the caller leaves the loop', async () => {
    const galaxy = await galaxyServing(openWith(READY, KEEPALIVE))

    for await (const item of streamGalaxyEvents(galaxy.layer)) {
      if (item._tag === 'Keepalive')
        break
    }

    await galaxy.received[0]!.closed
  })

  it('throws GalaxyEventStreamError from the loop when the connection drops', async () => {
    const galaxy = await galaxyServing(droppingAfterReady)

    const items: GalaxyEventStreamItem[] = []
    const loop = (async () => {
      for await (const item of streamGalaxyEvents(galaxy.layer))
        items.push(item)
    })()

    await expect(loop).rejects.toBeInstanceOf(GalaxyEventStreamError)
    expect(items).toEqual([{ _tag: 'Ready' }])
  })

  it('throws GalaxyEventStreamError from the loop when Galaxy answers 200 with a page rather than an event stream', async () => {
    const galaxy = await galaxyServing((response) => {
      response.writeHead(200, { 'content-type': 'text/html' })
      response.end('<html></html>')
    })

    const items: GalaxyEventStreamItem[] = []
    const loop = (async () => {
      for await (const item of streamGalaxyEvents(galaxy.layer))
        items.push(item)
    })()

    await expect(loop).rejects.toBeInstanceOf(GalaxyEventStreamError)
    expect(items).toEqual([])
  })

  it('throws GalaxyServiceUnavailable when Galaxy answers 503', async () => {
    const galaxy = await galaxyServing((response) => {
      response.writeHead(503)
      response.end()
    })

    const loop = (async () => {
      for await (const _item of streamGalaxyEvents(galaxy.layer)) {
        // nothing comes
      }
    })()

    await expect(loop).rejects.toBeInstanceOf(GalaxyServiceUnavailable)
  })
})
