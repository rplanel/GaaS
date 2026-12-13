<script setup lang="ts">
import type { ColumnHistogram, HistogramBins } from '../../composables/summaryTable/columnHistogram'
import { format as d3Format } from 'd3'
import { HISTOGRAM_WIDTH } from '../../composables/summaryTable/columnHistogram'

/**
 * The column summary of a column of numbers: a histogram of its total in
 * grey, under the rows the other columns' filters leave in colour. Brushing a
 * range filters the table to it, and dims the bars outside it; the brush
 * moves when dragged from inside, is resized from an edge, and a click
 * outside it clears it.
 *
 * The histogram it draws is its table's (`connectColumnHistogram`), not its
 * own: a column hidden and shown again draws the filter it kept.
 */
const props = defineProps<{
  histogram: ColumnHistogram
  /** The column's name in the table. */
  column: string
  /** The column's title, as its header draws it, which the labels name it by; its name by default. */
  title?: string
}>()

/** The chart's size in SVG units: one unit is one pixel. */
const WIDTH = HISTOGRAM_WIDTH
const HEIGHT = 48
/**
 * How close to a brush's edge, in pixels, a drag resizes it rather than
 * moving it: half the width of the strip drawn over each edge.
 */
const EDGE = 4
const EDGE_NAMES = ['left', 'right'] as const

/** The ∅ bar's width, beside the bins. */
const EMPTY_WIDTH = 12

const histogram = props.histogram
// Not drawn, it sends no query; its table destroys it, filter and all.
// Drawn out of view, its table pauses it too (#305).
histogram.resume()
onBeforeUnmount(() => histogram.pause())

const redrawing = histogram.redrawing

/** The brushed range, in pixels from the chart's left edge. */
const brush = histogram.brush

/** Whether the brush is wide enough to hold both edge zones apart: a narrower one only moves. */
function isResizable(range: [number, number] | undefined): range is [number, number] {
  return !!range && range[1] - range[0] > 3 * EDGE
}
const resizable = computed(() => isResizable(brush.value))

/**
 * How the coloured bars outside the brush are drawn: dimmed to 30 % under a
 * brush, which they would otherwise hide (#300), and faded to 40 % of that
 * while redrawing, as the bars under it are (!312 R5).
 */
const outsideBrush = computed(() => brush.value
  ? (redrawing.value ? 'opacity-12' : 'opacity-30')
  : (redrawing.value ? 'opacity-40' : ''))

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

/** A value from 10⁹ up, as a label shows it: `1.7e+18`. */
const scientific = d3Format('.3~e')

/**
 * A value as the caption, a bin's name and the range inputs' placeholders
 * show it. The range inputs themselves keep every digit.
 */
