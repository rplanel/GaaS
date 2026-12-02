import type { SupabaseClient } from '@supabase/supabase-js'
import type { Database } from '../../../types/database'
import type { ServerSupabaseClientError } from './supabase'
import { Context, Data, Effect, Layer } from 'effect'
import { createServiceRoleSupabaseClient } from './supabase'

export class RemoveAnalysisFilesError extends Data.TaggedError('RemoveAnalysisFilesError')<{
  readonly message: string
}> {}

/** Removes `paths` from the `analysis_files` bucket in one call. */
export function removeFromAnalysisFiles(supabase: SupabaseClient<Database>, paths: readonly string[]) {
  return Effect.gen(function* () {
    const { error } = yield* Effect.tryPromise({
      try: () => supabase.storage.from('analysis_files').remove([...paths]),
      catch: e => new RemoveAnalysisFilesError({ message: `Failed to remove analysis files: ${e}` }),
    })
    if (error) {
      return yield* Effect.fail(new RemoveAnalysisFilesError({ message: error.message }))
    }
  })
}

/**
 * The stored files of an analysis's datasets, which deleting the analysis
 * removes (#265).
 *
 * It removes them with the service role, not the caller's session: the sync
 * uploads an analysis's outputs with the service role, so those objects have
 * no `owner`, and the bucket's delete policy lets a user remove only the
 * objects they own. Storage answers a removal its policies filter out with
 * no error and nothing removed, so the session client would leak them
 * silently. The caller's right to the paths is settled before: they are read
 * from the datasets of a history the caller owns.
 */
export class AnalysisFiles extends Context.Service<AnalysisFiles, {
  readonly remove: (paths: readonly string[]) => Effect.Effect<void, RemoveAnalysisFilesError | ServerSupabaseClientError>
}>()('nuxt-galaxy/AnalysisFiles') {
  static readonly layer = Layer.succeed(AnalysisFiles, AnalysisFiles.of({
    remove: paths => createServiceRoleSupabaseClient().pipe(
      Effect.flatMap(supabase => removeFromAnalysisFiles(supabase, paths)),
    ),
  }))

  /** The service on a client the caller already holds, as a test does. */
  static fromClient(supabase: SupabaseClient<Database>) {
    return Layer.succeed(AnalysisFiles, AnalysisFiles.of({
      remove: paths => removeFromAnalysisFiles(supabase, paths),
    }))
  }
}
