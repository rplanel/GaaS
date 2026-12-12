/**
 * Here rather than beside the browser's test: Nuxt's browser build compiles
 * `definePayloadReducer(...)` to `false && ...`, so only a run outside that
 * build can see whether the plugin registers the server's reducer at all.
 */
import { describe, expect, it, vi } from 'vitest'

const { definePayloadReducer, definePayloadReviver } = vi.hoisted(() => ({
  definePayloadReducer: vi.fn(),
  definePayloadReviver: vi.fn(),
}))

vi.mock('#app', () => ({
  definePayloadPlugin: (setup: unknown) => setup,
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
})
