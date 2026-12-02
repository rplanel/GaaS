import { inspect } from 'node:util'
import { Cause } from 'effect'
import { describe, expect, it } from 'vitest'
import { extractStatusCode } from '../src/errors'
import { redactUrl, withoutUrl } from '../src/redact'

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

  it('keeps a timeout as it is, since a caller tells one by its type', () => {
    const timeout = new Cause.TimeoutError('Galaxy did not answer within 30 s')

    expect(withoutUrl(timeout, signedUrl)).toBe(timeout)
  })
})
