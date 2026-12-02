import type { SupabaseClient } from '@supabase/supabase-js'
import type { Database } from '../../../src/runtime/types/database'
import { readFileSync } from 'node:fs'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { parseEnv } from 'node:util'
import { createClient } from '@supabase/supabase-js'

/**
 * What a database test needs to run code through a real service-role
 * Supabase client, as the sync task and the analysis delete do: the
 * database and Supabase URLs, and the service key, found as
 * `createServiceRoleSupabaseClient` finds it. `syncOutputDataset.test.ts`
 * says why the chain is what it is, and pins it to the client's own.
 */

export const DATABASE_URL = process.env.GALAXY_DRIZZLE_DATABASE_URL ?? 'postgresql://postgres:postgres@127.0.0.1:54322/postgres'
export const SUPABASE_URL = process.env.SUPABASE_URL ?? process.env.NUXT_PUBLIC_SUPABASE_URL ?? 'http://127.0.0.1:54321'

/** What `@nuxtjs/supabase` fills `supabase.secretKey` from, first set wins. */
const CONFIG_SECRET_KEY = ['NUXT_SUPABASE_SECRET_KEY', 'SUPABASE_SECRET_KEY', 'SUPABASE_SERVICE_ROLE_KEY']
/** `createServiceRoleSupabaseClient`'s own environment fallbacks, in its order. */
export const CLIENT_FALLBACKS = [
  'NUXT_SUPABASE_SECRET_KEY',
  'SUPABASE_SERVICE_KEY',
  'SUPABASE_SERVICE_ROLE_KEY',
  'NUXT_SUPABASE_SERVICE_KEY',
  'NUXT_SUPABASE_SERVICE_ROLE_KEY',
]
/** What `@nuxtjs/supabase` fills `supabase.serviceKey` from, first set wins. */
const CONFIG_SERVICE_KEY = ['NUXT_SUPABASE_SERVICE_KEY', 'SUPABASE_SERVICE_KEY']

/**
 * Every variable the real chain reads a service key from, in the order it
 * reads them: config `secretKey`, the client's fallbacks, config
 * `serviceKey`. A name read twice keeps its first place.
 */
export const SERVICE_KEY_CHAIN = [...new Set([...CONFIG_SECRET_KEY, ...CLIENT_FALLBACKS, ...CONFIG_SERVICE_KEY])]

/** This package's `.env`, read into memory; empty when there is none. */
function packageEnvFile(): NodeJS.Dict<string> {
  try {
    return parseEnv(readFileSync(fileURLToPath(new URL('../../../.env', import.meta.url)), 'utf8'))
  }
  catch {
    return {}
  }
}

/**
 * The first non-empty value along `SERVICE_KEY_CHAIN` — empty falls
 * through, as the real chain's `||` does — with a variable set in the
 * environment winning over the file's, as Nuxt loads a `.env`.
 */
export function resolveServiceKey(): string | undefined {
  const env = { ...packageEnvFile(), ...process.env }
  return SERVICE_KEY_CHAIN.map(name => env[name]).find(value => value !== undefined && value !== '')
}

/**
 * Why a test that needs the service key fails rather than skip when
 * Postgres answers and no key is found. Names the variables only, never a
 * value.
 */
export function missingServiceKeyError(test: string) {
  return new Error(
    `Postgres answers but no Supabase service key was found, so ${test} cannot run. `
    + `Set one of ${SERVICE_KEY_CHAIN.join(', ')} in the environment or in packages/nuxt-galaxy/.env `
    + '(the local Supabase\'s secret key is in `pnpm supabase:status`), or point GALAXY_DRIZZLE_DATABASE_URL '
    + 'at a closed port to skip the database tests as CI does.',
  )
}

export function createServiceRoleClient(serviceKey: string) {
  return createClient<Database>(SUPABASE_URL, serviceKey, {
    auth: { detectSessionInUrl: false, persistSession: false, autoRefreshToken: false },
  }) as SupabaseClient<Database>
}
