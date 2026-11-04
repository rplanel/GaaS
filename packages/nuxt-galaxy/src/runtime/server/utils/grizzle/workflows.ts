import type { EventHandlerRequest, H3Event } from 'h3'
import type { PublishVersionBody } from '../publishBody'
import { useRuntimeConfig } from '#imports'
import * as bt from 'blendtype'
import { and, eq, or } from 'drizzle-orm'
import { Data, Effect } from 'effect'
import { workflows } from '../../db/schema/galaxy/workflows'
import { Drizzle } from '../drizzle'
import { takeUniqueOrNull } from './helper'
import { ForbiddenError, GetSupabaseUserError, ServerSupabaseClaims, ServerSupabaseClient } from './supabase'
import { getCurrentUserEffect } from './user'
import { missingToolsEffect } from './workflowTools'

export class GetWorkflowError extends Data.TaggedError('GetWorkflowError')<{
  readonly message: string
}> {}

export class InsertWorkflowError extends Data.TaggedError('InsertWorkflowError')<{
  readonly message: string
}> {}

/**
 * No published version carries the identifier the caller asked for.
 *
 * Of everything that can go wrong on this path it is the only cause the
 * caller can act on, so it is told apart from the rest and answered with a
 * 404 rather than folded into a fault.
 */
export class WorkflowNotFoundError extends Data.TaggedError('WorkflowNotFoundError')<{
  readonly message: string
}> {}

/**
 * The version is retired (ADR 0004): it stays a version, its past analyses
 * keep their pages, but no analysis may be started on it. The users' list
 * hides it, so only a client that kept a stale id, or never read the list,
 * reaches this; the sentence names the version so that client can say which.
 */
export class WorkflowRetiredError extends Data.TaggedError('WorkflowRetiredError')<{
  readonly message: string
}> {}

/**
 * The update the database answered with something that is neither a refusal
 * nor a row: a fault, cause attached, since the caller can do nothing about it.
 */
export class UpdateWorkflowError extends Data.TaggedError('UpdateWorkflowError')<{
  readonly message: string
}> {}

/**
 * An analysis references the version, so the database refused to delete it
 * (ADR 0004): `analyses.workflow_id` carries no ON DELETE clause, and that
 * foreign key is the rule. The sentence names the version and points at the
 * act that is allowed instead, retiring, since that is what the administrator
 * who reads it can do.
 */
export class WorkflowReferencedError extends Data.TaggedError('WorkflowReferencedError')<{
  readonly message: string
}> {}

/**
 * The delete the database answered with something that is neither a refusal
 * nor a row: a fault, cause attached, since the caller can do nothing about it.
 */
export class DeleteWorkflowError extends Data.TaggedError('DeleteWorkflowError')<{
  readonly message: string
}> {}

/**
 * A label already used for this name. The pair names the results view
 * directory (ADR 0003), so it is unique across the application, whichever
 * stored workflow carries the name: a name may span stored workflows (ADR
 * 0004), and its labels are one set.
 */
export class VersionLabelTakenError extends Data.TaggedError('VersionLabelTakenError')<{
  readonly message: string
}> {}

/**
 * The revision is already published for this stored workflow. Labels are
 * immutable and one revision carries at most one, so the answer names the
 * label it already has rather than adding a second.
 */
export class RevisionAlreadyPublishedError extends Data.TaggedError('RevisionAlreadyPublishedError')<{
  readonly message: string
}> {}

/**
 * The stored workflow already carries a name, and every version of it keeps
 * that name: the name is the lineage (ADR 0004). A handler rule rather than a
 * constraint, since the dialog locks the field and this only refuses a client
 * that did not. No constraint backs it, so two publishes racing on the same
 * stored workflow, each naming a different revision (#73) and a different
 * name, could split a lineage. Both would have to ignore the lock the dialog
 * puts on the name, and the window is the two round trips between the checks
 * and the insert, so that is accepted rather than constrained.
 */
export class WorkflowNameLockedError extends Data.TaggedError('WorkflowNameLockedError')<{
  readonly message: string
}> {}

