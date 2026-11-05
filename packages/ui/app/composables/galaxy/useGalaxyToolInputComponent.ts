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
 * Exported, together with the map itself, so that
 * `test/useGalaxyToolInputComponent.test-d.ts` can pin the key set twice
 * over: on what this type permits, and on the actual keys of
 * `galaxyToolInputComponents`. A type alone says what may be mapped; only
 * the const's own keys say what is, and #114's "no widget is mapped for
 * it" needs both.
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
 * an entry resolves to `undefined` and `Step.vue` renders that as nothing
 * at all — which is how a missing member showed up as a defect before
 * (#101, #113).
 */
export type GalaxyToolInputComponentMap = Partial<
  Record<Exclude<GalaxyToolParameterType, 'data_collection'>, unknown>
>

/**
 * The widgets that render each parameter type, keyed as
 * `GalaxyToolInputComponentMap` allows — `satisfies`, so a key the type
 * excludes does not compile here, and the const keeps its own literal
 * keys for the test-d to read.
 *
 * A getter per entry, and not the component itself, because the cycle is
 * real: `RepeatToolParameter` and `SectionToolParameter` render their
 * children through this map, so they import the composable that imports
 * them from `#components`. A component held eagerly is read while
 * `#components` is still mid-initialization and answers `undefined` — a
 * repeat whose children render as nothing. Each entry resolves its
 * binding when it is first read, at mount time, after the cycle has
 * settled.
 *
 * `section` and `repeat` are not widgets: both are containers that render
 * their own children through this same map, which is how a parameter at
 * any depth reaches a component (#101). `text` joined the map with #113,
 * having been missing from both sides — three of `ccqtl-today`'s
 * top-level parameters rendered as nothing.
 */
export const galaxyToolInputComponents = {
  get select() { return GalaxySelectToolParameter },
  get boolean() { return GalaxyBooleanToolParameter },
  get float() { return GalaxyFloatToolParameter },
  get data() { return GalaxyDataToolParameter },
  get conditional() { return GalaxyConditional },
  get integer() { return GalaxyIntegerToolParameter },
  get text() { return GalaxyTextToolParameter },
  get section() { return GalaxySectionToolParameter },
  get repeat() { return GalaxyRepeatToolParameter },
} satisfies GalaxyToolInputComponentMap

export function useGalaxyToolInputComponent(toolParameters: MaybeRef<GalaxyToolParameters[] | undefined>): {
  inputComponents: ComputedRef<GalaxyToolInputComponent[] | undefined>
  inputComponentsObject: ComputedRef<Record<string, GalaxyToolInputComponent> | undefined>
} {
  /**
   * Which widget renders which parameter type: the exported
   * `galaxyToolInputComponents`, whose key set its test-d pins. The `ref`
   * is where it is swapped in whole rather than edited in place.
   */
  const classToComponent = shallowRef(galaxyToolInputComponents)

  /**
   * A parameter's widget, reading the map by the parameter's own type —
   * the full union, `data_collection` included. The read widens the
   * record, not the map: a `data_collection` parameter does reach it when
   * a caller hands over an unfiltered list, and answers `undefined`,
   * which renders nothing — the very behaviour the key set keeps. What
   * may not widen is the map's own key set, which the exported
   * `GalaxyToolInputComponentMap` and its test-d pin.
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
