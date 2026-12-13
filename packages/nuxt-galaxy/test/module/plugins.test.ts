import { describe, expect, it } from 'vitest'
import { withFixtureNuxt } from './loadFixture'

describe('module app plugins', () => {
  it('registers the payload plugin that lets a failed query\'s error through server rendering (#302)', async () => {
    // Without it, an app on this module answers a whole page with a 500 as
    // soon as one of its queries fails on the server: the reducer's own test
    // cannot see it go missing.
    const plugins = await withFixtureNuxt(options => options.plugins)
    const ours = plugins.find(plugin => (typeof plugin === 'string' ? plugin : plugin.src).includes('plugins/errorPayload'))
    expect(ours).toBeDefined()
    // On both sides: the server reduces, the browser revives (!308 R6).
    const mode = typeof ours === 'string' ? undefined : ours?.mode
    expect(mode ?? 'all').toBe('all')
    // No `order` of its own: a registration's order replaces the -40 Nuxt
    // reads from the file, and past -30 the browser parses the payload before
    // the reviver exists (!308 R7).
    expect(typeof ours === 'string' ? undefined : ours?.order).toBeUndefined()
  })

  it('registers, on the server only, the plugin that logs a query failing while a page renders (#316)', async () => {
    // Its own test runs it by hand, and cannot see it go missing from an app.
    const plugins = await withFixtureNuxt(options => options.plugins)
    const ours = plugins.find(plugin => (typeof plugin === 'string' ? plugin : plugin.src).includes('plugins/ssrQueryErrors'))
    expect(ours).toBeDefined()
    expect(typeof ours === 'string' ? undefined : ours?.mode).toBe('server')
  })
})
