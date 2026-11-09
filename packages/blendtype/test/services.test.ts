import { describe, expect, it } from 'vitest'
import { BlendTypeConfig } from '../src/config'
import { GalaxyFetch } from '../src/galaxy'
import { BlendTypeLogger } from '../src/logger'

/**
 * #248. Every service id has the `<package>/<ClassName>` shape, so the id
 * names the package and the class it identifies. BlendTypeLogger is the
 * exception until its own ticket removes it.
 */
describe('service ids', () => {
  it('takes the <package>/<ClassName> shape', () => {
    expect(GalaxyFetch.key).toBe('blendtype/GalaxyFetch')
    expect(BlendTypeConfig.key).toBe('blendtype/BlendTypeConfig')
  })

  it('blendtype\'s logger keeps its id until its own ticket removes it', () => {
    expect(BlendTypeLogger.key).toBe('@blendtype/Logger')
  })
})
