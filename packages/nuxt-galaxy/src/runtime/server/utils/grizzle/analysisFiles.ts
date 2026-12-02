import type { SupabaseClient } from '@supabase/supabase-js'
import type { EventHandlerRequest, H3Event } from 'h3'
import type { Database } from '../../../types/database'
import type { ServerSupabaseClientError } from './supabase'
import { Context, Data, Effect, Layer } from 'effect'
import { ServerSupabaseClient } from './supabase'

export class RemoveAnalysisFilesError extends Data.TaggedError('RemoveAnalysisFilesError')<{
  readonly message: string
}> {}

/**
 * Removes `paths` from the `analysis_files` bucket in one call, and answers
 * how many objects storage removed.
 */
function removeFromAnalysisFiles(supabase: SupabaseClient<Database>, paths: readonly string[]) {
  return Effect.gen(function* () {
    const { data, error } = yield* Effect.tryPromise({
      try: () => supabase.storage.from('analysis_files').remove([...paths]),
      catch: e => new RemoveAnalysisFilesError({ message: `Failed to remove analysis files: ${e}` }),
    })
    if (error) {
      return yield* Effect.fail(new RemoveAnalysisFilesError({ message: error.message }))
    }
    return data?.length ?? 0
  })
}

/**
 * The stored files of an analysis's datasets, which deleting the analysis
 * removes (#265).
 *
 * A request removes them through the caller's own session, so the bucket's
 * delete policy (the object's `owner` is the caller) stays a second guard
 * beside the history's owner filter the paths were read under. The sync
 * sets an output's `owner` to the dataset's owner after it uploads it, and
 * a Datasets-page file is the caller's own upload. Storage answers a
 * removal its policies filter out with no error and nothing removed, so
 * `remove` answers how many it removed, for the caller to compare.
 */
export class AnalysisFiles extends Context.Service<AnalysisFiles, {
  readonly remove: (paths: readonly string[]) => Effect.Effect<number, RemoveAnalysisFilesError | ServerSupabaseClientError>
}>()('nuxt-galaxy/AnalysisFiles') {
  /** The service on the session of the request `event` carries. */
  static forRequest(event: H3Event<EventHandlerRequest>) {
    return Layer.effect(AnalysisFiles, Effect.gen(function* () {
      const createSupabase = yield* ServerSupabaseClient
      return AnalysisFiles.of({
        remove: paths => createSupabase(event).pipe(
          Effect.flatMap(supabase => removeFromAnalysisFiles(supabase, paths)),
        ),
      })
    }))
  }

  /** The service on a client the caller already holds, as a test does. */
  static fromClient(supabase: SupabaseClient<Database>) {
    return Layer.succeed(AnalysisFiles, AnalysisFiles.of({
      remove: paths => removeFromAnalysisFiles(supabase, paths),
    }))
  }
}
