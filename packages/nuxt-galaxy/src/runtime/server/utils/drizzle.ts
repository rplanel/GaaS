import { useRuntimeConfig } from '#imports'
import { drizzle } from 'drizzle-orm/postgres-js'
import { Context, Layer } from 'effect'
import postgres from 'postgres'

export { and, eq, or, sql } from 'drizzle-orm'

let database: ReturnType<typeof drizzle> | undefined

/**
 * The server's database, connected to the module's `databaseUrl` option
 * (runtime config `galaxy.drizzle.databaseUrl`), which the migrations plugin
 * reads too.
 *
 * Built on first use, not when the file is imported: the runtime config,
 * with any `NUXT_GALAXY_DRIZZLE_DATABASE_URL` override, is only read then.
 * Until #202 the client was built on import from `GALAXY_DRIZZLE_DATABASE_URL`
 * alone, so requests ignored the option and its default. Every later call
 * returns the same instance, so the process holds one connection pool.
 */
export function useDrizzle() {
  if (!database) {
    const { galaxy } = useRuntimeConfig()
    database = drizzle({ client: postgres(galaxy.drizzle.databaseUrl) })
  }
  return database
}

export class Drizzle extends Context.Tag('@nuxt-galaxy/Drizzle')<
  Drizzle,
  ReturnType<typeof drizzle>
>() {
  static readonly Live = Layer.sync(Drizzle, useDrizzle)
}
