import type { MosaicClient } from '@uwdata/mosaic-core'
import { clausePoint, Selection } from '@uwdata/mosaic-core'
import { column } from '@uwdata/mosaic-sql'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { connectColumnCategories } from '../../app/composables/summaryTable/columnCategories'
import { connectColumnHistogram } from '../../app/composables/summaryTable/columnHistogram'
import { usePageEngine } from '../../app/composables/usePageEngine'
import { createNodeDuckDB } from '../nodeDuckDB'

/**
 * A column summary paused, as one scrolled out of view is, answers no filter
 * change; resumed, it reads the current one, and says it is redrawing until
 * that answer is drawn (#305).
 */

const STORAGE = 'http://storage.test/object/'

const realFetch = globalThis.fetch
vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
  if (!url.startsWith(STORAGE))
    return realFetch(input, init)
  return new Response('id,name,score\n1,Thoeris,0.5\n2,Gabija,1.5\n3,,\n')
})

beforeAll(async () => {
  usePageEngine({ duckdb: await createNodeDuckDB({}) })
}, 30_000)

const loadedNames: string[] = []
const spies: { mockRestore: () => void }[] = []
const summaries: { destroy: () => void }[] = []

afterEach(async () => {
  for (const spy of spies.splice(0))
    spy.mockRestore()
  for (const summary of summaries.splice(0))
    summary.destroy()
  for (const name of loadedNames.splice(0))
    await usePageEngine().drop(name)
})

/** A loaded table, `id,name,score`: Thoeris 0.5, Gabija 1.5, and an empty row. */
async function loadTable() {
  const engine = usePageEngine()
  const name = engine.newTableName()
  loadedNames.push(name)
  await engine.load(name, { url: `${STORAGE}${name}.csv`, format: 'csv' })
  return name
}

/** The SQL of every query the page's coordinator is sent from now on, and the clients it connects. */
function watchCoordinator() {
  const { coordinator } = usePageEngine()
  const sent: string[] = []
  const query = coordinator.query.bind(coordinator)
  spies.push(vi.spyOn(coordinator, 'query').mockImplementation((sql, options) => {
    sent.push(String(sql))
    return query(sql, options)
  }))
  const connected: MosaicClient[] = []
  const connect = coordinator.connect.bind(coordinator)
  spies.push(vi.spyOn(coordinator, 'connect').mockImplementation((client) => {
    connected.push(client)
    return connect(client)
  }))
  return { sent, connected }
}

/** What sets the filters on other columns: each filter it sets replaces the last. */
const otherColumn = { reset() {} }

/** A filter on another column, as a summary or a sibling plot sets: `field` is `value`. */
function filterOn(selection: Selection, field: string, value: unknown) {
  selection.update(clausePoint(column(field), value, { source: otherColumn }))
}

/**
 * Each kind of column summary, connected over the loaded table, with what
 * its filtered layer reads and a filter on another column.
 */
const KINDS = [
  {
    kind: 'histogram',
    connect: (table: string, selection: Selection) => {
      const histogram = connectColumnHistogram({ coordinator: usePageEngine().coordinator, table, column: 'score', type: 'DOUBLE', selection })
      return { summary: histogram, left: () => histogram.filtered.value.reduce((a, b) => a + b, 0) + histogram.emptyFiltered.value }
    },
    // Gabija's row: one row left, its score in the last bin.
    filter: (selection: Selection) => filterOn(selection, 'name', 'Gabija'),
    // Thoeris's score.
    own: (summary: { filter: (range: [number, number]) => void }) => summary.filter([0, 1]),
  },
  {
    kind: 'summary of categories',
    connect: (table: string, selection: Selection) => {
      const categories = connectColumnCategories({ engine: usePageEngine(), table, column: 'name', type: 'VARCHAR', selection })
      return { summary: categories, left: () => categories.filtered.value.reduce((a, b) => a + b, 0) }
    },
    // Score 1.5: Gabija's row alone.
    filter: (selection: Selection) => filterOn(selection, 'score', 1.5),
    own: (summary: { pick: (pick: { segment: 'value', value: string }) => void }) => summary.pick({ segment: 'value', value: 'Thoeris' }),
  },
] as const

