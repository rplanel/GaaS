import { inspect } from 'node:util'
import { Cause, Effect, Exit } from 'effect'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { UrlFetch, UrlFetchError } from '../../../src/runtime/server/utils/fetch'

const token = 'eyJhbGciOiJIUzI1NiJ9.c2lnbmVkLXVybC10b2tlbg.abcdef0123456789'
const signedUrl = `https://project.supabase.co/storage/v1/object/sign/analysis_files/user/file.txt?token=${token}`

describe('urlFetch', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  // #255. The one URL fetched through this is a storage signed URL, whose
  // query string is an access token, so its failure holds none of it, not
  // even in the rejection it carries, which can quote the URL.
  it('fails without the URL\'s token anywhere in the error, its cause included', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      throw new TypeError(`Failed to parse URL from ${url}`, {
        cause: new Error(`while fetching ${url}`),
      })
    }))

    const exit = await Effect.gen(function* () {
      const fetcher = yield* UrlFetch
      return yield* fetcher(signedUrl)
    }).pipe(
      Effect.provide(UrlFetch.layer),
      Effect.runPromiseExit,
    )

    expect(Exit.isFailure(exit)).toBe(true)
    if (!Exit.isFailure(exit))
      return
    const error = Cause.squash(exit.cause)
    expect(error).toBeInstanceOf(UrlFetchError)
    expect(inspect(error, { depth: 10 })).not.toContain(token)
    expect(Cause.pretty(exit.cause)).toContain('Failed to parse URL from')
    expect(Cause.pretty(exit.cause)).not.toContain(token)
  })
})
