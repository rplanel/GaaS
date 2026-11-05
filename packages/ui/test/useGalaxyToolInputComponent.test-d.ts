/**
 * What `useGalaxyToolInputComponent`'s map may be keyed by (#114).
 *
 * The map is a local inside the composable, so the pin is on its exported
 * type, `GalaxyToolInputComponentMap`: every parameter type except
 * `data_collection` may name a widget, and `data_collection` may not — a
 * dataset input is fed by an edge (#97), so nothing may offer a reader a
 * way to type one in, neither while #104's picker is built nor by copying
 * the `data` entry.
 *
 * `pnpm typecheck` checks this file. Vitest does not run it.
 */

import type { GalaxyToolInputComponentMap } from '../app/composables/galaxy/useGalaxyToolInputComponent'

// Positive controls, so the errors below are about the keys and not about
// the type refusing everything: a mapped type compiles, and so does an
// empty map, the shape the composable starts from.
const _mapped: GalaxyToolInputComponentMap = { select: {} }
const _empty: GalaxyToolInputComponentMap = {}

// The one member of `GalaxyToolParameterType` that must stay unmapped. At
// runtime a mapped-but-never-consulted entry is invisible, so only the
// type can hold this line.
// @ts-expect-error data_collection is fed by an edge; no widget may be mapped for it
const _noDataCollection: GalaxyToolInputComponentMap = { data_collection: {} }

// A key that is not a parameter type at all: a misspelling gains no error
// at runtime, where the read answers `undefined` and the parameter renders
// as nothing — the shape the #101 and #113 defects had.
// @ts-expect-error not a parameter type
const _noMisspelling: GalaxyToolInputComponentMap = { slect: {} }
