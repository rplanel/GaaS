<script setup lang="ts">
import type { Coordinator, Selection } from '@uwdata/mosaic-core'
import type { HistogramBins } from '../../composables/summaryTable/columnHistogram'
import { connectColumnHistogram, HISTOGRAM_WIDTH } from '../../composables/summaryTable/columnHistogram'

/**
 * The column summary of a column of numbers: a histogram of its total in
 * grey, under the rows the other columns' filters leave in colour. Brushing a
 * range filters the table to it; the brush moves when dragged from inside, is
 * resized from an edge, and a click outside it clears it.
 */
const props = defineProps<{
  coordinator: Coordinator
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
const WIDTH = HISTOGRAM_WIDTH
const HEIGHT = 48
/** How close to a brush's edge, in pixels, a drag resizes it rather than moving it. */
const EDGE = 4

/** The ∅ bar's width, beside the bins. */
const EMPTY_WIDTH = 12

/** The brushed range, in pixels from the chart's left edge. */
const brush = ref<[number, number]>()

const histogram = connectColumnHistogram({
  coordinator: props.coordinator,
  table: props.table,
  column: props.column,
  type: props.type,
  selection: props.selection,
  // Every filter of the page is cleared: so is the brush drawn here.
  onReset: () => {
    brush.value = undefined
  },
})
onBeforeUnmount(() => histogram.destroy())

const bins = histogram.bins
const error = histogram.error
const ready = histogram.ready
const emptyTotal = histogram.emptyTotal
const emptyPicked = histogram.emptyPicked
const binWidth = computed(() => WIDTH / (bins.value?.count ?? 1))
/** Every row of the column, empty ones included: a share is of them all. */
const columnRows = computed(() => histogram.total.value.reduce((a, b) => a + b, 0) + emptyTotal.value)
const tallest = computed(() => Math.max(1, ...histogram.total.value, emptyTotal.value))
const emptyHeights = computed(() => ({
  total: emptyTotal.value / tallest.value * HEIGHT,
  // Once drawn, an error is a failed filtered query: its counts are stale.
  filtered: error.value ? 0 : histogram.emptyFiltered.value / tallest.value * HEIGHT,
}))

function bars(counts: number[]) {
  return counts.map((rows, index) => ({
    x: index * binWidth.value,
    width: Math.max(1, binWidth.value - 1),
    height: rows / tallest.value * HEIGHT,
  }))
}
const totalBars = computed(() => bars(histogram.total.value))
// Once drawn, an error is a failed filtered query: its counts are stale.
const filteredBars = computed(() => error.value ? [] : bars(histogram.filtered.value))

function format(value: number) {
  if (!Number.isFinite(value))
    return value > 0 ? '∞' : '−∞'
  if (Number.isInteger(value))
    return value.toLocaleString('en')
  return Math.abs(value) >= 1
    ? value.toLocaleString('en', { maximumFractionDigits: 2 })
    : value.toLocaleString('en', { maximumSignificantDigits: 3 })
}

const caption = computed(() => bins.value ? `${format(bins.value.lowest)} to ${format(bins.value.highest)}` : 'Every cell empty')

/** The values bin `index` holds, as a reader reads them: an end bin reaches an infinity the column holds. */
function binRange(current: HistogramBins, index: number) {
  const from = index === 0 && current.lowest === -Infinity ? -Infinity : current.start + index * current.step
  const last = index === current.count - 1
  if (current.integers) {
    const to = Math.min(current.start + index * current.step + current.step - 1, current.max)
    return to === from ? format(from) : `${format(from)} to ${format(to)}`
  }
  const to = last ? current.highest : current.start + (index + 1) * current.step
  return `${format(from)} to ${format(to)}`
}

/** The bin under the pointer, or the ∅ bar. */
const hovered = ref<number | 'empty'>()
const readout = computed(() => {
  const index = hovered.value
  if (index === undefined)
    return undefined
  const isEmpty = index === 'empty'
  if (!isEmpty && !bins.value)
    return undefined
  const all = isEmpty ? emptyTotal.value : histogram.total.value[index] ?? 0
  // A failed filtered query leaves only the column's total to read.
  const left = error.value ? all : isEmpty ? histogram.emptyFiltered.value : (histogram.filtered.value[index] ?? all)
  const rows = left === all ? `${all.toLocaleString('en')} ${all === 1 ? 'row' : 'rows'}` : `${left.toLocaleString('en')} of ${all.toLocaleString('en')} rows`
  const share = columnRows.value ? (left / columnRows.value * 100).toLocaleString('en', { maximumFractionDigits: 1 }) : '0'
  return `${isEmpty ? 'Empty' : binRange(bins.value!, index)}: ${rows}, ${share} %`
})

/** Pick the empty rows, or drop that filter when they are picked: a brush goes. */
function toggleEmpty() {
  const picked = !emptyPicked.value
  if (picked)
    brush.value = undefined
  histogram.pickEmpty(picked)
}

/** Clear this column's filter, a brushed range or its empty rows. */
function clear() {
  brush.value = undefined
  histogram.filter(null)
  histogram.pickEmpty(false)
}

interface Drag {
  mode: 'new' | 'move' | 'left' | 'right'
  origin: number
  from?: [number, number]
  moved: boolean
}
let drag: Drag | undefined

const svg = useTemplateRef<SVGSVGElement>('svg')

/** Where a pointer is, in pixels from the chart's left edge, within it. */
function positionOf(event: PointerEvent) {
  const box = svg.value!.getBoundingClientRect()
  const x = (event.clientX - box.left) * (box.width ? WIDTH / box.width : 1)
  return Math.min(WIDTH, Math.max(0, x))
}

/** The value at `x` pixels: the bins span the chart. */
function valueAt(x: number) {
  const current = bins.value!
  return current.start + x / WIDTH * current.count * current.step
}

/** The values a brush from `from` to `to` pixels covers. */
function brushedValues(from: number, to: number): [number, number] {
  const current = bins.value!
  // An integer v is drawn from v to v + 1: a brush over any part of that
  // covers v.
  if (current.integers)
    return [Math.floor(valueAt(from)), Math.floor(valueAt(to))]
  // A column of one value is one bin across the chart.
  if (current.min === current.max)
    return [current.min, current.max]
  return [valueAt(from), valueAt(to)]
}

function publish() {
  const range = brush.value
  histogram.filter(range && range[1] > range[0] ? brushedValues(range[0], range[1]) : null)
}

// A brush is likely next: have Mosaic pre-aggregate now, not on its first move.
function onPointerEnter(event: PointerEvent) {
  if (!event.buttons)
    histogram.activate()
}

function onPointerDown(event: PointerEvent) {
  if (!bins.value)
    return
  const x = positionOf(event)
  svg.value?.setPointerCapture?.(event.pointerId)
  hovered.value = undefined
  const current = brush.value
  let mode: Drag['mode'] = 'new'
  // A brush too narrow to hold both edges apart only moves.
  if (current && current[1] - current[0] > 3 * EDGE) {
    if (Math.abs(x - current[0]) <= EDGE)
      mode = 'left'
    else if (Math.abs(x - current[1]) <= EDGE)
      mode = 'right'
    else if (x > current[0] && x < current[1])
      mode = 'move'
  }
  else if (current && x >= current[0] - EDGE && x <= current[1] + EDGE) {
    mode = 'move'
  }
  drag = { mode, origin: x, from: current && [...current], moved: false }
}

function onPointerMove(event: PointerEvent) {
  const x = positionOf(event)
  if (!drag) {
    if (bins.value)
      hovered.value = Math.min(bins.value.count - 1, Math.floor(x / binWidth.value))
    return
  }
  if (!drag.moved && Math.abs(x - drag.origin) < 1)
    return
  drag.moved = true
  const [from, to] = drag.from ?? [drag.origin, drag.origin]
  if (drag.mode === 'new') {
    brush.value = [Math.min(drag.origin, x), Math.max(drag.origin, x)]
  }
  else if (drag.mode === 'move') {
    const shift = Math.min(WIDTH - to, Math.max(-from, x - drag.origin))
    brush.value = [from + shift, to + shift]
  }
  else {
    const fixed = drag.mode === 'left' ? to : from
    brush.value = [Math.min(fixed, x), Math.max(fixed, x)]
  }
  publish()
}

function onPointerUp(event: PointerEvent) {
  svg.value?.releasePointerCapture?.(event.pointerId)
  // A click that is not on the brush clears it, as does a drag back to where it began.
  const range = brush.value
  if (range && ((drag && !drag.moved && drag.mode === 'new') || range[1] <= range[0])) {
    brush.value = undefined
    publish()
  }
  drag = undefined
}
</script>

<template>
  <figure v-if="ready && (bins || emptyTotal)" data-summary="histogram" class="relative flex flex-col gap-0.5 font-normal">
    <div class="flex items-end gap-1">
      <svg
        v-if="bins"
        ref="svg"
        :width="WIDTH"
        :height="HEIGHT"
        :viewBox="`0 0 ${WIDTH} ${HEIGHT}`"
        class="cursor-crosshair touch-none select-none"
        @pointerdown="onPointerDown"
        @pointermove="onPointerMove"
        @pointerup="onPointerUp"
        @pointerenter="onPointerEnter"
        @pointerleave="hovered = undefined"
      >
        <g data-layer="total" class="fill-(--ui-border-accented)">
          <rect v-for="(bar, index) in totalBars" :key="index" :x="bar.x" :y="HEIGHT - bar.height" :width="bar.width" :height="bar.height" />
        </g>
        <g data-layer="filtered" class="fill-primary">
          <rect v-for="(bar, index) in filteredBars" :key="index" :x="bar.x" :y="HEIGHT - bar.height" :width="bar.width" :height="bar.height" />
        </g>
        <rect
          v-if="brush"
          :x="brush[0]"
          :width="brush[1] - brush[0]"
          y="0"
          :height="HEIGHT"
          class="fill-primary/10 stroke-primary cursor-move"
        />
      </svg>
      <svg
        v-if="emptyTotal"
        data-segment="empty"
        :data-picked="emptyPicked || undefined"
        :width="EMPTY_WIDTH"
        :height="HEIGHT + 12"
        :viewBox="`0 0 ${EMPTY_WIDTH} ${HEIGHT + 12}`"
        class="cursor-pointer select-none"
        @pointermove="hovered = 'empty'"
        @pointerleave="hovered = undefined"
        @click="toggleEmpty"
      >
        <g data-layer="total" class="fill-(--ui-border-accented)">
          <rect x="1" :y="HEIGHT - emptyHeights.total" :width="EMPTY_WIDTH - 2" :height="emptyHeights.total" />
        </g>
        <g data-layer="filtered" class="fill-primary">
          <rect x="1" :y="HEIGHT - emptyHeights.filtered" :width="EMPTY_WIDTH - 2" :height="emptyHeights.filtered" />
        </g>
        <rect
          v-if="emptyPicked"
          x="0.5"
          y="0.5"
          :width="EMPTY_WIDTH - 1"
          :height="HEIGHT - 1"
          class="fill-none stroke-primary"
        />
        <text :x="EMPTY_WIDTH / 2" :y="HEIGHT + 10" text-anchor="middle" class="fill-(--ui-text-dimmed) text-[10px]" aria-hidden="true">∅</text>
      </svg>
    </div>
    <p
      v-if="readout"
      role="tooltip"
      class="absolute bottom-full left-0 z-10 whitespace-nowrap rounded-sm bg-inverted px-1.5 py-0.5 text-xs text-inverted"
    >
      {{ readout }}
    </p>
    <figcaption class="flex items-center gap-1 text-xs text-dimmed">
      <span>{{ caption }}</span>
      <template v-if="brush || emptyPicked">
        <span v-if="emptyPicked" class="text-highlighted">· Empty</span>
        <UButton
          size="xs"
          color="neutral"
          variant="ghost"
          icon="i-lucide-x"
          :aria-label="`Clear the filter on ${title ?? column}`"
          @click="clear"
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
