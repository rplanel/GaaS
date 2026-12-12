<script setup lang="ts">
import type { CategoryPick, CategorySegment, ColumnCategories, TailValue } from '../../composables/summaryTable/columnCategories'

/**
 * The column summary of a column of categories: one bar split into segments
 * by count (the most frequent values, the tail, the unique values and ∅),
 * the column's total in grey under the rows the other columns' filters leave
 * in colour. Picking a segment filters the table to it, and picking it again
 * clears the filter; inside the striped tail, each value is read and picked
 * by its position.
 *
 * The categories it draws are its table's (`connectColumnCategories`), not
 * its own: a column hidden and shown again draws the filter it kept.
 */
const props = defineProps<{
  categories: ColumnCategories
  /** The column's name in the table. */
  column: string
  /** The column's title, as its header draws it, which the labels name it by; its name by default. */
  title?: string
}>()

/** The chart's size in SVG units: one unit is one pixel. */
const WIDTH = 200
const HEIGHT = 20
/** The narrowest a segment is drawn, however few rows it holds. */
const MIN_WIDTH = 1
/** About how wide a character of a segment's label is, in pixels. */
const CHAR_WIDTH = 6
/** How far each arrow key steps through the tail's values. */
const TAIL_STEPS: Record<string, number> = { ArrowLeft: -1, ArrowUp: -1, ArrowRight: 1, ArrowDown: 1 }

const categories = props.categories
// Not drawn, it sends no query; its table destroys it, filter and all.
// Drawn out of view, its table pauses it too (#305).
categories.resume()
onBeforeUnmount(() => categories.pause())

/** Whether the filters changed while it was paused, and it has not drawn what they leave yet. */
const updating = categories.updating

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
/** Bumped by each move or step, so that a tail value read late does not overwrite a newer readout. */
let reads = 0

/** What a segment holds: its name, its rows the other columns' filters leave, and their share of the column. */
function describeSegment(segment: CategorySegment & { index: number }) {
  // A failed filtered query leaves only the column's total to read.
  const left = error.value ? segment.rows : (categories.filtered.value[segment.index] ?? segment.rows)
  return { name: nameOf(segment), rows: rowsText(left, segment.rows), share: `${shareText(left)} %` }
}

function describeTailValue(tailValue: TailValue) {
  const left = error.value ? tailValue.rows : tailValue.left
  return { name: tailValue.value, rows: rowsText(left, tailValue.rows), share: `${shareText(left)} %` }
}

/** A readout: "Thoeris: 3,727 rows, 0.2 %". */
function readoutOf({ name, rows, share }: ReturnType<typeof describeSegment>) {
  return `${name}: ${rows}, ${share}`
}

const pickedText = computed(() => {
  const pick = picked.value
  if (!pick)
    return undefined
  return pick.segment === 'value' ? pick.value : pick.segment === 'unique' ? 'Unique values' : 'Empty'
})

/** The tail's value the keyboard has reached, by rank, and the value read there. */
const tailStep = ref<{ rank: number, value?: TailValue }>()

/**
 * A segment's accessible name, "Thoeris, 3,727 rows, 0.2 %". The tail's
 * names the value the keyboard has reached in it, if any.
 */
function accessibleName(segment: CategorySegment & { index: number }) {
  const step = tailStep.value
  if (segment.segment === 'tail' && step?.value) {
    const { name, rows, share } = describeTailValue(step.value)
    return `${name}, ${rows}, ${share}, ${step.rank + 1} of ${segment.values.toLocaleString('en')} in the tail`
  }
  const { name, rows, share } = describeSegment(segment)
  // The tail is pressed for one of its values: say which.
  const pickedInTail = segment.segment === 'tail' && isPicked(segment) ? `, ${pickedText.value} picked` : ''
  return `${name}, ${rows}, ${share}${pickedInTail}`
}

/** Read the tail's value of rank `rank` and show it, unless a newer readout came first. */
async function stepTail(rank: number) {
  const read = ++reads
  // Until it is read, no value is reached: Enter does not pick the one left.
  tailStep.value = { rank }
  let tailValue: TailValue | undefined
  try {
    tailValue = await categories.tailValueRanked(rank)
  }
  catch {
    tailValue = undefined
  }
  if (read !== reads)
    return
  tailStep.value = { rank, value: tailValue }
  readout.value = tailValue && readoutOf(describeTailValue(tailValue))
}

