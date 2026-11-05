/**
 * What `offeredToolInputs` says at the type level about the dataset inputs
 * (#114): neither a `data` nor a `data_collection` parameter is offered a
 * widget, so `ToolInputParameter` — the `Exclude<…, dataset inputs>` the
 * filter's guard narrows to — names neither. Before #114 the union had no
 * `data_collection` member to exclude, and the filter's runtime set was the
 * only statement there was.
 *
 * `pnpm typecheck` checks this file. Vitest does not run it.
 */

import type { ToolInputParameter } from '../../../src/runtime/app/utils/offeredToolInputs'

/** Structural equality, so `never` is `never` and not a superset. */
type Equals<X, Y> = (<T>() => T extends X ? 1 : 2) extends (<T>() => T extends Y ? 1 : 2) ? true : false

// A dataset input of either kind is not an offered parameter. The runtime
// half of the same judgement — `isOffered` — reads `DATASET_INPUT_TYPES`,
// and `offeredToolInputs.test-d` would be vacuous against it alone: this is
// the pin that a widened set or a widened union cannot quietly undo.
const _dataIsNotOffered: Equals<Extract<ToolInputParameter, { type: 'data' }>, never> = true
const _dataCollectionIsNotOffered: Equals<Extract<ToolInputParameter, { type: 'data_collection' }>, never> = true

// Positive control, so an `Exclude` that dropped everything would fail
// rather than pass on two negatives.
const _textIsStillOffered: Equals<Extract<ToolInputParameter, { type: 'text' }>['type'], 'text'> = true
