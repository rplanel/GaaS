/**
 * Here rather than beside the browser's test: Nuxt's browser build compiles
 * `definePayloadReducer(...)` to `false && ...`, so only a run outside that
 * build can see whether the plugin registers the server's reducer at all.
 */
import { describe, expect, it, vi } from 'vitest'

const { definePayloadPlugin, definePayloadReducer, definePayloadReviver } = vi.hoisted(() => ({
  definePayloadPlugin: vi.fn((plugin: unknown) => plugin),
  definePayloadReducer: vi.fn(),
  definePayloadReviver: vi.fn(),
}))

vi.mock('#app', () => ({
  definePayloadPlugin,
  definePayloadReducer,
  definePayloadReviver,
  isNuxtError: (value: unknown) => typeof value === 'object' && value !== null && '__nuxt_error' in value,
}))

describe('the error payload plugin, outside the browser build (#302)', () => {
  it('registers the server\'s reducer and the browser\'s reviver under one name (!308 R6)', async () => {
    const { default: plugin } = await import('../../../src/runtime/app/plugins/errorPayload')
    const { reduceError, reviveError } = await import('../../../src/runtime/app/payload/errorPayload')
    await (plugin as unknown as () => unknown)()

    expect(definePayloadReducer).toHaveBeenCalledWith('Error', reduceError)
    expect(definePayloadReviver).toHaveBeenCalledWith('Error', reviveError)
  })

  it('keeps the order Nuxt gives a payload plugin, -40, before the browser parses the payload at -30 (!308 R7)', async () => {
    // Nuxt reads a plugin's order from its file: a bare function handed to
    // `definePayloadPlugin` gets -40. An object with its own `order` or
    // `enforce`, or a second, metadata argument, would replace it, and any
    // order past -30 leaves the browser parsing the payload with no reviver.
    await import('../../../src/runtime/app/plugins/errorPayload')

    expect(definePayloadPlugin).toHaveBeenCalledTimes(1)
    expect(definePayloadPlugin.mock.calls[0]).toHaveLength(1)
    expect(definePayloadPlugin.mock.calls[0]![0]).toBeTypeOf('function')
  })
})