async function onPointerMove(event: PointerEvent) {
  const read = ++reads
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
    if (read === reads)
      readout.value = tailValue && readoutOf(describeTailValue(tailValue))
    return
  }
  readout.value = readoutOf(describeSegment(segment))
}

function onPointerLeave() {
  reads++
  readout.value = undefined
}

/** A focused segment shows its readout, as hovering it does. */
function onFocus(segment: CategorySegment & { index: number }) {
  reads++
  readout.value = segment.segment === 'tail' ? undefined : readoutOf(describeSegment(segment))
}

function onBlur() {
  reads++
  tailStep.value = undefined
  readout.value = undefined
}

/** Whether a segment is pressed: the tail, while the keyboard has reached one of its values, says whether that value is picked. */
function isPressed(segment: CategorySegment) {
  const reached = segment.segment === 'tail' ? tailStep.value?.value : undefined
  return reached ? samePick(picked.value, { segment: 'value', value: reached.value }) : isPicked(segment)
}

function samePick(a: CategoryPick | undefined, b: CategoryPick) {
  return a?.segment === b.segment && (a.segment !== 'value' || a.value === (b as { value: string }).value)
}

/** Pick `pick`, or drop the column's filter when it is the one picked. */
function toggle(pick: CategoryPick) {
  categories.pick(samePick(picked.value, pick) ? undefined : pick)
}

async function onClick(event: MouseEvent) {
  const x = positionOf(event)
  const segment = segmentAt(x)
  if (!segment)
    return
  if (segment.segment === 'tail') {
    const tailValue = await tailValueAt(segment, x)
    if (tailValue)
      toggle({ segment: 'value', value: tailValue.value })
    return
  }
  toggle(segment.segment === 'value' ? { segment: 'value', value: segment.value! } : { segment: segment.segment })
}

/**
 * Enter or Space toggles a segment's filter, as a click does. In the tail,
 * the arrow keys step through its values, and Enter or Space toggles the one
 * reached, or reaches the first.
 */
function onKeydown(event: KeyboardEvent, segment: CategorySegment) {
  if (segment.segment === 'tail' && TAIL_STEPS[event.key] !== undefined) {
    event.preventDefault()
    const rank = tailStep.value?.rank
    void stepTail(rank === undefined ? 0 : Math.min(segment.values - 1, Math.max(0, rank + TAIL_STEPS[event.key]!)))
    return
  }
  if (event.key !== 'Enter' && event.key !== ' ')
    return
  event.preventDefault()
  if (segment.segment === 'value') {
    toggle({ segment: 'value', value: segment.value! })
  }
  else if (segment.segment !== 'tail') {
    toggle({ segment: segment.segment })
  }
  else {
    // While a value is being read, Enter waits for it rather than picking another.
    const step = tailStep.value
    if (step?.value)
      toggle({ segment: 'value', value: step.value.value })
    // A tail value is picked: Enter drops it, as on any picked segment.
    else if (!step && isPicked(segment))
      categories.pick(undefined)
    else if (!step)
      void stepTail(0)
  }
}
</script>

<template>
  <figure v-if="segments.length" data-summary="categories" :aria-busy="updating || undefined" class="relative flex flex-col gap-0.5 font-normal">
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
          role="button"
          tabindex="0"
          :aria-pressed="isPressed(segment)"
          :aria-label="accessibleName(segment)"
          :aria-keyshortcuts="segment.segment === 'tail' ? 'ArrowLeft ArrowRight' : undefined"
          :x="segment.x"
          y="0"
          :width="Math.max(0, segment.width - 0.5)"
          :height="HEIGHT"
          class="outline-none focus-visible:stroke-(--ui-text-highlighted) focus-visible:stroke-2"
          @keydown="onKeydown($event, segment)"
          @focus="onFocus(segment)"
          @blur="onBlur"
        />
      </g>
      <g data-layer="filtered" class="fill-primary" :class="{ 'opacity-40': updating }" aria-hidden="true">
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
      <span v-if="updating">· Updating…</span>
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
