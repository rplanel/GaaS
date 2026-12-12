import { describe, expect, it } from 'vitest'
import errorPayloadPlugin from '../../../src/runtime/app/plugins/errorPayload'

describe('the error payload plugin in the browser (#302)', () => {
  it('runs before Nuxt\'s own `nuxt:head` in the browser (!308 R7)', async () => {
    // Nuxt orders a plugin from how its file defines it: `definePayloadPlugin`
    // runs at -40, before `nuxt:revive-payload:client` parses the payload at
    // -30; `defineNuxtPlugin` runs at 0, too late. The fixture is a single-page
    // app, so the revive plugin itself is not in its list, and this compares
    // with `nuxt:head` (-20) only: it catches `defineNuxtPlugin`, not an order
    // between -30 and -20. The -40 itself is pinned by `plugins.test.ts` (no
    // `order` on the registration) and `errorPayloadPlugin.test.ts` (none in
    // the file).
    // @ts-expect-error `#build/plugins` is generated, with no declaration.
    const { default: plugins } = await import('#build/plugins') as { default: { _name?: string }[] }
    const ours = plugins.indexOf(errorPayloadPlugin as unknown as { _name?: string })
    const nuxtHead = plugins.findIndex(plugin => plugin._name === 'nuxt:head')

    expect(ours).toBeGreaterThanOrEqual(0)
    expect(nuxtHead).toBeGreaterThanOrEqual(0)
    expect(ours).toBeLessThan(nuxtHead)
  })
})