/**
 * Galaxy does not hold every tool of the revision at its pinned version, so
 * it would refuse to run the version at analysis start
 * (`require_exact_tool_versions`); publishing refuses first (ADR 0004, #75).
 * The sentence names the tools and their versions: what the administrator
 * can change is to install them, or to choose another revision.
 */
export class WorkflowToolsMissingError extends Data.TaggedError('WorkflowToolsMissingError')<{
  readonly message: string
}> {}

/**
 * Galaxy has nothing to export: no revision at the index the body named, or
 * no stored workflow with that id any more. Galaxy answers 400 for an index
 * past the end of the history and 404 for an id it does not know; both are
 * the caller naming something that does not exist, so both are answered as
 * `analyses.post` answers a workflow id that names nothing, 404, with the
 * sentence saying which of the two. Until this the export's failure
 * propagated as blendtype's own, which no status map knows, and the caller
 * read `500 Internal Server Error` for a value it could fix. Any other
 * failure of the export, Galaxy unwell or a fault, still propagates as is.
 */
export class RevisionNotFoundError extends Data.TaggedError('RevisionNotFoundError')<{
  readonly message: string
}> {}

/**
 * The insert hit a unique constraint the checks before it did not see. The
 * checks and the insert are two round trips, so a version published between
 * them reaches the database's own rule; a refusal to reload on, not a fault.
 */
export class ConcurrentPublishError extends Data.TaggedError('ConcurrentPublishError')<{
  readonly message: string
}> {}

/**
 * The workflow, or a named reason there is none (ADR 0002). The whole body
 * used to sit inside `if (currentUser)` with no `else`, and the query itself
 * answers `null` for a workflow that does not exist — so both a deployment
 * fault and an identifier the caller made up arrived as the same successful
 * `undefined`/`null`. The first of those is now `getCurrentUserEffect`'s own
 * failure (#33), so only the second is decided here.
 */
export function getWorkflowEffect(workflowId: number) {
  const { public: { galaxy: { url } }, galaxy: { email } } = useRuntimeConfig()
  return Effect.gen(function* () {
    const currentUser = yield* getCurrentUserEffect(url, email)
    const useDrizzle = yield* Drizzle

    const workflow = yield* Effect.tryPromise({
      try: () => useDrizzle
        .select()
        .from(workflows)
        .where(
          and(
            eq(workflows.userId, currentUser.user.id),
            eq(workflows.id, workflowId),
          ),
        )
        .then(takeUniqueOrNull),
      catch: error => new GetWorkflowError({ message: `Error getting workflow: ${error}` }),
    })
    if (!workflow) {
      return yield* Effect.fail(new WorkflowNotFoundError({
        message: `No workflow ${workflowId} is available`,
      }))
    }
    return workflow
  })
}

/**
 * The prelude every version action opens with: who is calling, and the
 * Supabase client that acts as them. A caller with no claims is refused the
 * way every sibling endpoint refuses one, 401, and the client is built from
 * the caller's own session, since it is the database, not this server, that
 * decides who may publish, retire or delete a version (ADR 0004).
 */
function versionActionPrelude(event: H3Event<EventHandlerRequest>) {
  return Effect.gen(function* () {
    const createServerSupabaseClaims = yield* ServerSupabaseClaims
    const supabaseClaims = yield* createServerSupabaseClaims(event)
    if (!supabaseClaims) {
      // without this the generator falls off the end and returns undefined,
      // which resolves as a success -- so the endpoint answered a caller with
      // no session 200 and an empty body, where every sibling answers 401
      return yield* Effect.fail(new GetSupabaseUserError({ message: 'Unauthorized' }))
    }
    const createServerSupabaseClient = yield* ServerSupabaseClient
    const supabaseClient = yield* createServerSupabaseClient(event)
    return { claims: supabaseClaims, client: supabaseClient }
  })
}

