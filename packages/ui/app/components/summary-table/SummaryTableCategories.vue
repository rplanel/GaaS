<script setup lang="ts">
import type { Selection } from '@uwdata/mosaic-core'
import type { CategoryPick, CategorySegment, TailValue } from '../../composables/summaryTable/columnCategories'
import type { PageEngine } from '../../composables/usePageEngine'
import { connectColumnCategories } from '../../composables/summaryTable/columnCategories'

/**
 * The column summary of a column of categories: one bar split into segments
 * by count (the most frequent values, the tail, the unique values and ∅),
 * the column's total in grey under the rows the other columns' filters leave
 * in colour. Picking a segment filters the table to it, and picking it again
 * clears the filter; inside the striped tail, each value is read and picked
 * by its position.
 */
const props = defineProps<{
  engine: PageEngine
  table: string
  /** The column's name in the table, which the queries read. */
  column: string
  /** The column's title, as its header draws it, which the labels name it by; its name by default. */
  title?: string
  /** The column's DuckDB type. */
  type: string
  selection: Selection
}>()

/** The chart's size in SVG units: one unit is one pixel. */
const WIDTH = 200
const HEIGHT = 20
/** The narrowest a segment is drawn, however few rows it holds. */
const MIN_WIDTH = 1
/** About how wide a character of a segment's label is, in pixels. */
const CHAR_WIDTH = 6

const categories = connectColumnCategories({
  engine: props.engine,
  table: props.table,
  column: props.column,
  type: props.type,
  selection: props.selection,
})
onBeforeUnmount(() => categories.destroy())

const segments = categories.segments
const error = categories.error
const picked = categories.picked
const patternId = useId()

const columnRows = computed(() => segments.value.reduce((rows, segment) => rows + segment.rows, 0))

/** Each segment's place: as wide as its share of the rows, and never narrower than a pixel. */
const laidOut = computed(() => {
  const spare = WIDTH - MIN_WIDTH * segments.value.length
  let x = 0
  return segments.value.map((segment, index) => {
    const width = MIN_WIDTH + spare * segment.rows / (columnRows.value || 1)
    const placed = { ...segment, index, x, width }
    x += width
    return placed
  })
})

// Once drawn, an error is a failed filtered query: its counts are stale.
const filteredWidths = computed(() => error.value
  ? []
  : laidOut.value.map(segment => segment.width * (categories.filtered.value[segment.index] ?? 0) / segment.rows))

function nameOf(segment: CategorySegment) {
  if (segment.segment === 'value')
    return segment.value!
  if (segment.segment === 'tail')
    return `${count(segment.values, 'category', 'categories')} in the tail`
  if (segment.segment === 'unique')
    return `${count(segment.values, 'unique value')}`
  return 'Empty'
}

function count(n: number, noun: string, plural = `${noun}s`) {
  return `${n.toLocaleString('en')} ${n === 1 ? noun : plural}`
}

/** A label drawn inside a segment, cut to fit it; none when the segment is too narrow. */
function labelOf(segment: CategorySegment & { width: number }) {
  const fits = Math.floor((segment.width - 4) / CHAR_WIDTH)
  const name = segment.segment === 'empty' ? '∅' : segment.segment === 'value' ? segment.value! : ''
  if (fits < 2 || !name)
    return undefined
  return name.length <= fits ? name : `${name.slice(0, fits - 1)}…`
}

function isPicked(segment: CategorySegment) {
  const pick = picked.value
  if (!pick)
    return false
  if (pick.segment === 'value')
    return segment.segment === 'value' ? segment.value === pick.value : segment.segment === 'tail' && !segments.value.some(s => s.value === pick.value)
  return segment.segment === pick.segment
}

function rowsText(left: number, all: number) {
  return left === all ? count(all, 'row') : `${left.toLocaleString('en')} of ${all.toLocaleString('en')} rows`
}

function shareText(left: number) {
  return columnRows.value ? (left / columnRows.value * 100).toLocaleString('en', { maximumFractionDigits: 1 }) : '0'
}

const caption = computed(() => categories.distinct.value === undefined
  ? undefined
  : count(categories.distinct.value, 'category', 'categories'))

const svg = useTemplateRef<SVGSVGElement>('svg')

/** Where a pointer is, in pixels from the chart's left edge, within it. */
function positionOf(event: MouseEvent) {
  const box = svg.value!.getBoundingClientRect()
  const x = (event.clientX - box.left) * (box.width ? WIDTH / box.width : 1)
  return Math.min(WIDTH, Math.max(0, x))
}

function segmentAt(x: number) {
  return laidOut.value.find(segment => x < segment.x + segment.width) ?? laidOut.value.at(-1)
}

/** The tail's value at `x`, inside the tail segment `segment`: its values lie side by side, as wide as their rows. */
function tailValueAt(segment: ReturnType<typeof segmentAt> & object, x: number) {
  const offset = (x - segment.x) / segment.width * segment.rows
  return categories.tailValueAt(Math.min(segment.rows - 1, offset))
}

const readout = ref<string>()
/** Bumped by each move, so that a tail value read late does not overwrite a newer readout. */
let hovers = 0

