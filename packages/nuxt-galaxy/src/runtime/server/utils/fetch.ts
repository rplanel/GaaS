// import { useRuntimeConfig } from '#imports'
import { withoutUrl } from 'blendtype'
import { Context, Data, Effect, Layer } from 'effect'

/**
 * A fetch that did not answer. The one URL fetched here is a storage signed
 * URL, whose query string is an access token no log may carry (#255), so
 * neither part holds it: the message leaves the URL out, and the rejection
 * rides as `cause` with the token taken out, since it can quote the URL
 * (undici's "Failed to parse URL from <url>").
 */
export class UrlFetchError extends Data.TaggedError('UrlFetchError')<{
  readonly message: string
  readonly cause: unknown
}> {}

export class UrlFetch extends Context.Service<
  UrlFetch,
  (url: string) => Effect.Effect<Response, UrlFetchError>
>()('nuxt-galaxy/UrlFetch') {
  static readonly layer = Layer.effect(
    UrlFetch,
    Effect.gen(function* () {
      // const config = useRuntimeConfig()
      // const timeout = config.public?.fetchTimeout || 30000

      return (url: string) =>
        Effect.tryPromise({
          // signal: AbortSignal.timeout(timeout),
          try: () => fetch(url),
          catch: error =>
            new UrlFetchError({ message: 'Failed to fetch the URL', cause: withoutUrl(error, url) }),
        })
    }),
  )
}
