import type { DatasetState } from 'blendtype'
import { and, eq } from 'drizzle-orm'
import { Data, Effect } from 'effect'
import { analysisInputs } from '../../../db/schema/galaxy/analysisInputs'
import { datasets } from '../../../db/schema/galaxy/datasets'
import { Drizzle } from '../../drizzle'
import { takeUniqueOrNull } from '../helper'

export class GetAnalysisInputError extends Data.TaggedError('GetAnalysisInputError')<{
  readonly message: string
}> {}

export function getAllAnalysisInputDatasets(analysisId: number, ownerId: string) {
  return Effect.gen(function* () {
    const useDrizzle = yield* Drizzle
    return yield* Effect.tryPromise({
      try: () => useDrizzle
        .select()
        .from(analysisInputs)
        .innerJoin(datasets, eq(datasets.id, analysisInputs.datasetId))
        .where(
          and(
            eq(analysisInputs.analysisId, analysisId),
            eq(datasets.ownerId, ownerId),
          ),
        ),
      catch: error => new GetAnalysisInputError({ message: `Error getting datasets: ${error}` }),
    })
  })
}
export class InsertAnalysisInputError extends Data.TaggedError('InsertAnalysisInputError')<{
  readonly message: string

}> {}

export function insertAnalysisInputEffect(analysisId: number, datasetId: number, state: DatasetState) {
  return Effect.gen(function* () {
    const useDrizzle = yield* Drizzle
    return yield* Effect.tryPromise({
      try: () => useDrizzle
        .insert(analysisInputs)
        .values({
          analysisId,
          datasetId,
          state,
        })
        .returning()
        .onConflictDoNothing()
        .then(takeUniqueOrNull),
      catch: error => new InsertAnalysisInputError({ message: `Error inserting analysis input: ${error}` }),
    })
  })
}
