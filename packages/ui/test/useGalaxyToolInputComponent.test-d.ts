/**
 * What `useGalaxyToolInputComponent`'s map may be keyed by, and what it is
 * keyed by (#114).
 *
 * Two pins, because a type alone is permission and not fact: the exported
 * `GalaxyToolInputComponentMap` says which keys may be mapped, and the
 * exported `galaxyToolInputComponents` const says which are. #114's
 * "no widget is mapped for `data_collection`" needs both, or a later
 * change could drop the annotation and map one anyway.
 *
 * `pnpm typecheck` checks this file. Vitest does not run it.
 */

import type { GalaxyToolParameterType } from 'blendtype'
import type { GalaxyToolInputComponentMap, galaxyToolInputComponents } from '../app/composables/galaxy/useGalaxyToolInputComponent'

/** Structural equality, so `never` is `never` and not a superset. */
type Equals<X, Y> = (<T>() => T extends X ? 1 : 2) extends (<T>() => T extends Y ? 1 : 2) ? true : false

// ------------------------------------------------ what the type permits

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

// ------------------------------------------------- what the map holds

/** The keys the exported const actually holds, read off it and not off its type. */
type MappedKeys = keyof typeof galaxyToolInputComponents

// `data_collection` is not among them — the fact behind the type's
// permission, checked against the map itself.
const _noDataCollectionKey: Equals<Extract<MappedKeys, 'data_collection'>, never> = true

// And every key that is among them is one the map's type permits, so the
// const did not slip outside its own `satisfies` check by being re-declared
// without it.
const _everyKeyIsOffered: Equals<MappedKeys, Extract<MappedKeys, Exclude<GalaxyToolParameterType, 'data_collection'>>> = true
