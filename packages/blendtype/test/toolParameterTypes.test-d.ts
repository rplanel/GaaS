/**
 * What `GalaxyToolParameters` says about the dataset parameter kinds (#114).
 *
 * `data_collection` was declared by recorded tools for as long as anything
 * could read it as a string — `DATASET_INPUT_TYPES` in `nuxt-galaxy` has
 * named both kinds since #97 — but no type said it, which is how a
 * `data_collection` parameter could be offered a widget slot and reported
 * as unconnected at the same time: the union had no member to contradict
 * either reading. The union names it now, so both halves are type-level
 * statements, and this file pins them.
 *
 * `pnpm typecheck` checks this file. Vitest does not run it.
 */

import type {
  GalaxyDataCollectionToolParameter,
  GalaxyDataToolParameter,
  GalaxyFloatToolParameter,
  GalaxyIntegerToolParameter,
  GalaxyToolParameters,
} from '../src/types/tool'

/** Structural equality, so an `Extract<…>` answers the exact set and not a superset. */
type Equals<X, Y> = (<T>() => T extends X ? 1 : 2) extends (<T>() => T extends Y ? 1 : 2) ? true : false

/**
 * The union's dataset parameter kinds, as an exact set: `data` and
 * `data_collection`, and nothing else. `DATASET_INPUT_TYPES` in
 * `nuxt-galaxy` names the same two at runtime; its literal is
 * `satisfies`-checked against this set — so a name that is not a declared
 * dataset parameter type does not compile — and a test pins its exact
 * contents, so neither direction can drift.
 */
type DatasetParameterTypes = Extract<GalaxyToolParameters, GalaxyDataToolParameter | GalaxyDataCollectionToolParameter>['type']

const _datasetKindsAreExactlyDataAndDataCollection: Equals<DatasetParameterTypes, 'data' | 'data_collection'> = true

/**
 * The one recorded declaration, `__MERGE_COLLECTION__` 1.0.0's `inputs`
 * repeat child in `conditional-repeat-runtime` (26.1), against the type —
 * with the two keys the 26.1 payload adds and no code reads, `pinned` and
 * `options_meta`, left to structural typing, as `GalaxyDataToolParameter`
 * leaves them too.
 */
const _theRecordedParameter = {
  model_class: 'DataCollectionToolParameter',
  name: 'input',
  argument: null,
  type: 'data_collection',
  label: 'Input Collection',
  help: '',
  help_format: 'html',
  refresh_on_change: true,
  optional: false,
  hidden: false,
  is_dynamic: false,
  value: null,
  collection_types: null,
  fields: null,
  column_definitions: null,
  extensions: ['data'],
  multiple: false,
  tag: null,
  options: { hda: [], hdca: [], dce: [] },
} satisfies GalaxyDataCollectionToolParameter

/**
 * A number parameter's declared `value`, each kind on its own (#273): a
 * string, or `null` when there is none to send, as ClipKIT's optional
 * float `gaps` is recorded at 26.1. Pinned one kind at a time because the
 * characterisation admit returns the union of both, so either kind's
 * `| null` would hide the other's loss of it (!310 R1).
 */
const _anIntegerValueIsAStringOrNull: Equals<GalaxyIntegerToolParameter['value'], string | null> = true
const _aFloatValueIsAStringOrNull: Equals<GalaxyFloatToolParameter['value'], string | null> = true
