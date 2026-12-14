import type { GalaxyInvocation, GalaxyWorkflowInput, GalaxyWorkflowParameters } from 'blendtype'
import type { NewAnalysis } from '../../../types/nuxt-galaxy'
import type { AnalysisDatamap } from '../analysisBody'
import type { WorkflowSnapshot } from './analysisMonitoring'
import type { WorkflowParameterInputs } from './workflowInputs'
import * as bt from 'blendtype'
import { and, eq, inArray, isNotNull, or, sql } from 'drizzle-orm'
import { Data, Effect } from 'effect'
import { analyses } from '../../db/schema/galaxy/analyses'
import { datasets } from '../../db/schema/galaxy/datasets'
import { histories } from '../../db/schema/galaxy/histories'
import { uploadedDatasets } from '../../db/schema/galaxy/uploadedDatasets'
import { Drizzle } from '../drizzle'
import { AnalysisFiles } from './analysisFiles'
import { finalizeAnalysisMonitoringEffect, insertAnalysisMonitoringEffect } from './analysisMonitoring'
import { insertAnalysisInputEffect, updateInputDatasetMetadataEffect } from './datasets/input'
import { takeExactlyOne, takeUniqueOrNull } from './helper'
import { describeNotAnInvocation, isGalaxyInvocation } from './invocationShape'
import { UNFINISHED_INVOCATION_STATES } from './sync/unfinished'

export { isInvocationTerminalState } from './analysisMonitoring'

/**
 * The Galaxy workflow an analysis starts, pinned to one revision.
 *
 * Galaxy runs the latest revision of a stored workflow unless the invocation
 * names one, and every save in its editor appends a revision, so before #48 a
 * save after the row was written changed what the next analysis ran, under
 * the same name and version. The revision is the one the workflow row is
 * pinned to, stored on it as `revision`: the `version` its export carried
 * when the row was written.
 */
export interface GalaxyWorkflowToRun {
  readonly galaxyId: string
  readonly revision: number
}

/**
 * The dataset an input step of an analysis is given: the Galaxy dataset the
 * invocation names, and the row GaaS stores it in, which the analysis input
 * is recorded against.
 *
 * The row stays on this side. Galaxy is sent `{ id, src }` alone: from 25.0
 * its `DataRequestHda` is a strict model, and 26.1 refuses an invocation
 * whose dataset input carries any other key (#293).
 */
export interface AnalysisInputDataset {
  readonly galaxyId: string
  readonly datasetId: number
}

/** The datasets an analysis is started with, by input step. */
export type AnalysisInputDatasets = Record<string, AnalysisInputDataset>

/**
 * Galaxy took the invocation, and answered the read of it with something
 * that is not one — a maintenance or proxy page above all (#261).
 */
export class NotAnInvocationError extends Data.TaggedError('NotAnInvocationError')<{
  readonly message: string
}> { }

