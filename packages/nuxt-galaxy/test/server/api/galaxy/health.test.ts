import { useRuntimeConfig } from '#imports'
import { Layer } from 'effect'
import { describe, expect, it, vi } from 'vitest'

vi.mock('../../../../src/runtime/server/utils/galaxy', () => ({
  useGalaxyLayer: vi.fn(() => Layer.empty),
}))

async function callHandler() {
  const handler = (await import('../../../../src/runtime/server/api/galaxy/health.get')).default
  return handler({} as any)
}

describe('gET /api/galaxy/health', () => {
  // useDrizzle() throws on an empty URL (R4 on !208), so Drizzle.layer dies
  // rather than fails. The banner and the service guard read this endpoint,
  // and a database it cannot reach is the 'down' they already show.
  it('answers down, not 500, when the database URL is empty', async () => {
    const config = useRuntimeConfig()
    vi.mocked(useRuntimeConfig).mockReturnValue({
      ...config,
      galaxy: { ...config.galaxy, drizzle: { databaseUrl: '' } },
    })

    expect(await callHandler()).toEqual({
      status: 'down',
      url: 'https://galaxy.example.com',
      maintenance: null,
    })
  })
})