/**
 * The database's own answer to a write made through the caller's session:
 * SQLSTATE `42501` is the policy refusing this caller — a refusal, answered
 * `ForbiddenError` — and any other code is this server's fault, so the act's
 * own fault class, with the same words every act gives it. An act that reads
 * a code of its own (the publish's unique constraint, the delete's foreign
 * key) decides it before this, since it has a sentence of its own.
 *
 * The fault is a type parameter rather than the union of the three acts'
 * classes, so each act's error union stays its own: a `statuses` key naming
 * another act's fault stays a compile error, as `toHttpError` promises.
 */
function writeRefusal<F>(
  error: { readonly code?: string | null, readonly message: string },
  fault: (message: string) => F,
): ForbiddenError | F {
  if (error.code === '42501') {
    return new ForbiddenError({ message: 'Permission denied' })
  }
  return fault(`supabase error: ${error.message}\ncode : ${error.code}`)
}

/**
 * Retire a version, or make a retired one active again (ADR 0004). `active`
 * means startable by users and nothing else: the users' list hides a retired
 * version, analysis start refuses it, and everything it already has, its
 * analyses, their results views and its usage statistics, is untouched.
 *
 * The version is read first through the service role, which reveals nothing
 * since the select policy lets every authenticated user read versions, so an
 * id nobody can act on is a 404 before anything is written. The update then
 * goes through the caller's own session, so the database decides who may
 * retire: the `workflows.update` policy, and the column-level grant that
 * leaves `active` the only column an update may touch. An UPDATE policy hides
 * the rows it refuses rather than raising, so a caller without the permission
 * gets zero rows back; the row was read a moment ago, so zero rows can only
 * mean the policy, and it is answered as the refusal it is.
 */
export function setVersionActive(
  workflowId: number,
  active: boolean,
  event: H3Event<EventHandlerRequest>,
) {
  return Effect.gen(function* () {
    const { client: supabaseClient } = yield* versionActionPrelude(event)

    yield* getWorkflowEffect(workflowId)

    const { error, data } = yield* Effect.promise(() => supabaseClient
      .schema('galaxy')
      .from('workflows')
      .update({ active })
      .eq('id', workflowId)
      .select(),
    )
    if (error) {
      return yield* Effect.fail(writeRefusal(error, message => new UpdateWorkflowError({ message })))
    }
    const row = data[0]
    if (!row) {
      return yield* Effect.fail(new ForbiddenError({ message: 'Permission denied' }))
    }
    return row
  })
}

/**
 * Delete a version no analysis references (ADR 0004): the mistaken publish,
 * a wrong label or a wrong revision. Nothing is asked of Galaxy, and once the
 * row is gone the revision can be published again under another label, since
 * the unique on the revision was what refused it.
 *
 * The version is read first through the service role (a 404 for an id nobody
 * can act on, and the name and the label the refusal below is worded with),
 * then deleted through the caller's own session, so the database decides who
 * may delete: the `workflows.delete` policy. Whether the version *can* be
 * deleted is the database's too: `analyses.workflow_id` references it with
 * no ON DELETE clause, so a version with analyses is refused by the foreign
 * key, and that refusal is answered as a sentence pointing at retiring. A
 * DELETE policy hides the rows it refuses rather than raising, so zero rows
 * back means the policy, and it is answered as the refusal it is.
 */
export function deleteVersion(
  workflowId: number,
  event: H3Event<EventHandlerRequest>,
) {
  return Effect.gen(function* () {
    const { client: supabaseClient } = yield* versionActionPrelude(event)

    const version = yield* getWorkflowEffect(workflowId)

    const { error, data } = yield* Effect.promise(() => supabaseClient
      .schema('galaxy')
      .from('workflows')
      .delete()
      .eq('id', workflowId)
      .select(),
    )
    if (error) {
      if (error.code === '23503') {
        return yield* Effect.fail(new WorkflowReferencedError({
          message: `Version "${version.versionKey}" of "${version.nameKey}" has analyses and cannot be deleted; retire it instead.`,
        }))
      }
      return yield* Effect.fail(writeRefusal(error, message => new DeleteWorkflowError({ message })))
    }
    const row = data[0]
    if (!row) {
      return yield* Effect.fail(new ForbiddenError({ message: 'Permission denied' }))
    }
    return row
  })
}