export function runAnalysis(
  analysisName: string,
  galaxyHistoryId: string,
  workflow: GalaxyWorkflowToRun,
  historyId: number,
  workflowId: number,
  ownerId: string,
  inputs: AnalysisInputDatasets,
  parameters: GalaxyWorkflowParameters,
  // stored on the row as the request sent it — copying an analysis reads it
  // back — so it is typed by what a request may send, not by `blendtype`'s
  // `Datamap`, whose entries require an `id` and `name` no request carries
  datamap: AnalysisDatamap,
  workflowSnapshot?: WorkflowSnapshot,
  // The value each workflow parameter was given, by step (#324): kept in
  // `parameters` as `{ input: <value> }`, which is what the row stores and a
  // copy reads back, and sent to Galaxy bare under `inputs`, as its 26.1
  // schema documents. `workflowParameterInputsOf` reads them out.
  workflowParameters: WorkflowParameterInputs = { steps: [], values: {} },
) {
  return Effect.gen(function* () {
    const galaxyInputs: GalaxyWorkflowInput = {
      ...Object.fromEntries(
        Object.entries(inputs).map(([step, { galaxyId }]) => [step, { id: galaxyId, src: 'hda' } as const]),
      ),
      ...workflowParameters.values,
    }
    // Sent once, under `inputs`: Galaxy reads the `parameters` spelling of
    // the same value too, and two spellings of one value are one too many.
    // One left empty is sent under neither, so Galaxy takes its default.
    const parameterSteps = new Set(workflowParameters.steps)
    const galaxyParameters = Object.fromEntries(
      Object.entries(parameters).filter(([step]) => !parameterSteps.has(step)),
    ) as GalaxyWorkflowParameters
    const galaxyInvocation = yield* bt.invokeWorkflowEffect(
      galaxyHistoryId,
      workflow.galaxyId,
      galaxyInputs,
      galaxyParameters,
      workflow.revision,
    )

    const results: {
      id: undefined | number
      inputIds: number[] | undefined

    } = {
      id: undefined,
      inputIds: undefined,

    }
    const invocation = yield* bt.getInvocationEffect(galaxyInvocation.id)
    // stored on the row below and read by every later sync, so an answer
    // that is not an invocation fails the start before any row is written
    // (#261), as #260 made it fail a sync; the caller's compensation then
    // takes the prepared history back out. The caller reads the message, so
    // what Galaxy sent goes to the log only.
    if (!isGalaxyInvocation(invocation)) {
      yield* Effect.logError('invocation answer is not an invocation').pipe(
        Effect.annotateLogs({
          galaxyInvocationId: galaxyInvocation.id,
          galaxyAnswer: describeNotAnInvocation(invocation),
        }),
      )
      return yield* Effect.fail(new NotAnInvocationError({
        message: 'Galaxy did not confirm that the analysis started',
      }))
    }
    const newAnalysis = {
      name: analysisName,
      historyId,
      workflowId,
      // kept on the row beside `workflow_id`: the row it points at says which
      // revision the version pins, this says which one this analysis ran, and
      // the two stop agreeing the day the version row moves on
      workflowRevision: workflow.revision,
      state: galaxyInvocation.state,
      galaxyId: galaxyInvocation.id,
      ownerId,
      parameters,
      datamap,
      invocation,
    }
    // no guard on the insert: `insertAnalysis` takes its row with
    // `takeExactlyOne`, so a zero-row insert is refused there (#31) and the
    // `if (insertedAnalysis)` that used to wrap this block was unreachable
    const { insertedId: insertedAnalysisId } = yield* insertAnalysis(newAnalysis, workflowSnapshot)
    results.id = insertedAnalysisId
    const analysisInputs = yield* Effect.all(
      Object.values(inputs).map(({ galaxyId: galaxyDatasetId, datasetId }) => {
        return Effect.gen(function* () {
          const dataset = yield* bt.getDatasetEffect(galaxyDatasetId, galaxyHistoryId)
          // The metadata first, as the sync writes it before the state: an
          // input is never recorded `ok` over a dataset row that lacks it
          // (#291).
          yield* updateInputDatasetMetadataEffect(datasetId, dataset)
          return yield* insertAnalysisInputEffect(
            insertedAnalysisId,
            datasetId,
            dataset.state,
          )
        })
      }),
    )
    results.inputIds = analysisInputs
      .filter(input => input !== undefined && input !== null)
      .map(({ id }) => id)
    return results
  })
}

export class DeleteAnalysisError extends Data.TaggedError('DeleteAnalysisError')<{
  readonly message: string
}> { }
/**
 * The caller has no analysis of that id: none exists, or it is another
 * owner's, which the caller is not told apart. A delete answers it as 404, not
 * as the failed write `DeleteAnalysisError` names (#206).
 */
export class AnalysisNotFoundError extends Data.TaggedError('AnalysisNotFoundError')<{
  readonly message: string
}> { }
/**
 * Deletes the caller's analysis: its Galaxy history first, then, in one
 * transaction, its monitoring outcome finalized and its history row deleted,
 * then the stored files that were the analysis's own.
 *
 * The history row is what goes, not the analysis row (#265): the foreign
 * keys cascade a history delete to its analysis, its jobs, its datasets and
 * their input and output links, and never the other way, so deleting the
 * analysis row left all of them behind. A history belongs to at most one
 * analysis (`analyses.history_id` is unique).
 *
 * Its own files are read before Galaxy is asked for anything, so a failed
 * read leaves both sides as they were. They go after the commit, not before:
 * removing a file cascades to its dataset row, so a transaction that failed
 * after the removal would leave a live analysis with no files. A file
 * anything else points at is not the analysis's own, whatever kind of row
 * points at it: a Datasets-page file one of its inputs is, and a file a
 * dataset row of another history names (an input a request took from
 * another analysis's outputs). A failed removal is logged and does not fail
 * the delete, since the analysis is gone either way and leftover files are
 * a leak no user sees.
 *
 * Answers the deleted analysis row, as the endpoint does.
 */
