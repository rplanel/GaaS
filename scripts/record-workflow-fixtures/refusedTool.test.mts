import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { GalaxyRefused } from './galaxyGet.mts'
import { refusedToolOrThrow } from './refusedTool.mts'

describe('refusedToolOrThrow', () => {
  it('records a 404 as Galaxy holding no version of the tool', () => {
    const notFound = new GalaxyRefused(404, 'GET api/tools/alerax answered 404: tool not found')
    assert.deepEqual(refusedToolOrThrow(notFound, '1.4.0+galaxy0'), { askedVersion: '1.4.0+galaxy0', status: 404 })
  })

  it('rethrows any other status, so an outage is never recorded as a missing tool', () => {
    for (const status of [400, 403, 500, 502, 503]) {
      const refused = new GalaxyRefused(status, `answered ${status}`)
      assert.throws(() => refusedToolOrThrow(refused, '1.4.0+galaxy0'), (error: unknown) => error === refused, `status ${status}`)
    }
  })

  it('rethrows a failure that is not an answer from Galaxy at all', () => {
    const network = new TypeError('fetch failed')
    assert.throws(() => refusedToolOrThrow(network, '1.4.0+galaxy0'), (error: unknown) => error === network)
  })

  it('rethrows a 404 that did not come from Galaxy\'s answer', () => {
    // Only `galaxyGet` builds a `GalaxyRefused`; something else carrying a
    // `status` of 404 is not Galaxy saying it lacks the tool.
    const lookalike = Object.assign(new Error('not found'), { status: 404 })
    assert.throws(() => refusedToolOrThrow(lookalike, '1.4.0+galaxy0'), (error: unknown) => error === lookalike)
  })
})
