/**
 * What `useGalaxyToolInputComponent`'s map may be keyed by, and what it is
 * keyed by (#114).
 *
 * Every parameter type except `data_collection` may name a widget, and
 * `data_collection` may not — a dataset input is fed by an edge (#97), so
 * nothing may offer a reader a way to type one in, neither while #104's
 * picker is built nor by copying the `data` entry.
 *
 * Two pins, because a type alone is a permission and not a fact. The
 * exported `GalaxyToolInputComponentMap` says which keys may be mapped; the
 * exported `galaxyToolInputComponents`, which builds the map, says which
 * are. Until !236 R4 only the first was pinned, and the map held it by one
 * annotation nothing checked: with the annotation dropped and
 * `data_collection` mapped anyway, typecheck, lint and every ui test still
 * passed. The second half below reads the keys off what the function
 * returns, so that change now fails here.
 *
 * `pnpm typecheck` checks this file. Vitest does not run it.
 */

import type { GalaxyToolParameterType } from 'blendtype'
import type { GalaxyToolInputComponentMap, galaxyToolInputComponents } from '../app/composables/galaxy/useGalaxyToolInputComponent'

/** Structural equality, so `never` is `never` and not a superset. */
type Equals<X, Y> = (<T>() => T extends X ? 1 : 2) extends (<T>() => T extends Y ? 1 : 2) ? true : false

// ------------------------------------------------- what the type permits

// Positive controls, so the errors below are about the keys and not about
// the type refusing everything: a mapped type compiles, and so does an
// empty map.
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

// ---------------------------------------------------- what the map holds

/**
 * The keys the function's returned literal actually holds, read off the
 * object it returns and not off the type it `satisfies` — so they are the
 * literal's own keys, whatever annotation it does or does not carry.
 *
 * This pins what the function returns, not the ref the composable reads
 * it into: that map-in-use half is pinned at runtime by
 * `test/composables/useGalaxyToolInputComponent.test.ts`, which hands the
 * composable a recorded `data_collection` parameter unfiltered and expects
 * no component (!236 R8).
 */
type MappedKeys = keyof ReturnType<typeof galaxyToolInputComponents>

// `data_collection` is not among them: the fact behind the type's
// permission, checked against the map itself.
const _dataCollectionIsUnmapped: Equals<Extract<MappedKeys, 'data_collection'>, never> = true

// And every key that is among them is one the type permits, so a
// misspelled entry fails here too, and so does a map widened to
// `Record<string, …>`, whose `string` key would make the line above pass
// vacuously.
const _everyKeyIsPermitted: Equals<Exclude<MappedKeys, Exclude<GalaxyToolParameterType, 'data_collection'>>, never> = true

// Positive control, so a map whose keys read as `never` — two negatives
// passing on nothing — fails rather than passes.
const _selectIsMapped: Equals<Extract<MappedKeys, 'select'>, 'select'> = true