export function deleteAnalysis(
  analysisId: number,
  ownerId: string,
) {
  return Effect.gen(function* () {
    const useDrizzle = yield* Drizzle
    const historyAnalysis = yield* getHistoryAnalysis(analysisId, ownerId)
    if (!historyAnalysis) {
      return yield* Effect.fail(new AnalysisNotFoundError({ message: 'Analysis not found' }))
    }
    const historyId = historyAnalysis.histories.id
    const storedFiles = yield* Effect.tryPromise({
      try: () => useDrizzle
        .select({ storagePath: datasets.storagePath })
        .from(datasets)
        .where(and(
          eq(datasets.historyId, historyId),
          isNotNull(datasets.storagePath),
          sql`not exists (select 1 from ${uploadedDatasets} where ${uploadedDatasets.storageObjectId} = ${datasets.storageObjectId})`,
          sql`not exists (select 1 from ${datasets} as other where other.storage_object_id = ${datasets.storageObjectId} and other.history_id <> ${historyId})`,
        )),
      catch: error => new DeleteAnalysisError({ message: `Error reading the analysis files: ${error}` }),
    })
    yield* bt.deleteHistoryEffect(historyAnalysis.histories.galaxyId)
    const paths = [...new Set(storedFiles.flatMap(({ storagePath }) => storagePath ? [storagePath] : []))]
    const { finalizedRow, analysisRows, historyDeleted } = yield* Effect.tryPromise({
      try: () => useDrizzle.transaction(async (tx) => {
        // First finalize a stranded `pending` monitoring row to
        // `cancelled` while `analysis_id` is still set (D-08: the
        // `ON DELETE SET NULL` FK would null it after the cascade), then
        // delete the history row, which takes the analysis with it — both
        // atomically on this `tx` (D-07).
        const finalizedRow = await finalizeAnalysisMonitoringEffect(
          analysisId,
          ownerId,
          tx,
        ).pipe(Effect.runPromise)
        const analysisRows = await tx
          .select()
          .from(analyses)
          .where(and(eq(analyses.id, analysisId), eq(analyses.ownerId, ownerId)))
        const deletedHistories = await tx
          .delete(histories)
          .where(and(eq(histories.id, historyId), eq(histories.ownerId, ownerId)))
          .returning({ id: histories.id })
        return { finalizedRow, analysisRows, historyDeleted: deletedHistories.length > 0 }
      }),
      catch: error => new DeleteAnalysisError({ message: `Error deleting analysis: ${error}` }),
    })
    // Another delete of the same analysis can pass the lookup too, and remove
    // the history first: then this one deletes nothing, and the analysis is
    // gone.
    if (!historyDeleted) {
      return yield* Effect.fail(new AnalysisNotFoundError({ message: 'Analysis not found' }))
    }
    // Emit from the deleteAnalysis Effect scope (under runGalaxyEffect's evlog
    // layers), symmetric with the sync task's 'monitoring outcome updated', only
    // when a row was actually finalised (D-09: a no-op stays silent).
    if (finalizedRow) {
      yield* Effect.logInfo('monitoring outcome finalized', { analysisId, ownerId, outcome: 'cancelled' })
    }
    if (paths.length > 0) {
      const files = yield* AnalysisFiles
      // The error's tag, not its cause: a storage error's message can name
      // a path, and the paths are the user's file names.
      yield* files.remove(paths).pipe(
        // Storage removes only what the caller's session may delete and
        // answers the rest with no error: a file with no `owner` is one.
        Effect.flatMap(removed => removed < paths.length
          ? Effect.logWarning('analysis files partly removed').pipe(
              Effect.annotateLogs({ analysisId, paths: paths.length, removed }),
            )
          : Effect.void),
        Effect.catch(error => Effect.logError('analysis files not removed').pipe(
          Effect.annotateLogs({ analysisId, paths: paths.length, error: error._tag }),
        )),
      )
    }
    return analysisRows
  })
}

