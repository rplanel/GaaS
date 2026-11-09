import type { GalaxyHealth } from '../../../types/nuxt-galaxy'
import { useRuntimeConfig } from '#imports'
import { Effect } from 'effect'
import { defineEventHandler } from 'h3'
import { Drizzle } from '../../utils/drizzle'
import { runGalaxyEffect } from '../../utils/evlog-effect'
import { checkGalaxyHealthEffect } from '../../utils/health'

export default defineEventHandler(async (event): Promise<GalaxyHealth> => {
  const { public: { galaxy: { url } } } = useRuntimeConfig()

  const down = { status: 'down' as const, maintenance: null }

  const result = await runGalaxyEffect(event, checkGalaxyHealthEffect().pipe(
    Effect.provide(Drizzle.layer),
    Effect.catchAll(() => Effect.succeed(down)),
    // Drizzle.layer dies, rather than fails, on an empty database URL
    // (useDrizzle throws); that is a database the server cannot reach too.
    Effect.catchAllDefect(() => Effect.succeed(down)),
  ))

  return {
    status: result.status,
    url,
    maintenance: result.maintenance,
  }
})
