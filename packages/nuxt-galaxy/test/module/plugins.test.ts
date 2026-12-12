import { describe, expect, it } from 'vitest'
import { withFixtureNuxt } from './loadFixture'

describe('module app plugins', () => {
  it('registers the payload plugin that lets a failed query\'s error through server rendering (#302)', async () => {
    // Without it, an app on this module answers a whole page with a 500 as
    // soon as one of its queries fails on the server: the reducer's own test
    // cannot see it go missing.
    const plugins = await withFixtureNuxt(options => options.plugins)
    const sources = plugins.map(plugin => typeof plugin === 'string' ? plugin : plugin.src)
    expect(sources.some(src => src.includes('plugins/errorPayload'))).toBe(true)
  })
})