export class InsertAnalysisError extends Data.TaggedError('InsertAnalysisError')<{
  readonly message: string
}> { }

export function insertAnalysis(analysis: NewAnalysis, workflowSnapshot?: WorkflowSnapshot) {
  return Effect.gen(function* () {
    const useDrizzle = yield* Drizzle
    return yield* Effect.tryPromise({
      try: () => useDrizzle.transaction(async (tx) => {
        const inserted = await tx
          .insert(analyses)
          .values(analysis)
          .returning({ insertedId: analyses.id })
          .then(takeExactlyOne)
        // Delegate the monitoring insert to the canonical helper, running it on
        // the passed `tx` (D-03/D-04). The helper is an Effect that yields
        // `Drizzle`; provide that service with the same `tx` client so it never
        // opens a separate connection — keeping both writes atomic in this
        // transaction. (The provided service is inert: the helper uses `tx`
        // directly, so D-04 holds.)
        await insertAnalysisMonitoringEffect(
          inserted.insertedId,
          analysis.ownerId,
          analysis.workflowId,
          analysis.name,
          analysis.galaxyId,
          workflowSnapshot,
          tx,
        ).pipe(
          Effect.provideService(Drizzle, tx as unknown as Drizzle['Service']),
          Effect.runPromise,
        )
        return inserted
      }),
      catch: error => new InsertAnalysisError({ message: `Error inserting analysis: ${error}` }),
    })
  })
}

export class GetAnalysisError extends Data.TaggedError('GetAnalysisError')<{
  readonly message: string
}> { }

export function updateAnalysisState(analysisId: number, invocation: GalaxyInvocation, ownerId: string) {
  return Effect.gen(function* () {
    const drizzle = yield* Drizzle
    return yield* Effect.tryPromise({
      try: () => drizzle
        .update(analyses)
        .set({ state: invocation.state, invocation })
        .where(
          and(
            eq(analyses.id, analysisId),
            eq(analyses.ownerId, ownerId),
          ),
        ),
      catch: error => new GetAnalysisError({ message: `Error updating analysis state: ${error}` }),
    })
  })
}

export class UpdateAnalysisIsSyncError extends Data.TaggedError('UpdateAnalysisIsSyncError')<{
  readonly message: string
}> { }

/**
 * #237. Store on the analysis row that its owner asked for a sync, with the
 * database's own clock: the request must outlive the task run that drops it
 * and a server restart. This is the one write the on-demand endpoint makes
 * to the row — a request is not sync state, so it writes nothing else and
 * the task stays the sole mutator of every other sync column.
 */
export class MarkSyncRequestedError extends Data.TaggedError('MarkSyncRequestedError')<{
  readonly message: string
}> { }

export function markAnalysisSyncRequested(analysisId: number) {
  return Effect.gen(function* () {
    const drizzle = yield* Drizzle
    return yield* Effect.tryPromise({
      try: () => drizzle
        .update(analyses)
        .set({ syncRequestedAt: sql`now()` })
        .where(eq(analyses.id, analysisId)),
      catch: error => new MarkSyncRequestedError({ message: `Error marking a sync as requested: ${error}` }),
    })
  })
}

/**
 * #309. A **Galaxy event** named these histories (Galaxy's encoded ids): set
 * a Sync request on each analysis they belong to whose last sync succeeded,
 * with the database's clock, as the analysis page's request is set. An
 * analysis with failed attempts behind it is left to its backoff (ADR 0012),
 * and a history GaaS does not know matches nothing. Answers how many
 * requests it set. Setting one already set moves it later, which is what a
 * change during a sync needs: the sync in flight may have read Galaxy before
 * it, so the request survives that sync for the run after.
 */
export class RequestSyncForGalaxyHistoriesError extends Data.TaggedError('RequestSyncForGalaxyHistoriesError')<{
  readonly message: string
}> {}

