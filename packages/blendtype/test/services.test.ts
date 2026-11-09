import { Context } from 'effect'
import { describe, expect, it } from 'vitest'
import * as blendtype from '../src/index'

/**
 * #248. Every service id has the `<package>/<ClassName>` shape, so the id
 * names the package and the class it identifies. #245 removed the one
 * exception, the logger tag: blendtype logs through Effect's own logger, so it
 * exports no logging service at all.
 */
describe('service ids', () => {
  const services = Object.entries(blendtype).filter(([, value]) => Context.isTag(value))

  it('takes the <package>/<ClassName> shape', () => {
    expect(blendtype.GalaxyFetch.key).toBe('blendtype/GalaxyFetch')
    expect(blendtype.BlendTypeConfig.key).toBe('blendtype/BlendTypeConfig')
  })

  it('holds for every service the package exports, with no exception left', () => {
    expect(services.map(([name, tag]) => [name, (tag as Context.Tag<unknown, unknown>).key]))
      .toEqual([
        ['BlendTypeConfig', 'blendtype/BlendTypeConfig'],
        ['GalaxyFetch', 'blendtype/GalaxyFetch'],
      ])
  })
})