/**
 * Publish a version: one row labelling one revision of one Galaxy stored
 * workflow (ADR 0004). Nothing is copied in Galaxy; the only thing asked of
 * it is the export of the revision being published.
 *
 * The revision is the one the body names, by the 0-based index Galaxy lists
 * it under, or the latest when it names none (#73): Galaxy exports the latest
 * unless asked for another. The row's revision, uuid and snapshot are all
 * read off that export, so they cannot disagree with one another. Every
 * refusal happens before anything is written, in the order the dialog reads
 * them: the label, the revision, the name, then the tools of the revision,
 * which Galaxy has to hold at their pinned version (#75), and last the
 * permission, which the database decides on the insert itself. The reads
 * before it go through the service role, which reveals nothing: the select
 * policy lets every authenticated user read versions anyway.
 */
export function publishVersion(
  { galaxyId, name, label, revision }: PublishVersionBody,
  galaxyUrl: string,
  galaxyEmail: string,
  event: H3Event<EventHandlerRequest>,
) {
  return Effect.gen(function* () {
    const { claims: supabaseClaims, client: supabaseClient } = yield* versionActionPrelude(event)

    const galaxyWorkflow = yield* bt.exportWorkflowEffect(galaxyId, 'export', revision).pipe(
      // a 400 or 404 from Galaxy here is "no such thing": an index past the
      // end of the history, or an id Galaxy no longer knows
      Effect.catchIf(
        error => error.statusCode === 400 || error.statusCode === 404,
        () => Effect.fail(new RevisionNotFoundError({
          message: revision === undefined
            ? `Galaxy no longer has stored workflow ${galaxyId}.`
            // the body carries the index; the sentence is read by a person
            : `Galaxy has no revision ${bt.galaxyRevisionNumber(revision)} of stored workflow ${galaxyId}.`,
        })),
      ),
    )
    const galaxyUser = yield* getCurrentUserEffect(galaxyUrl, galaxyEmail)

    // The export's `version` is not a version and does not start at 1. It is
    // the 0-based index of the revision exported, which Galaxy adds to every
    // downloaded dict as `len(stored.workflows) - 1` (`workflow_to_dict`,
    // `managers/workflows.py:1063`, dev 47c11fe5edbd), and it is the same
    // integer `invoke` takes to run that revision (#48). A workflow imported
    // from a file and never edited has one revision and exports `0` (#66).
    // The export schema has already refused anything that is not a number, so
    // only the range is decided here: an integer of at least 0, which is all
    // Galaxy can produce. Anything else means the export is not what it
    // claims to be, a fault rather than a refusal.
    if (!Number.isInteger(galaxyWorkflow.version) || galaxyWorkflow.version < 0) {
      return yield* Effect.fail(new GetWorkflowError({
        message: `The export's \`version\` (the revision index) is invalid (${galaxyWorkflow.version}). It must be an integer of at least 0.`,
      }))
    }
    // Galaxy was asked for one revision and answered with an export of
    // another: not a refusal the administrator can act on but an export that
    // is not what it claims to be, so nothing is written and the cause goes
    // to the log. Galaxy indexes a list, so this should not happen; it is
    // checked because the row would otherwise pin a revision nobody chose.
    if (revision !== undefined && galaxyWorkflow.version !== revision) {
      return yield* Effect.fail(new GetWorkflowError({
        message: `Asked Galaxy for revision ${revision} of stored workflow ${galaxyId} and got an export of revision ${galaxyWorkflow.version}.`,
      }))
    }

    // One query answers the three checks below: the versions this stored
    // workflow already has, and whoever holds this name and label.
    const useDrizzle = yield* Drizzle
    const published = yield* Effect.tryPromise({
      try: () => useDrizzle
        .select({
          galaxyId: workflows.galaxyId,
          userId: workflows.userId,
          nameKey: workflows.nameKey,
          versionKey: workflows.versionKey,
          revision: workflows.revision,
        })
        .from(workflows)
        .where(or(
          and(eq(workflows.userId, galaxyUser.user.id), eq(workflows.galaxyId, galaxyId)),
          and(eq(workflows.nameKey, name), eq(workflows.versionKey, label)),
        )),
      catch: error => new GetWorkflowError({ message: `Error reading the published versions: ${error}` }),
    })

    const labelTaken = published.find(version => version.nameKey === name && version.versionKey === label)
    if (labelTaken) {
      return yield* Effect.fail(new VersionLabelTakenError({
        message: `Version "${label}" of "${name}" already exists.`,
      }))
    }
    // `user_id` names the Galaxy service user and so the instance: the same
    // stored workflow id on another instance is another stored workflow
    const ofThisStoredWorkflow = published.filter(version => version.userId === galaxyUser.user.id && version.galaxyId === galaxyId)
    const sameRevision = ofThisStoredWorkflow.find(version => version.revision === galaxyWorkflow.version)
    if (sameRevision) {
      return yield* Effect.fail(new RevisionAlreadyPublishedError({
        // Galaxy's number, index + 1: what the editor shows the administrator
        message: `Revision ${bt.galaxyRevisionNumber(galaxyWorkflow.version)} is already published as version "${sameRevision.versionKey}" of "${sameRevision.nameKey}".`,
      }))
    }
    const lineageName = ofThisStoredWorkflow[0]?.nameKey
    if (lineageName !== undefined && lineageName !== name) {
      return yield* Effect.fail(new WorkflowNameLockedError({
        message: `This workflow is published as "${lineageName}"; a new version keeps that name.`,
      }))
    }

    // Galaxy refuses to run a revision whose tools are not installed at their
    // pinned version, so a version is not published while any is missing
    // (ADR 0004, #75): publishing is a reviewed act. Checked after the label,
    // the revision and the name, so a refusal the administrator fixes by
    // retyping never costs the Galaxy round trips, and before the insert, so
    // the permission stays the database's last word. Galaxy being unwell
    // during the check fails as blendtype's own failure, never as a refusal.
    const missingTools = yield* missingToolsEffect(galaxyWorkflow)
    if (missingTools.length > 0) {
      const named = missingTools.map(tool => `${tool.toolId} ${tool.toolVersion}`).join(', ')
      return yield* Effect.fail(new WorkflowToolsMissingError({
        message: `Revision ${bt.galaxyRevisionNumber(galaxyWorkflow.version)} of "${galaxyWorkflow.name}" uses tools missing in Galaxy at their pinned version: ${named}. Install them or choose another revision.`,
      }))
    }

    // The insert goes through the user-scoped client rather than drizzle so
    // that the database, not this server, decides who may publish. The row is
    // the version: the stored workflow, the revision by index and by uuid as
    // the export carries them, the export itself as the snapshot, the name and
    // the label as typed, and who published; `published_at` and `active` are
    // the database's defaults.
    const { error, data } = yield* Effect.promise(() => supabaseClient
      .schema('galaxy')
      .from('workflows')
      .insert({
        galaxy_id: galaxyId,
        revision: galaxyWorkflow.version,
        revision_uuid: galaxyWorkflow.uuid,
        name_key: name,
        version_key: label,
        name: galaxyWorkflow.name,
        user_id: galaxyUser.user.id,
        definition: galaxyWorkflow as any,
        published_by: supabaseClaims.id,
      })
      .select()
      .single(),
    )
    if (error) {
      // either unique can be the one that fired, the revision's or the
      // name-and-label's, and the second may belong to another stored
      // workflow sharing the name, so the sentence names neither
      if (error.code === '23505') {
        return yield* Effect.fail(new ConcurrentPublishError({
          message: 'Another version was published meanwhile. Reload the page and try again.',
        }))
      }
      return yield* Effect.fail(writeRefusal(error, message => new InsertWorkflowError({ message })))
    }
    return data
  })
}