async function onPointerMove(event: PointerEvent) {
  const hover = ++hovers
  const x = positionOf(event)
  const segment = segmentAt(x)
  if (!segment) {
    readout.value = undefined
    return
  }
  if (segment.segment === 'tail') {
    // Read from DuckDB: nothing is shown meanwhile rather than the last readout.
    readout.value = undefined
    let tailValue: TailValue | undefined
    try {
      tailValue = await tailValueAt(segment, x)
    }
    catch {
      tailValue = undefined
    }
    if (hover === hovers)
      readout.value = tailValue && `${tailValue.value}: ${rowsText(error.value ? tailValue.rows : tailValue.left, tailValue.rows)}, ${shareText(error.value ? tailValue.rows : tailValue.left)} %`
    return
  }
  // A failed filtered query leaves only the column's total to read.
  const left = error.value ? segment.rows : (categories.filtered.value[segment.index] ?? segment.rows)
  readout.value = `${nameOf(segment)}: ${rowsText(left, segment.rows)}, ${shareText(left)} %`
}

function onPointerLeave() {
  hovers++
  readout.value = undefined
}

function samePick(a: CategoryPick | undefined, b: CategoryPick) {
  return a?.segment === b.segment && (a.segment !== 'value' || a.value === (b as { value: string }).value)
}

async function onClick(event: MouseEvent) {
  const x = positionOf(event)
  const segment = segmentAt(x)
  if (!segment)
    return
  let pick: CategoryPick
  if (segment.segment === 'value') {
    pick = { segment: 'value', value: segment.value! }
  }
  else if (segment.segment === 'tail') {
    const tailValue = await tailValueAt(segment, x)
    if (!tailValue)
      return
    pick = { segment: 'value', value: tailValue.value }
  }
  else {
    pick = { segment: segment.segment }
  }
  categories.pick(samePick(picked.value, pick) ? undefined : pick)
}

const pickedText = computed(() => {
  const pick = picked.value
  if (!pick)
    return undefined
  return pick.segment === 'value' ? pick.value : pick.segment === 'unique' ? 'Unique values' : 'Empty'
})
</script>

<template>
  <figure v-if="segments.length" data-summary="categories" class="relative flex flex-col gap-0.5 font-normal">
    <svg
      ref="svg"
      :width="WIDTH"
      :height="HEIGHT"
      :viewBox="`0 0 ${WIDTH} ${HEIGHT}`"
      class="cursor-pointer select-none"
      @pointermove="onPointerMove"
      @pointerleave="onPointerLeave"
      @click="onClick"
    >
      <defs>
        <pattern :id="patternId" width="4" height="4" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
          <rect width="2" height="4" class="fill-(--ui-bg)" opacity="0.6" />
        </pattern>
      </defs>
      <g data-layer="total" class="fill-(--ui-border-accented)">
        <rect
          v-for="segment in laidOut"
          :key="segment.index"
          :data-segment="segment.segment"
          :data-value="segment.value"
          :data-picked="isPicked(segment) || undefined"
          :x="segment.x"
          y="0"
          :width="Math.max(0, segment.width - 0.5)"
          :height="HEIGHT"
        />
      </g>
      <g data-layer="filtered" class="fill-primary">
        <rect
          v-for="(width, index) in filteredWidths"
          :key="index"
          :data-segment="laidOut[index]!.segment"
          :data-value="laidOut[index]!.value"
          :x="laidOut[index]!.x"
          y="0"
          :width="Math.max(0, Math.min(width, laidOut[index]!.width - 0.5))"
          :height="HEIGHT"
        />
      </g>
      <g aria-hidden="true">
        <template v-for="segment in laidOut" :key="segment.index">
          <rect
            v-if="segment.segment === 'tail'"
            :x="segment.x"
            y="0"
            :width="segment.width"
            :height="HEIGHT"
            :fill="`url(#${patternId})`"
          />
          <rect
            v-if="isPicked(segment)"
            :x="segment.x + 0.5"
            y="0.5"
            :width="Math.max(0, segment.width - 1.5)"
            :height="HEIGHT - 1"
            class="fill-none stroke-(--ui-text-highlighted)"
          />
          <text
            v-if="labelOf(segment)"
            :x="segment.x + 2"
            :y="HEIGHT / 2"
            dominant-baseline="central"
            class="pointer-events-none fill-(--ui-text-inverted) text-[10px]"
          >{{ labelOf(segment) }}</text>
        </template>
      </g>
    </svg>
    <p
      v-if="readout"
      role="tooltip"
      class="absolute bottom-full left-0 z-10 whitespace-nowrap rounded-sm bg-inverted px-1.5 py-0.5 text-xs text-inverted"
    >
      {{ readout }}
    </p>
    <figcaption class="flex items-center gap-1 text-xs text-dimmed">
      <span>{{ caption }}</span>
      <template v-if="pickedText">
        <span class="truncate text-highlighted">· {{ pickedText }}</span>
        <UButton
          size="xs"
          color="neutral"
          variant="ghost"
          icon="i-lucide-x"
          :aria-label="`Clear the filter on ${title ?? column}`"
          @click="categories.pick(undefined)"
        />
      </template>
    </figcaption>
    <p v-if="error" class="text-xs text-error">
      Not filtered: {{ error.message }}
    </p>
  </figure>
  <p v-else-if="error" class="text-xs font-normal text-error">
    No summary: {{ error.message }}
  </p>
</template>
