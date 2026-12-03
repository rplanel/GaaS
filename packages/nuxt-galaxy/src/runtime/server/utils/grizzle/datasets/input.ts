import type { DatasetState, GalaxyDataset } from 'blendtype'
import { and, eq } from 'drizzle-orm'
import { Data, Effect } from 'effect'
import { analysisInputs } from '../../../db/schema/galaxy/analysisInputs'
import { datasets } from '../../../db/schema/galaxy/datasets'
import { Drizzle } from '../../drizzle'
import { takeUniqueOrNull } from '../helper'
import { galaxyMetadataOf } from '../sync/datasetMetadata'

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

export class UpdateInputDatasetError extends Data.TaggedError('UpdateInputDatasetError')<{
  readonly message: string
}> {}

/**
 * Writes Galaxy's metadata of the dataset an input was given onto that
 * dataset's row, as the start reads it (#291). The row was written at upload
 * with an extension alone, and the sync reads again only the inputs whose
 * state has not ended, so an input already `ok` at the start gets its
 * metadata here or never.
 */
export function updateInputDatasetMetadataEffect(datasetId: number, galaxyDataset: GalaxyDataset) {
  return Effect.gen(function* () {
    const useDrizzle = yield* Drizzle
    return yield* Effect.tryPromise({
      try: () => useDrizzle
        .update(datasets)
        .set({ galaxyMetadata: galaxyMetadataOf(galaxyDataset) })
        .where(eq(datasets.id, datasetId)),
      catch: error => new UpdateInputDatasetError({ message: `Error updating the input dataset's metadata: ${error}` }),
    })
  })
}
