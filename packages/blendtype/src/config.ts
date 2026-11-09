import { Context, Data, Effect, Layer } from 'effect'
import { blendTypeLog } from './logger'

export interface BlendTypeConfigImpl {
  apiKey: string
  url: string
  /**
   * Time limit on one Galaxy call, in milliseconds, unset by default
   * (#238). When set, `galaxyCall` wraps the call with `Effect.timeout`:
   * the interruption aborts the call's HTTP request through the signal
   * Effect hands a running `tryPromise`, and the call fails with the
   * operation's own domain error, the `TimeoutException` as its cause.
   *
   * A value that is not a positive finite number — `0`, a negative number,
   * `NaN` — reads as no limit, ofetch's own convention for `timeout` (R7
   * of the !255 first review), so a `Number(process.env…)` of an unset
   * variable cannot fail every call at once.
   *
   * A streamed download resolves when its headers arrive, so its body has a
   * limit of its own: Galaxy may send nothing for at most this long while a
   * read waits, or the stream fails with that same error and its request is
   * aborted. A body that keeps sending is never cut off.
   *
   * Not ofetch's `timeout` option, which ofetch ignores once a request
   * carries a signal. Request handlers keep it unset — a limit for them is
   * a separate decision; only the sync turns it on.
   */
  callTimeoutMs?: number
}

export class NoConfigError extends Data.TaggedError('NoConfigError')<{
  readonly message: string
}> {}

export class BlendTypeConfig extends Context.Tag('blendtype/BlendTypeConfig')<BlendTypeConfig, BlendTypeConfigImpl>() {}

export function makeConfigLayer(config: BlendTypeConfigImpl) {
  return Layer.effect(
    BlendTypeConfig,
    Effect.succeed(config).pipe(
      Effect.tap(() => blendTypeLog('info', 'initialized')),
    ),
  )
}
