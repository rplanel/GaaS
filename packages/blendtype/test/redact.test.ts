import { inspect } from 'node:util'
import { Cause } from 'effect'
import { describe, expect, it } from 'vitest'
import { extractStatusCode } from '../src/errors'
import { redactUrl, withoutRequest, withoutUrl } from '../src/redact'

const token = 'eyJhbGciOiJIUzI1NiJ9.c2lnbmVkLXVybC10b2tlbg.abcdef0123456789'
const signedUrl = `https://project.supabase.co/storage/v1/object/sign/analysis_files/user/reads.fastq?token=${token}`

describe('redactUrl', () => {
  it('takes a signed URL\'s token out of a text, and leaves the rest of the URL to say which object', () => {
    const text = redactUrl(`Failed to parse URL from ${signedUrl}`, signedUrl)

    expect(text).not.toContain(token)
    expect(text).toContain('https://project.supabase.co/storage/v1/object/sign/analysis_files/user/reads.fastq?token=')
  })

  it('takes the token out in its percent-encoded form too', () => {
    const url = 'https://example.org/file.txt?token=a+b/c=d0123456'
    const text = redactUrl(`sent ${encodeURIComponent('a+b/c=d0123456')}`, url)

    expect(text).not.toContain(encodeURIComponent('a+b/c=d0123456'))
  })

  it('leaves a short query value alone, which is no credential and would mangle the text', () => {
    const url = `https://example.org/file.txt?download=1&token=${token}`

    expect(redactUrl('step 1 of 2', url)).toBe('step 1 of 2')
  })

  it('takes out the whole of a URL it cannot parse', () => {
    const url = `not a url ${token}`

    expect(redactUrl(`Failed to parse URL from ${url}`, url)).not.toContain(token)
  })

  // R6 on !268: the floor applies to a URL that does not parse too, or an
  // empty one puts the placeholder between every character of the text
  it('leaves the text alone for an unparseable URL too short to be a credential', () => {
    expect(redactUrl('Error uploading file', '')).toBe('Error uploading file')
    expect(redactUrl('a banana', 'a')).toBe('a banana')
  })

  // R2 on !268
  it('takes out a query value written percent-encoded and quoted back decoded', () => {
    const url = 'https://example.org/file.txt?token=abc%2Fdef%2B123456'

    expect(redactUrl('Galaxy could not read abc/def+123456', url)).not.toContain('abc/def+123456')
  })

  // R9 on !268: a value that contains another goes whole, or the shorter one
  // is replaced first and the longer one's tail is left behind
  it('takes out a value that contains another value whole', () => {
    const url = 'https://example.org/reads.fastq?prefix=abcdefgh&token=abcdefgh12345678'

    expect(redactUrl(`refused ${url}`, url)).not.toContain('12345678')
  })

  // R3 on !268
  it('takes out a password in the URL\'s user info', () => {
    const url = 'https://user:secretpass1@example.org/file.txt'

    const text = redactUrl(`Invalid URL [${url}]`, url)

    expect(text).not.toContain('secretpass1')
    expect(text).toContain('https://user:')
  })

  // R5 on !268: `new URL` keeps a malformed `%` sequence as written, and
  // decoding it throws
  it('does not throw on a password with a malformed percent sequence, and still takes it out', () => {
    const url = 'https://user:pa%zzssword123@example.org/reads.fastq'

    expect(redactUrl(`refused ${url}`, url)).not.toContain('pa%zzssword123')
  })
})