describe('a paused column summary', { timeout: 30_000 }, () => {
  it.each(KINDS)('sends no query on a filter change while a $kind is paused, and is redrawing once resumed until it draws the current one', async ({ connect, filter }) => {
    const name = await loadTable()
    const { sent, connected } = watchCoordinator()
    const selection = Selection.crossfilter()
    const { summary, left } = connect(name, selection)
    summaries.push(summary)
    await vi.waitFor(() => expect(connected[0]?.initialized).toBe(true))
    await connected[0]!.pending
    expect(left()).toBe(3)
    expect(summary.redrawing.value).toBe(false)

    summary.pause()
    const pausedAt = sent.length
    filter(selection)
    await connected[0]!.pending
    expect(sent.slice(pausedAt)).toEqual([])
    expect(summary.redrawing.value).toBe(true)

    summary.resume()
    // Its query is sent, and has not answered: the old layer is not current.
    expect(sent.length).toBeGreaterThan(pausedAt)
    expect(summary.redrawing.value).toBe(true)
    expect(left()).toBe(3)
    await vi.waitFor(() => expect(summary.redrawing.value).toBe(false))
    expect(left()).toBe(1)
  })

  it.each(KINDS)('is not redrawing and sends no query once a $kind resumes with no filter changed meanwhile', async ({ connect }) => {
    const name = await loadTable()
    const { sent, connected } = watchCoordinator()
    const { summary } = connect(name, Selection.crossfilter())
    summaries.push(summary)
    await vi.waitFor(() => expect(connected[0]?.initialized).toBe(true))
    await connected[0]!.pending

    summary.pause()
    const pausedAt = sent.length
    summary.resume()
    await connected[0]!.pending
    expect(sent.slice(pausedAt)).toEqual([])
    expect(summary.redrawing.value).toBe(false)
  })

  it('stays redrawing when paused again before its answer, and a filter changes then', async () => {
    const name = await loadTable()
    const { connected } = watchCoordinator()
    const selection = Selection.crossfilter()
    const { summary, left } = KINDS[0].connect(name, selection)
    summaries.push(summary)
    await vi.waitFor(() => expect(connected[0]?.initialized).toBe(true))
    await connected[0]!.pending

    summary.pause()
    filterOn(selection, 'name', 'Gabija')
    summary.resume()
    const answered = connected[0]!.pending
    summary.pause()
    filterOn(selection, 'name', 'Thoeris')
    // Gabija's answer is drawn, but is not what the filters leave now.
    await answered
    expect(left()).toBe(1)
    expect(summary.redrawing.value).toBe(true)

    summary.resume()
    await vi.waitFor(() => expect(summary.redrawing.value).toBe(false))
    // Thoeris's row: one row left, its score in the first bin.
    expect(summary.filtered.value[0]).toBe(1)
  })

  // R1 on !312: the newest filter being its own, Mosaic would skip it, and
  // read the column unfiltered.
  it.each(KINDS)('reads the other columns\' filters once a $kind resumes after its own filter changed while paused', async ({ connect, filter, own }) => {
    const name = await loadTable()
    const { connected } = watchCoordinator()
    const selection = Selection.crossfilter()
    const { summary, left } = connect(name, selection)
    summaries.push(summary)
    await vi.waitFor(() => expect(connected[0]?.initialized).toBe(true))
    await connected[0]!.pending
    filter(selection)
    await vi.waitFor(() => expect(left()).toBe(1))

    summary.pause()
    own(summary as never)
    await selection.pending('value')
    summary.resume()
    await vi.waitFor(() => expect(summary.redrawing.value).toBe(false))
    expect(left()).toBe(1)
  })

  // R4 on !312: a summary paused and resumed before its first answer is
  // current only once the query sent on the second resume answers.
  it('stays redrawing until the query sent on its last resume answers', async () => {
    const name = await loadTable()
    const { connected } = watchCoordinator()
    const selection = Selection.crossfilter()
    const { summary } = KINDS[0].connect(name, selection)
    summaries.push(summary)
    await vi.waitFor(() => expect(connected[0]?.initialized).toBe(true))
    await connected[0]!.pending

    summary.pause()
    filterOn(selection, 'name', 'Gabija')
    summary.resume()
    const first = connected[0]!.pending
    summary.pause()
    filterOn(selection, 'name', 'Thoeris')
    await selection.pending('value')
    summary.resume()
    const second = connected[0]!.pending
    expect(second).not.toBe(first)

    await first
    expect(summary.redrawing.value).toBe(true)
    await second
    await vi.waitFor(() => expect(summary.redrawing.value).toBe(false))
    expect(summary.filtered.value[0]).toBe(1)
  })
})
