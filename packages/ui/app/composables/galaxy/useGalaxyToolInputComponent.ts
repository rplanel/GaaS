/**
 * @file useGalaxyToolInputComponent composable
 * @module app/composables/galaxy/useGalaxyToolInputComponent
 * This composable will map a tool input parameter to a UI component
 * Should live in the same package as the components (i.e. gaas-ui)
 */

import type { GalaxyTool, GalaxyToolParameters, GalaxyToolParameterType } from 'blendtype'
import type { ComputedRef, MaybeRef, MaybeRefOrGetter } from 'vue'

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
import { computed, shallowRef, toValue } from 'vue'

export interface GalaxyToolInputComponent {
  component: unknown

}

/**
 * What the composable's map may be keyed by: a `Partial` record over every
 * member of `GalaxyToolParameterType` except `data_collection`.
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
 * Which widget renders which parameter type: the map itself, built fresh
 * on each call.
 *
 * `satisfies GalaxyToolInputComponentMap`, not annotated with it, so a
 * key the type excludes does not compile here *and* the returned object
 * keeps its own literal keys. Exported so that
 * `test/useGalaxyToolInputComponent.test-d.ts` can read those keys off
 * `ReturnType<typeof galaxyToolInputComponents>`: `data_collection` must
 * not be among them, and every key that is must be one the type permits.
 * That is the pin #114's "no widget is mapped for it" rests on (!236 R4):
 * drop the `satisfies` and map `data_collection` anyway, and typecheck
 * fails in the test-d rather than nowhere.
 *
 * A function, and not a module-scope `const`, because the import cycle is
 * real: `RepeatToolParameter` and `SectionToolParameter` render their
 * children through this map, so they import this module, which imports
 * them back from `#components`. A `const` would read those bindings while
 * `#components` is still mid-initialization, where they answer
 * `undefined` — a repeat's or a section's children then render as
 * nothing, and `RepeatToolParameter.test.ts` and
 * `SectionToolParameter.test.ts` fail while every leaf widget's test
 * still passes. The composable calls this at setup, the moment the map
 * was always built when it was a local inside it, and by then the cycle
 * has settled.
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

export function useGalaxyToolInputComponent(toolParameters: MaybeRef<GalaxyToolParameters[] | undefined>): {
  inputComponents: ComputedRef<GalaxyToolInputComponent[] | undefined>
  inputComponentsObject: ComputedRef<Record<string, GalaxyToolInputComponent> | undefined>
} {
  /**
   * Which widget renders which parameter type: the map
   * `galaxyToolInputComponents` builds, whose returned keys its test-d
   * pins. Built here, at setup, and not at module scope, for the import
   * cycle that function's comment describes.
   *
   * The ref itself, and not only the function it reads, is pinned: the
   * runtime test `test/composables/useGalaxyToolInputComponent.test.ts`
   * hands the composable a recorded `data_collection` parameter unfiltered
   * and expects no component (!236 R8) — so an entry added here rather
   * than in the function fails there, whatever builds this map.
   */
  const classToComponent = shallowRef(galaxyToolInputComponents())

  /**
   * A parameter's widget, reading the map by the parameter's own type —
   * the full union, `data_collection` included. The read widens the
   * record, not the map: a `data_collection` parameter does reach it when
   * a caller hands over an unfiltered list, and answers `undefined`,
   * which renders nothing — the very behaviour the key set keeps. What
   * may not widen is the map's own key set, which is pinned twice: the
   * function's returned keys by the test-d's read of them, and this ref —
   * the map in use, built from them — by the runtime test in
   * `test/composables/useGalaxyToolInputComponent.test.ts`.
   */
  const componentFor = (type: GalaxyToolParameterType): unknown =>
    (classToComponent.value as Partial<Record<GalaxyToolParameterType, unknown>>)?.[type]

  const inputComponentsObject = computed(() => {
    const toolParametersVal = toValue(toolParameters)
    if (toolParametersVal) {
      return toolParametersVal.reduce((acc, param) => {
        acc[param.name] = { component: componentFor(param.type) }

        return acc
      }, {} as Record<string, GalaxyToolInputComponent>)
    }
  })

  const inputComponents = computed(() => {
    const toolParametersVal = toValue(toolParameters)
    if (toolParametersVal) {
      return toolParametersVal.map((param) => {
        return { component: componentFor(param.type) }
      })
    }
  })

  return { inputComponents, inputComponentsObject }
}

/**
 * The same mapping for every tool of a workflow at once: which component
 * renders each parameter, by tool id and then by parameter name.
 *
 * One copy of a derivation that #87 found in two screens — `InvokeForm`'s
 * `toolInputParameterComponent` and `AnalysisHistoryPanel`'s
 * `useAnalysisTools` — built the same way from the same `toolsObj` and
 * differing only in how each destructured the reduce. It lives here rather
 * than in `useGalaxyWorkflowDescription` because it resolves `#components`,
 * which belongs to this layer: the fetching moved to `nuxt-galaxy`, the
 * mapping to Vue components could not follow it.
 */
export function useGalaxyToolsInputComponents(
  tools: MaybeRefOrGetter<Record<string, GalaxyTool> | undefined>,
): ComputedRef<Record<string, Record<string, GalaxyToolInputComponent>>> {
  return computed(() => {
    return Object.entries(toValue(tools) ?? {}).reduce<Record<string, Record<string, GalaxyToolInputComponent>>>(
      (acc, [toolId, tool]) => {
        const { inputComponentsObject } = useGalaxyToolInputComponent(tool.inputs)
        if (inputComponentsObject.value) {
          acc[toolId] = inputComponentsObject.value
        }
        return acc
      },
      {},
    )
  })
}