function format(value: number) {
  if (!Number.isFinite(value))
    return value > 0 ? '∞' : '−∞'
  if (Math.abs(value) >= 1e9)
    return scientific(value)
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

/** What a bin or the ∅ bar holds: its range, its rows the other columns' filters leave, and their share of the column. */
function describe(index: number | 'empty') {
  const isEmpty = index === 'empty'
  if (!isEmpty && !bins.value)
    return undefined
  const all = isEmpty ? emptyTotal.value : histogram.total.value[index] ?? 0
  // A failed filtered query leaves only the column's total to read.
  const left = error.value ? all : isEmpty ? histogram.emptyFiltered.value : (histogram.filtered.value[index] ?? all)
  const rows = left === all ? `${all.toLocaleString('en')} ${all === 1 ? 'row' : 'rows'}` : `${left.toLocaleString('en')} of ${all.toLocaleString('en')} rows`
  const share = columnRows.value ? (left / columnRows.value * 100).toLocaleString('en', { maximumFractionDigits: 1 }) : '0'
  return { name: isEmpty ? 'Empty' : binRange(bins.value!, index), rows, share: `${share} %` }
}

/** A bin's or the ∅ bar's accessible name: "1 to 14, 14 rows, 5.6 %". */
function accessibleName(index: number | 'empty') {
  const described = describe(index)
  return described && `${described.name}, ${described.rows}, ${described.share}`
}

/** The bin under the pointer, or the ∅ bar. */
const hovered = ref<number | 'empty'>()
const readout = computed(() => {
  const described = hovered.value === undefined ? undefined : describe(hovered.value)
  return described && `${described.name}: ${described.rows}, ${described.share}`
})

/** Enter or Space on the ∅ bar toggles its filter, as a click does. */
function onEmptyKeydown(event: KeyboardEvent) {
  if (event.key !== 'Enter' && event.key !== ' ')
    return
  event.preventDefault()
  toggleEmpty()
}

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

/** Whether the "Filter range" inputs are open. */
const rangeOpen = ref(false)
const rangeId = useId()
/** The brushed range's clip, under which the bars are drawn undimmed. */
const clipId = useId()
/** The range inputs' text: an empty one leaves its end of the range open. */
const rangeText = histogram.rangeText

function publish() {
  const range = brush.value
  const values = range && range[1] > range[0] ? brushedValues(range[0], range[1]) : null
  histogram.filter(values)
  // The range inputs follow the brush, then show what it keeps once it ends.
  rangeText.value = values ? { from: inputText(values[0]), to: inputText(values[1]) } : { from: '', to: '' }
}

// A brush cleared, by a click, a control or the page, clears the inputs too.
watch(brush, (range) => {
  if (!range)
    rangeText.value = { from: '', to: '' }
})

/** An extreme a brush keeps, as its input shows it: an infinite one is an open end, which keeps it too. */
function keptText(value: number) {
  return Number.isFinite(value) ? String(value) : ''
}

let keptReads = 0
/**
 * Show in the range inputs the lowest and highest values the brush keeps,
 * so that typed back they keep the same rows. A brush over no value keeps
 * the values it covers, which keep none either.
 */
async function showKept() {
  const range = brush.value
  if (!range || range[1] <= range[0])
    return
  const read = ++keptReads
  const kept = await histogram.keptBy(brushedValues(range[0], range[1])).catch(() => undefined)
  if (read !== keptReads || brush.value !== range || !kept)
    return
  rangeText.value = { from: keptText(kept[0]), to: keptText(kept[1]) }
}

/** The pixel `value` is drawn at, within the chart. */
function pixelOf(value: number) {
  const current = bins.value!
  return Math.min(WIDTH, Math.max(0, (value - current.start) / (current.count * current.step) * WIDTH))
}

/** A brushed value as a range input shows it: to a tenth of a pixel's worth of values. */
function inputText(value: number) {
  const current = bins.value!
  if (current.integers)
    return String(value)
  const perPixel = current.count * current.step / WIDTH
  const digits = perPixel > 0 ? Math.min(10, Math.max(0, Math.ceil(-Math.log10(perPixel)) + 1)) : 10
  return String(Number(value.toFixed(digits)))
}

function boundOf(text: string) {
  if (text.trim() === '')
    return undefined
  const value = Number(text)
  return Number.isNaN(value) ? undefined : value
}

/**
 * Filter to the range typed, exactly, and draw the brush over the pixels it
 * covers. An empty bound leaves its end open; both empty clear the filter.
 */
function onRangeInput(end: 'from' | 'to', text: string | number) {
  rangeText.value = { ...rangeText.value, [end]: String(text) }
  const current = bins.value
  if (!current)
    return
  const low = boundOf(rangeText.value.from)
  const high = boundOf(rangeText.value.to)
  if (low === undefined && high === undefined) {
    brush.value = undefined
    histogram.filterBetween(undefined, undefined)
    return
  }
  // Bounds typed in either order are one range. An open end is not sorted:
  // a bound typed past every value keeps no row.
  const [from, to] = low !== undefined && high !== undefined && low > high ? [high, low] : [low, high]
  histogram.filterBetween(from, to)
  const left = pixelOf(from ?? current.start)
  // An integer v is drawn from v to v + 1: the brush covers it, and no more.
  const right = to === undefined
    ? WIDTH
    : current.integers ? pixelOf(to + 1) - 0.01 : pixelOf(to)
  brush.value = [left, Math.max(left, right)]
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
  if (isResizable(current)) {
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
  else if (drag?.moved) {
    void showKept()
  }
  drag = undefined
}
</script>

<template>
  <figure v-if="ready && (bins || emptyTotal)" data-summary="histogram" :aria-busy="redrawing || undefined" class="relative flex flex-col gap-0.5 font-normal">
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
          <rect
            v-for="(bar, index) in totalBars"
            :key="index"
            role="img"
            :aria-label="accessibleName(index)"
            :x="bar.x"
            :y="HEIGHT - bar.height"
            :width="bar.width"
            :height="bar.height"
          />
        </g>
        <!--
          A column's own filter never narrows its own bars, so a brush over
          them in their colour would not show (#300): the bars are dimmed, and
          those under the brush drawn again in full, clipped to it.
        -->
        <defs v-if="brush">
          <clipPath :id="clipId">
            <rect :x="brush[0]" :width="brush[1] - brush[0]" y="0" :height="HEIGHT" />
          </clipPath>
        </defs>
        <g data-layer="filtered" class="fill-primary" :class="outsideBrush" aria-hidden="true">
          <rect v-for="(bar, index) in filteredBars" :key="index" :x="bar.x" :y="HEIGHT - bar.height" :width="bar.width" :height="bar.height" />
        </g>
        <g v-if="brush" data-layer="brushed" class="fill-primary" :class="{ 'opacity-40': redrawing }" :clip-path="`url(#${clipId})`" aria-hidden="true">
          <rect v-for="(bar, index) in filteredBars" :key="index" :x="bar.x" :y="HEIGHT - bar.height" :width="bar.width" :height="bar.height" />
        </g>
        <rect
          v-if="brush"
          :x="brush[0]"
          :width="brush[1] - brush[0]"
          y="0"
          :height="HEIGHT"
          class="fill-primary/10 stroke-primary cursor-move"
          aria-hidden="true"
        />
        <!--
          Its edges, in the text colour, show over full and dimmed bars alike;
          over each, a strip the width of the zone a drag resizes from shows
          the resize cursor (#319). A line at the chart's end is drawn a pixel
          in, whole; the lines take no pointer, so the brush's cursor shows.
        -->
        <g v-if="brush" data-layer="edges" aria-hidden="true">
          <line
            v-for="(x, index) in brush"
            :key="index"
            :data-edge="EDGE_NAMES[index]"
            :x1="Math.min(WIDTH - 1, Math.max(1, x))"
            :x2="Math.min(WIDTH - 1, Math.max(1, x))"
            y1="0"
            :y2="HEIGHT"
            stroke-width="2"
            class="stroke-(--ui-text) pointer-events-none"
          />
          <template v-if="resizable">
            <rect
              v-for="(x, index) in brush"
              :key="index"
              :data-edge="EDGE_NAMES[index]"
              :x="x - EDGE"
              :width="2 * EDGE"
              y="0"
              :height="HEIGHT"
              class="fill-transparent cursor-ew-resize"
            />
          </template>
          <!-- A narrow brush only moves, from up to an edge zone outside it. -->
          <rect
            v-else
            data-zone="move"
            :x="brush[0] - EDGE"
            :width="brush[1] - brush[0] + 2 * EDGE"
            y="0"
            :height="HEIGHT"
            class="fill-transparent cursor-move"
          />
        </g>
      </svg>
      <svg
        v-if="emptyTotal"
        data-segment="empty"
        :data-picked="emptyPicked || undefined"
        role="button"
        tabindex="0"
        :aria-pressed="emptyPicked"
        :aria-label="accessibleName('empty')"
        :width="EMPTY_WIDTH"
        :height="HEIGHT + 12"
        :viewBox="`0 0 ${EMPTY_WIDTH} ${HEIGHT + 12}`"
        class="cursor-pointer select-none outline-none focus-visible:outline-2 focus-visible:outline-primary"
        @pointermove="hovered = 'empty'"
        @pointerleave="hovered = undefined"
        @click="toggleEmpty"
        @keydown="onEmptyKeydown"
        @focus="hovered = 'empty'"
        @blur="hovered = undefined"
      >
        <g data-layer="total" class="fill-(--ui-border-accented)" aria-hidden="true">
          <rect x="1" :y="HEIGHT - emptyHeights.total" :width="EMPTY_WIDTH - 2" :height="emptyHeights.total" />
        </g>
        <!-- A brush keeps no empty row: the ∅ bar is outside it. -->
        <g data-layer="filtered" class="fill-primary" :class="outsideBrush" aria-hidden="true">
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
      <span v-if="redrawing">· Redrawing…</span>
      <UButton
        v-if="bins"
        size="xs"
        color="neutral"
        variant="ghost"
        icon="i-lucide-sliders-horizontal"
        :aria-label="`Filter range of ${title ?? column}`"
        :aria-expanded="rangeOpen"
        :aria-controls="rangeId"
        @click="rangeOpen = !rangeOpen"
      />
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
    <div v-if="bins && rangeOpen" :id="rangeId" class="flex items-center gap-1">
      <UInput
        type="number"
        step="any"
        size="xs"
        class="w-24"
        :model-value="rangeText.from"
        :placeholder="format(bins.lowest)"
        :aria-label="`From, the lowest ${title ?? column} kept`"
        @update:model-value="onRangeInput('from', $event)"
      />
      <span class="text-xs text-dimmed" aria-hidden="true">–</span>
      <UInput
        type="number"
        step="any"
        size="xs"
        class="w-24"
        :model-value="rangeText.to"
        :placeholder="format(bins.highest)"
        :aria-label="`To, the highest ${title ?? column} kept`"
        @update:model-value="onRangeInput('to', $event)"
      />
    </div>
    <p v-if="error" class="text-xs text-error">
      Not filtered: {{ error.message }}
    </p>
  </figure>
  <p v-else-if="error" class="text-xs font-normal text-error">
    No summary: {{ error.message }}
  </p>
</template>
