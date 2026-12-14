/**
 * @file galaxyToolInputComponent lookup
 * @module app/composables/galaxy/useGalaxyToolInputComponent
 * This module maps a tool input parameter's type to the UI component that
 * renders it. Should live in the same package as the components (i.e. gaas-ui)
 */

import type { GalaxyToolParameterType } from 'blendtype'

import {
  GalaxyBooleanToolParameter,
  GalaxyConditional,
  GalaxyDataToolParameter,
  GalaxyFloatToolParameter,
  GalaxyIntegerToolParameter,
  GalaxyRepeatToolParameter,
  GalaxySectionToolParameter,
  GalaxySelectToolParameter,
  GalaxyTextToolParameter,
} from '#components'

/**
 * What the map may be keyed by: a `Partial` record over every member of
 * `GalaxyToolParameterType` except `data_collection`.
 *
 * Exported, though nothing else imports it, so that
 * `test/useGalaxyToolInputComponent.test-d.ts` can pin what it permits.
 * That is half of the pin only: a type says which keys *may* be mapped,
 * and `galaxyToolInputComponents` below — which `satisfies` this type
 * rather than being annotated with it — says which keys *are*. The test-d
 * reads both, because a pin on the type alone held nothing once the map
 * stopped naming it: with the annotation dropped and `data_collection`
 * mapped anyway, typecheck, lint and every ui test still passed (!236 R4).
 *
 * `data_collection` is excluded on purpose — the one member of the union
 * nothing may be mapped for (#114): a dataset input is fed by an edge
 * (#97), so `offeredToolInputs` drops it at every depth before this map
 * is consulted, and a widget for it would tell a reader they may set
 * what only an edge can supply. Its absence from the offered parameters
 * is pinned in `nuxt-galaxy`'s `offeredToolInputs.test-d`; this type is
 * the other half, that no UI maps a widget for it anyway.
 *
 * `Partial`, because the map does not cover its key set: a type without
 * an entry resolves to `undefined` and the group's child rendering draws
 * that as nothing at all — which is how a missing member showed up as a
 * defect before (#101, #113).
 */
export type GalaxyToolInputComponentMap = Partial<
  Record<Exclude<GalaxyToolParameterType, 'data_collection'>, unknown>
>

/**
 * Which widget renders which parameter type: the map itself.
 *
 * `satisfies GalaxyToolInputComponentMap`, not annotated with it, so that
 * a key the type excludes does not compile here *and* the returned object
 * keeps its own literal keys. Exported so that
 * `test/useGalaxyToolInputComponent.test-d.ts` can read those keys off
 * `ReturnType<typeof galaxyToolInputComponents>`: `data_collection` must
 * not be among them, and every key that is must be one the type permits.
 * That is the pin #114's "no widget is mapped for it" rests on (!236 R4):
 * drop the `satisfies` and map `data_collection` anyway, and typecheck
 * fails in the test-d rather than nowhere.
 *
 * A function, and not a module-scope `const`, because the import cycle is
 * real: `ParameterGroupChildren` renders every level's children through
 * this map and `Conditional` resolves its test parameter with it, so both
 * import this module, which imports them back from `#components`. A
 * `const` would read those bindings while `#components` is still
 * mid-initialization, where they answer `undefined` — a group's children
 * then render as nothing, and every test that renders through the lookup
 * (`ParameterGroupChildren.test.ts`, `Conditional.test.ts`,
 * `Step.test.ts`, `InvokeForm.test.ts`) fails while every leaf widget's
 * test still passes. The lookup below calls this on every read, so the map
 * is built when it is read, after the cycle has settled.
 *
 * `section` and `repeat` are not widgets: both are containers that render
 * their own children through this same map, which is how a parameter at
 * any depth reaches a component (#101). `text` joined the map with #113,
 * having been missing from both sides — three of `ccqtl-today`'s
 * top-level parameters rendered as nothing.
 */
export function galaxyToolInputComponents() {
  return {
    select: GalaxySelectToolParameter,
    boolean: GalaxyBooleanToolParameter,
    float: GalaxyFloatToolParameter,
    data: GalaxyDataToolParameter,
    conditional: GalaxyConditional,
    integer: GalaxyIntegerToolParameter,
    text: GalaxyTextToolParameter,
    section: GalaxySectionToolParameter,
    repeat: GalaxyRepeatToolParameter,
  } satisfies GalaxyToolInputComponentMap
}

/**
 * A parameter's widget, read by the parameter's own type — the one lookup
 * every level of the Start form's parameter rendering uses: the step's
 * panel, a conditional's case, a section's, a repeat's, and the
 * conditional's test parameter alike. No level builds its own per-name or
 * per-tool map (#342); each hands `param.type` here.
 *
 * The read takes the full union, `data_collection` included. Widening the
 * record, not the map: a `data_collection` parameter does reach this
 * lookup when a caller hands over an unfiltered list, and answers
 * `undefined`, which renders nothing — the very behaviour the key set
 * keeps. What may not widen is the map's own key set, which the test-d
 * pins on the function's returned keys, and the runtime test in
 * `test/composables/useGalaxyToolInputComponent.test.ts` pins on this
 * read: a `data_collection` handed over unfiltered answers no component
 * (!236 R8).
 */
export function galaxyToolInputComponent(type: GalaxyToolParameterType): unknown {
  return (galaxyToolInputComponents() as Partial<Record<GalaxyToolParameterType, unknown>>)[type]
}
