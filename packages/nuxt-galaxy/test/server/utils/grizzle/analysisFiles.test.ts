import type { SupabaseClient } from '@supabase/supabase-js'
import type { Database } from '../../../../src/runtime/types/database'
import { Effect, Layer } from 'effect'
import { describe, expect, it } from 'vitest'
import { AnalysisFiles, RemoveAnalysisFilesError } from '../../../../src/runtime/server/utils/grizzle/analysisFiles'
import { ServerSupabaseClient } from '../../../../src/runtime/server/utils/grizzle/supabase'
import { createMockSupabaseClient, expectFailureOf, expectSuccess } from '../../fixtures'

function remove(client: ReturnType<typeof createMockSupabaseClient>, paths: string[]) {
  return Effect.gen(function* () {
    const files = yield* AnalysisFiles
    return yield* files.remove(paths)
  }).pipe(
    Effect.provide(AnalysisFiles.fromClient(client as unknown as SupabaseClient<Database>)),
    Effect.runPromiseExit,
  )
}

describe('analysisFiles', () => {
  it('removes every path from the analysis_files bucket in one call, and answers how many storage removed', async () => {
    // storage answers the objects it removed; one of the two was not the
    // caller's to remove
    const client = createMockSupabaseClient({ storageResult: { data: [{ name: 'h/d1/out.tsv' }], error: null } })

    const exit = await remove(client, ['h/d1/out.tsv', 'h/d2/report.html'])

    expectSuccess(exit, (removed) => {
      expect(removed).toBe(1)
    })

    expect(client.storage.from).toHaveBeenCalledWith('analysis_files')
    const bucket = client.storage.from.mock.results[0]?.value
    expect(bucket.remove).toHaveBeenCalledTimes(1)
    expect(bucket.remove).toHaveBeenCalledWith(['h/d1/out.tsv', 'h/d2/report.html'])
  })

  it('fails with RemoveAnalysisFilesError when storage answers an error', async () => {
    const client = createMockSupabaseClient({ storageResult: { data: null, error: { message: 'storage down' } } })

    const exit = await remove(client, ['h/d1/out.tsv'])

    expectFailureOf(exit, RemoveAnalysisFilesError, (error) => {
      expect(error.message).toBe('storage down')
    })
  })

  // The caller's session, not the service role: the bucket's delete policy
  // stays a guard beside the history's owner filter.
  it('removes through the session of the request it is built for', async () => {
    const client = createMockSupabaseClient({ storageResult: { data: [], error: null } })
    const event = { path: '/api/db/analyses/1' }
    const sessions: unknown[] = []
    const serverSupabaseClient = Layer.succeed(ServerSupabaseClient, ((requestEvent: unknown) => {
      sessions.push(requestEvent)
      return Effect.succeed(client)
    }) as unknown as ServerSupabaseClient['Service'])

    await Effect.gen(function* () {
      const files = yield* AnalysisFiles
      return yield* files.remove(['h/d1/out.tsv'])
    }).pipe(
      Effect.provide(AnalysisFiles.forRequest(event as never).pipe(Layer.provide(serverSupabaseClient))),
      Effect.runPromise,
    )

    expect(sessions).toEqual([event])
    expect(client.storage.from.mock.results[0]?.value.remove).toHaveBeenCalledWith(['h/d1/out.tsv'])
  })
})
