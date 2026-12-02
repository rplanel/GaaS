import type { SupabaseClient } from '@supabase/supabase-js'
import type { Database } from '../../../src/runtime/types/database'
import { readFileSync } from 'node:fs'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { parseEnv } from 'node:util'
import { createClient } from '@supabase/supabase-js'

/**
 * What a database test needs to run code through a real Supabase client:
 * the database and Supabase URLs; the service key, found as
 * `createServiceRoleSupabaseClient` finds it, for the client the sync task
 * runs on (`syncOutputDataset.test.ts` says why the chain is what it is, and
 * pins it to the client's own); and the publishable key, for a signed-in
 * user's session, as a request runs on (`deleteAnalysis.test.ts`).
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
  return firstSet(SERVICE_KEY_CHAIN)
}

/**
 * What `@nuxtjs/supabase` reads the publishable key from, first set wins.
 * `deleteAnalysis.test.ts` pins it to the module's own list.
 */
export const PUBLISHABLE_KEY_CHAIN = [
  'NUXT_PUBLIC_SUPABASE_KEY',
  'SUPABASE_KEY',
  'SUPABASE_PUBLISHABLE_KEY',
  'SUPABASE_ANON_KEY',
  'NUXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY',
  'NUXT_PUBLIC_SUPABASE_ANON_KEY',
]

export function resolvePublishableKey(): string | undefined {
  return firstSet(PUBLISHABLE_KEY_CHAIN)
}

function firstSet(chain: readonly string[]): string | undefined {
  const env = { ...packageEnvFile(), ...process.env }
  return chain.map(name => env[name]).find(value => value !== undefined && value !== '')
}

/**
 * Why a test that needs a key fails rather than skip when Postgres answers
 * and no key is found. Names the variables only, never a value.
 */
export function missingKeyError(test: string, key: 'service' | 'publishable' = 'service') {
  const chain = key === 'service' ? SERVICE_KEY_CHAIN : PUBLISHABLE_KEY_CHAIN
  return new Error(
    `Postgres answers but no Supabase ${key} key was found, so ${test} cannot run. `
    + `Set one of ${chain.join(', ')} in the environment or in packages/nuxt-galaxy/.env `
    + '(the local Supabase\'s keys are in `pnpm supabase:status`), or point GALAXY_DRIZZLE_DATABASE_URL '
    + 'at a closed port to skip the database tests as CI does.',
  )
}

export function createServiceRoleClient(serviceKey: string) {
  return createClient<Database>(SUPABASE_URL, serviceKey, {
    auth: { detectSessionInUrl: false, persistSession: false, autoRefreshToken: false },
  }) as SupabaseClient<Database>
}

/**
 * A new user, created through the admin API so that it can sign in, and a
 * client on its session. `deleteUser` takes it back out.
 */
export async function signInAsNewUser(service: SupabaseClient<Database>, publishableKey: string) {
  const email = `delete-test-${crypto.randomUUID()}@gaas.test`
  const password = crypto.randomUUID()
  const { data: created, error: createError } = await service.auth.admin.createUser({ email, password, email_confirm: true })
  if (createError || !created.user)
    throw new Error(`could not create the test user: ${createError?.message}`)
  const session = createClient<Database>(SUPABASE_URL, publishableKey, {
    auth: { detectSessionInUrl: false, persistSession: false, autoRefreshToken: false },
  }) as SupabaseClient<Database>
  const { error: signInError } = await session.auth.signInWithPassword({ email, password })
  if (signInError)
    throw new Error(`could not sign the test user in: ${signInError.message}`)
  return {
    userId: created.user.id,
    session,
    deleteUser: async () => {
      await service.auth.admin.deleteUser(created.user.id)
    },
  }
}