describe('withoutUrl', () => {
  it('keeps the name, message and stack a log renders, with the token taken out', () => {
    const original = new TypeError(`Failed to parse URL from ${signedUrl}`)

    const copy = withoutUrl(original, signedUrl)

    expect(copy.name).toBe('TypeError')
    expect(copy.message).toContain('Failed to parse URL from https://project.supabase.co/')
    expect(copy.message).not.toContain(token)
    expect(copy.stack).toContain('Failed to parse URL from')
    expect(copy.stack).not.toContain(token)
  })

  it('leaves behind the fields a fetch error keeps the request and the answer in', () => {
    // ofetch's FetchError keeps the request it sent under `options` and the
    // body it got back under `data`; either can hold the URL.
    const fetchError = Object.assign(
      new Error('[POST] "https://galaxy.example.com/api/tools/fetch": 400 Bad Request'),
      {
        statusCode: 400,
        options: { body: JSON.stringify({ url: signedUrl }) },
        data: { err_msg: `Invalid URL [${signedUrl}] found in src definition.` },
      },
    )

    const copy = withoutUrl(fetchError, signedUrl)

    expect(inspect(copy, { depth: 10 })).not.toContain(token)
    expect(extractStatusCode(copy)).toBe(400)
  })

  it('takes the token out of every cause down the chain', () => {
    const original = new Error('fetch failed', {
      cause: new Error(`connect ECONNREFUSED for ${signedUrl}`, {
        cause: new Error(`deeper ${signedUrl}`),
      }),
    })

    const copy = withoutUrl(original, signedUrl)

    expect(inspect(copy, { depth: 10 })).not.toContain(token)
    expect(Cause.pretty(Cause.fail(copy))).not.toContain(token)
    expect(Cause.pretty(Cause.fail(copy))).toContain('connect ECONNREFUSED')
  })

  it('stops on a cause chain that loops', () => {
    const looping = new Error(`loop ${signedUrl}`) as Error & { cause?: unknown }
    looping.cause = looping

    expect(inspect(withoutUrl(looping, signedUrl), { depth: 20 })).not.toContain(token)
  })

  it('turns a thrown value that is not an error into one, with the token taken out', () => {
    const copy = withoutUrl(`rejected ${signedUrl}`, signedUrl)

    expect(copy).toBeInstanceOf(Error)
    expect(copy.message).toContain('rejected https://project.supabase.co/')
    expect(copy.message).not.toContain(token)
  })

  // R4 on !268
  it('keeps a `status` alone, which `extractStatusCode` reads', () => {
    const copy = withoutUrl(Object.assign(new Error('refused'), { status: 403 }), signedUrl)

    expect(extractStatusCode(copy)).toBe(403)
  })

  // R7 on !268
  it('takes the token out of an error\'s name, alone and down the chain', () => {
    const named = Object.assign(new Error('refused'), { name: `FetchError ${signedUrl}` })
    const chained = new Error('outer', { cause: named })

    expect(withoutUrl(named, signedUrl).name).not.toContain(token)
    expect(Cause.pretty(Cause.fail(withoutUrl(chained, signedUrl)))).not.toContain(token)
    expect(inspect(withoutUrl(chained, signedUrl), { depth: 10 })).not.toContain(token)
  })

  // R10 on !268: a redaction must never throw, whatever the error's fields hold
  it.each([
    ['a null stack', () => Object.assign(new Error(`refused ${signedUrl}`), { stack: null })],
    ['an undefined message', () => Object.assign(new Error('x'), { message: undefined })],
    ['an undefined name', () => Object.assign(new Error(`refused ${signedUrl}`), { name: undefined })],
    ['a thrown value with no string form', () => Object.create(null)],
  ])('does not throw on %s, and keeps the token out', (_case, makeError) => {
    const copy = withoutUrl(makeError(), signedUrl)

    expect(copy).toBeInstanceOf(Error)
    expect(inspect(copy, { depth: 10 })).not.toContain(token)
  })

  it('keeps a timeout as it is, since a caller tells one by its type', () => {
    const timeout = new Cause.TimeoutError('Galaxy did not answer within 30 s')

    expect(withoutUrl(timeout, signedUrl)).toBe(timeout)
  })
})

describe('withoutRequest', () => {
  it('leaves behind the request a fetch error keeps, headers and API key with it, and keeps what a log renders', () => {
    const apiKey = 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6'
    const network = new Error('other side closed')
    const fetchError = Object.assign(new Error('[GET] "https://galaxy.test/api/events/stream": 403 Forbidden', { cause: network }), {
      name: 'FetchError',
      statusCode: 403,
    })
    // ofetch keeps the request's options on a field `inspect` does not show
    Object.defineProperty(fetchError, 'options', { value: { headers: new Headers({ 'x-api-key': apiKey }) }, enumerable: false })

    const copy = withoutRequest(fetchError)

    expect(inspect(copy, { depth: 10, showHidden: true, getters: true })).not.toContain(apiKey)
    expect(copy.name).toBe('FetchError')
    expect(copy.message).toBe('[GET] "https://galaxy.test/api/events/stream": 403 Forbidden')
    expect(extractStatusCode(copy)).toBe(403)
    expect((copy.cause as Error).message).toBe('other side closed')
  })
})
