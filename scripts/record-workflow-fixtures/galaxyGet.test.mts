import type { TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { galaxyGet, GalaxyRefused } from './galaxyGet.mts'
import { refusedToolOrThrow } from './refusedTool.mts'

const toolPath = 'api/tools/alerax?io_details=true&tool_version=1.4.0%2Bgalaxy0'

/**
 * Stand in for Galaxy for one test: `fetch` answers `response` and records
 * what it was asked. `t.mock` restores the real `fetch` when the test ends, so
 * no test reaches the network.
 */
function galaxyAnswers(t: TestContext, response: Response) {
  const asked: { url: string, headers: Record<string, string> }[] = []
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    asked.push({ url, headers: init?.headers as Record<string, string> })
    return response
  })
  return asked
}

async function refusal(call: Promise<unknown>): Promise<GalaxyRefused> {
  const error = await call.then(() => undefined, (error: unknown) => error)
  assert.ok(error instanceof GalaxyRefused, `expected a GalaxyRefused, got ${String(error)}`)
  return error
}

describe('galaxyGet', () => {
  it('returns the parsed body of a 2xx answer, asking with the key', async (t) => {
    const asked = galaxyAnswers(t, Response.json({ id: 'alerax', version: '1.4.0+galaxy0' }))
    const tool = await galaxyGet<{ id: string }>('https://galaxy.example/', 'k3y', toolPath)
    assert.deepEqual(tool, { id: 'alerax', version: '1.4.0+galaxy0' })
    assert.deepEqual(asked, [{
      url: `https://galaxy.example/${toolPath}`,
      headers: { 'x-api-key': 'k3y', 'accept': 'application/json' },
    }])
  })

  it('carries Galaxy\'s 404, which the recorder writes down as a missing tool', async (t) => {
    galaxyAnswers(t, new Response('tool not found', { status: 404 }))
    const refused = await refusal(galaxyGet('https://galaxy.example', undefined, toolPath))
    assert.equal(refused.status, 404)
    assert.match(refused.message, /answered 404: tool not found/)
    assert.deepEqual(refusedToolOrThrow(refused, '1.4.0+galaxy0'), { askedVersion: '1.4.0+galaxy0', status: 404 })
  })

  it('carries Galaxy\'s 503, which stops the recording instead of being written down', async (t) => {
    galaxyAnswers(t, new Response('service unavailable', { status: 503 }))
    const refused = await refusal(galaxyGet('https://galaxy.example', undefined, toolPath))
    assert.equal(refused.status, 503)
    assert.throws(() => refusedToolOrThrow(refused, '1.4.0+galaxy0'), (error: unknown) => error === refused)
  })
})
