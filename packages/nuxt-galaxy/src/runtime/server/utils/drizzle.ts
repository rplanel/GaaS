import { useRuntimeConfig } from '#imports'
import { drizzle } from 'drizzle-orm/postgres-js'
import { Context, Layer } from 'effect'
import postgres from 'postgres'

export { and, eq, or, sql } from 'drizzle-orm'

let db: ReturnType<typeof drizzle> | undefined

/**
 * The server's database, connected to the module's `databaseUrl` option
 * (runtime config `galaxy.drizzle.databaseUrl`), which the migrations plugin
 * reads too. Until #202 the client read `GALAXY_DRIZZLE_DATABASE_URL` alone,
 * so requests ignored the option and its default.
 *
 * Built on the first call, so that importing the file opens no connection
 * pool, and kept, so that the process holds one.
 *
 * An empty URL is refused. Nitro sets an empty
 * `NUXT_GALAXY_DRIZZLE_DATABASE_URL` as `''`, which postgres.js reads as no
 * URL at all, connecting to its own default, localhost:5432, while the
 * migrations plugin skips: requests and migrations would part again.
 */
export function useDrizzle(): ReturnType<typeof drizzle> {
  if (!db) {
    const { galaxy } = useRuntimeConfig()
    const url = galaxy.drizzle.databaseUrl
    if (!url) {
      throw new Error('nuxt-galaxy has no database to connect to: the databaseUrl option is empty. Set NUXT_GALAXY_DRIZZLE_DATABASE_URL where the server runs, or databaseUrl in nuxt.config.')
    }
    db = drizzle({ client: postgres(url) })
  }
  return db
}

export class Drizzle extends Context.Service<
  Drizzle,
  ReturnType<typeof drizzle>
>()('nuxt-galaxy/Drizzle') {
  static readonly layer = Layer.sync(Drizzle, useDrizzle)
}