export function requestSyncForGalaxyHistories(galaxyHistoryIds: ReadonlyArray<string>) {
  return Effect.gen(function* () {
    if (galaxyHistoryIds.length === 0) {
      return 0
    }
    const drizzle = yield* Drizzle
    const requested = yield* Effect.tryPromise({
      try: () => drizzle
        .update(analyses)
        .set({ syncRequestedAt: sql`now()` })
        .from(histories)
        .where(and(
          eq(analyses.historyId, histories.id),
          inArray(histories.galaxyId, [...galaxyHistoryIds]),
          eq(analyses.syncAttempts, 0),
        ))
        .returning({ id: analyses.id }),
      catch: error => new RequestSyncForGalaxyHistoriesError({ message: `Error requesting a sync for a Galaxy event: ${error instanceof Error ? error.message : String(error)}` }),
    })
    return requested.length
  })
}

/**
 * #310. Galaxy's event stream (re)connected, and Galaxy resends nothing it
 * sent while GaaS was disconnected: set a Sync request on every unfinished
 * analysis (not yet synced, or in an unfinished invocation state, as the
 * schedule reads it) whose last sync succeeded, with the database's clock.
 * An analysis with failed attempts behind it is left to its backoff, as for
 * an event (ADR 0012). Answers how many requests it set.
 */
export class RequestSyncForUnfinishedAnalysesError extends Data.TaggedError('RequestSyncForUnfinishedAnalysesError')<{
  readonly message: string
}> {}

export const requestSyncForUnfinishedAnalyses = Effect.gen(function* () {
  const drizzle = yield* Drizzle
  const requested = yield* Effect.tryPromise({
    try: () => drizzle
      .update(analyses)
      .set({ syncRequestedAt: sql`now()` })
      .where(and(
        or(eq(analyses.isSync, false), inArray(analyses.state, [...UNFINISHED_INVOCATION_STATES])),
        eq(analyses.syncAttempts, 0),
      ))
      .returning({ id: analyses.id }),
    catch: error => new RequestSyncForUnfinishedAnalysesError({ message: `Error requesting a sync for every unfinished analysis on a Galaxy events connect: ${error instanceof Error ? error.message : String(error)}` }),
  })
  return requested.length
})

export function updateAnalysisIsSync(isSync: boolean, analysisId: number, ownerId: string) {
  return Effect.gen(function* () {
    const useDrizzle = yield* Drizzle
    return yield* Effect.tryPromise({
      try: () => useDrizzle
        .update(analyses)
        .set({ isSync })
        .where(and(eq(analyses.id, analysisId), eq(analyses.ownerId, ownerId)))
        .returning({ updatedState: analyses.state })
        .then(takeUniqueOrNull),
      catch: error => new UpdateAnalysisIsSyncError({ message: `Error updating analysis state: ${error}` }),
    })
  })
}

export function getAllAnalyses(ownerId: string) {
  return Effect.gen(function* () {
    const useDrizzle = yield* Drizzle
    return yield* Effect.tryPromise({
      try: () => {
        return useDrizzle
          .select()
          .from(analyses)
          .where(eq(analyses.ownerId, ownerId))
      },
      catch: error => new GetAnalysisError({ message: `Error getting all analyses: ${error}` }),
    })
  })
}

export function getWorkflowAnalyses(workflowId: number, ownerId: string) {
  return Effect.gen(function* () {
    const useDrizzle = yield* Drizzle
    return yield* Effect.tryPromise({
      try: () => useDrizzle
        .select()
        .from(analyses)
        .where(
          and(
            eq(analyses.workflowId, workflowId),
            eq(analyses.ownerId, ownerId),
          ),
        ),
      catch: error => new GetAnalysisError({ message: `Error getting workflow analyses: ${error}` }),
    })
  })
}

export class GetHistoryAnalysisError extends Data.TaggedError('GetHistoryAnalysisError')<{
  readonly message: string
}> { }

export function getHistoryAnalysis(analysisId: number, ownerId: string) {
  return Effect.gen(function* () {
    const useDrizzle = yield* Drizzle
    return yield* Effect.tryPromise({
      try: () => useDrizzle
        .select()
        .from(analyses)
        .innerJoin(histories, eq(histories.id, analyses.historyId))
        .where(
          and(
            eq(analyses.id, analysisId),
            eq(analyses.ownerId, ownerId),
          ),
        )
        .then(takeUniqueOrNull),
      catch: error => new GetHistoryAnalysisError({ message: `Error getting history analysis: ${error}` }),
    })
  })
}
