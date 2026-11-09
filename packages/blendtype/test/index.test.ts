import type { CapturedLogEntry } from './fixtures'
import { Cause, Effect, Option } from 'effect'
import { describe, expect, it } from 'vitest'
import { BlendTypeConfig, makeConfigLayer } from '../src/config'
import { GalaxyServiceUnavailable, toGalaxyServiceUnavailable } from '../src/galaxy'
import { createLogEntryCaptureLayer } from './fixtures'

describe('makeConfigLayer', () => {
  it('should create a layer that provides BlendTypeConfig', () =>
    Effect.gen(function* () {
      const config = yield* BlendTypeConfig
      expect(config.apiKey).toBe('my-key')
      expect(config.url).toBe('https://galaxy.example.com')
    }).pipe(
      Effect.provide(makeConfigLayer({ apiKey: 'my-key', url: 'https://galaxy.example.com' })),
      Effect.runPromise,
    ))

  it('announces itself through Effect\'s logger', async () => {
    const entries: CapturedLogEntry[] = []

    await Effect.gen(function* () {
      yield* BlendTypeConfig
    }).pipe(
      Effect.provide(makeConfigLayer({ apiKey: 'my-key', url: 'https://galaxy.example.com' })),
      Effect.provide(createLogEntryCaptureLayer(entries)),
      Effect.runPromise,
    )

    expect(entries).toEqual([{ level: 'INFO', message: 'initialized', annotations: {} }])
  })
})

describe('toGalaxyServiceUnavailable', () => {
  it('should map Service Unavailable errors to GalaxyServiceUnavailable', async () => {
    const effect = Effect.fail(
      Object.assign(new Error('Service Unavailable'), { statusCode: 503 }),
    ).pipe(
      toGalaxyServiceUnavailable,
    )

    const exit = await Effect.runPromiseExit(effect)
    expect(exit._tag).toBe('Failure')
    const error = exit._tag === 'Failure' ? Cause.findErrorOption(exit.cause) : Option.none()
    expect(Option.getOrUndefined(error)).toBeInstanceOf(GalaxyServiceUnavailable)
    expect(Option.getOrUndefined(error)).toMatchObject({ message: 'Galaxy service is unavailable' })
  })

  it('should pass through non-Service-Unavailable errors unchanged', async () => {
    const originalError = new Error('404 Not Found')
    const effect = Effect.fail(originalError).pipe(
      toGalaxyServiceUnavailable,
    )

    const exit = await Effect.runPromiseExit(effect)
    expect(exit._tag).toBe('Failure')
    const error = exit._tag === 'Failure' ? Cause.findErrorOption(exit.cause) : Option.none()
    expect(Option.getOrUndefined(error)).toBe(originalError)
  })

  it('should not affect successful effects', async () => {
    const effect = Effect.succeed('ok').pipe(
      toGalaxyServiceUnavailable,
    )

    const result = await Effect.runPromise(effect)
    expect(result).toBe('ok')
  })
})
