import { Effect, Layer } from 'effect'
import postgres from 'postgres'
import { afterAll, describe, expect, it } from 'vitest'
import { ServerSupabaseClient, uploadFileToStorage } from '../../../src/runtime/server/utils/grizzle/supabase'
import { createMockEvent } from '../fixtures'
import { createServiceRoleClient, DATABASE_URL, missingKeyError, resolvePublishableKey, resolveServiceKey, signInAsNewUser } from './supabaseClients'

/**
 * Who may create a file where in the `analysis_files` bucket (#269): a
 * signed-in user only under a folder named by their own user id. The
 * service-role sync writes under `<history row id>/…`, so a path it will
 * write must not be one a user can create first, or the user reads what the
 * sync later writes into it (!269, R3).
 *
 * The uploads go through a real signed-in user's session and Supabase
 * Storage, so the bucket's insert policy is the one that runs. Without
 * Postgres the file skips, as in CI; with Postgres and no service or
 * publishable key it fails, for the reason `syncOutputDataset.test.ts` gives.
 */

const sql = postgres(DATABASE_URL, { max: 1, connect_timeout: 2, onnotice: () => {} })

async function reachable() {
  try {
    await sql`select 1`
    return true
  }
  catch {
    return false
  }
}

const postgresAnswers = await reachable()
const serviceKey = resolveServiceKey()
const publishableKey = resolvePublishableKey()

afterAll(async () => {
  await sql.end({ timeout: 1 })
})

describe.skipIf(!postgresAnswers)('the analysis_files insert policy', () => {
  it('lets a signed-in user create a file under their own id only', async () => {
    if (serviceKey === undefined) {
      throw missingKeyError('the #269 insert policy test')
    }
    if (publishableKey === undefined) {
      throw missingKeyError('the #269 insert policy test', 'publishable')
    }
    const service = createServiceRoleClient(serviceKey)
    const user = await signInAsNewUser(service, publishableKey)
    let other: Awaited<ReturnType<typeof signInAsNewUser>> | undefined
    const run = crypto.randomUUID()
    const attempts: Record<string, string> = {}
    try {
      other = await signInAsNewUser(service, publishableKey)
      Object.assign(attempts, {
        own: `${user.userId}/${run}/own.txt`,
        otherUsers: `${other.userId}/${run}/planted.txt`,
        syncShaped: `2147483647/${run}/planted.txt`,
        root: `${run}-planted.txt`,
        randomFolder: `${run}/planted.txt`,
      })
      const results = Object.fromEntries(await Promise.all(Object.entries(attempts).map(async ([name, path]) => {
        const { error } = await user.session.storage.from('analysis_files').upload(path, new Blob([name]))
        return [name, error ? 'refused' : 'created'] as const
      })))

      expect(results).toEqual({
        own: 'created',
        otherUsers: 'refused',
        syncShaped: 'refused',
        root: 'refused',
        randomFolder: 'refused',
      })
    }
    finally {
      await service.storage.from('analysis_files').remove(Object.values(attempts))
      await user.deleteUser()
      await other?.deleteUser()
    }
  })

  it('lets the server copy a file through the user\'s session, into the user\'s folder', async () => {
    if (serviceKey === undefined) {
      throw missingKeyError('the #269 insert policy test')
    }
    if (publishableKey === undefined) {
      throw missingKeyError('the #269 insert policy test', 'publishable')
    }
    const service = createServiceRoleClient(serviceKey)
    const user = await signInAsNewUser(service, publishableKey)
    const session = Layer.succeed(ServerSupabaseClient, () => Effect.succeed(user.session))
    let path: string | undefined
    try {
      const uploaded = await uploadFileToStorage(createMockEvent(), 'input.txt', new Blob(['an input'])).pipe(
        Effect.provide(session),
        Effect.runPromise,
      )
      path = uploaded.path

      expect(uploaded.path).toMatch(new RegExp(`^${user.userId}/[0-9a-f-]{36}/input\\.txt$`))
    }
    finally {
      if (path !== undefined)
        await service.storage.from('analysis_files').remove([path])
      await user.deleteUser()
    }
  })
})
