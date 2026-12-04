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
  column: string
  /** The column's DuckDB type. */
  type: string
  selection: Selection
}>()

/** The chart's size in SVG units: one unit is one pixel. */
const WIDTH = HISTOGRAM_WIDTH
const HEIGHT = 48
/** How close to a brush's edge, in pixels, a drag resizes it rather than moving it. */
const EDGE = 4

const histogram = connectColumnHistogram({
  coordinator: props.coordinator,
  table: props.table,
  column: props.column,
  type: props.type,
  selection: props.selection,
})
onBeforeUnmount(() => histogram.destroy())

const bins = histogram.bins
const error = histogram.error
const binWidth = computed(() => WIDTH / (bins.value?.count ?? 1))
const columnRows = computed(() => histogram.total.value.reduce((a, b) => a + b, 0))
const tallest = computed(() => Math.max(1, ...histogram.total.value))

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
  if (Number.isInteger(value))
    return value.toLocaleString('en')
  return Math.abs(value) >= 1
    ? value.toLocaleString('en', { maximumFractionDigits: 2 })
    : value.toLocaleString('en', { maximumSignificantDigits: 3 })
}

const caption = computed(() => bins.value && `${format(bins.value.min)} to ${format(bins.value.max)}`)

/** The values bin `index` holds, as a reader reads them. */
function binRange(current: HistogramBins, index: number) {
  const from = current.start + index * current.step
  if (current.integers) {
    const to = Math.min(from + current.step - 1, current.max)
    return to === from ? format(from) : `${format(from)} to ${format(to)}`
  }
  const to = index === current.count - 1 ? current.max : from + current.step
  return `${format(from)} to ${format(to)}`
}

const hovered = ref<number>()
const readout = computed(() => {
  const index = hovered.value
  if (index === undefined || !bins.value)
    return undefined
  const all = histogram.total.value[index] ?? 0
  // A failed filtered query leaves only the column's total to read.
  const left = error.value ? all : (histogram.filtered.value[index] ?? all)
  const rows = left === all ? `${all.toLocaleString('en')} ${all === 1 ? 'row' : 'rows'}` : `${left.toLocaleString('en')} of ${all.toLocaleString('en')} rows`
  const share = columnRows.value ? (left / columnRows.value * 100).toLocaleString('en', { maximumFractionDigits: 1 }) : '0'
  return `${binRange(bins.value, index)}: ${rows}, ${share} %`
})

/** The brushed range, in pixels from the chart's left edge. */
const brush = ref<[number, number]>()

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
  <figure v-if="bins" class="relative flex flex-col gap-0.5 font-normal">
    <svg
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
    <p
      v-if="readout"
      role="tooltip"
      class="absolute bottom-full left-0 z-10 whitespace-nowrap rounded-sm bg-inverted px-1.5 py-0.5 text-xs text-inverted"
    >
      {{ readout }}
    </p>
    <figcaption class="text-xs text-dimmed">
      {{ caption }}
    </figcaption>
    <p v-if="error" class="text-xs text-error">
      Not filtered: {{ error.message }}
    </p>
  </figure>
  <p v-else-if="error" class="text-xs font-normal text-error">
    No summary: {{ error.message }}
  </p>
</template>
