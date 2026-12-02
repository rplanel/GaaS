import type { SupabaseClient } from '@supabase/supabase-js'
import type { Database } from '../../../../src/runtime/types/database'
import { Effect } from 'effect'
import { describe, expect, it } from 'vitest'
import { AnalysisFiles, RemoveAnalysisFilesError } from '../../../../src/runtime/server/utils/grizzle/analysisFiles'
import { createMockSupabaseClient, expectFailureOf } from '../../fixtures'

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
  it('removes every path from the analysis_files bucket in one call', async () => {
    const client = createMockSupabaseClient({ storageResult: { data: [], error: null } })

    await remove(client, ['h/d1/out.tsv', 'h/d2/report.html'])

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
})
