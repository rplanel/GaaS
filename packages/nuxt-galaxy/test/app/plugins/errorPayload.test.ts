import { describe, expect, it } from 'vitest'
import errorPayloadPlugin from '../../../src/runtime/app/plugins/errorPayload'

describe('the error payload plugin in the browser (#302)', () => {
  it('runs before the browser parses the page payload, so the reviver is there when it does (!308 R7)', async () => {
    // Nuxt orders a plugin from how its file defines it: `definePayloadPlugin`
    // runs at -40, before `nuxt:revive-payload:client` parses the payload at
    // -30; `defineNuxtPlugin` runs at 0, too late. The fixture is a single-page
    // app, so the revive plugin itself is not in its list: Nuxt's own
    // `nuxt:head`, at a later order, stands in for it.
    // @ts-expect-error `#build/plugins` is generated, with no declaration.
    const { default: plugins } = await import('#build/plugins') as { default: { _name?: string }[] }
    const ours = plugins.indexOf(errorPayloadPlugin as unknown as { _name?: string })
    const nuxtHead = plugins.findIndex(plugin => plugin._name === 'nuxt:head')

    expect(ours).toBeGreaterThanOrEqual(0)
    expect(nuxtHead).toBeGreaterThanOrEqual(0)
    expect(ours).toBeLessThan(nuxtHead)
  })
})
