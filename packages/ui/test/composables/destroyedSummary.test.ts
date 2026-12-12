import type { MosaicClient } from '@uwdata/mosaic-core'
import type { ColumnCategories } from '../../app/composables/summaryTable/columnCategories'
import type { ColumnHistogram } from '../../app/composables/summaryTable/columnHistogram'
import type { PageEngine } from '../../app/composables/usePageEngine'
import { Selection } from '@uwdata/mosaic-core'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { connectColumnCategories } from '../../app/composables/summaryTable/columnCategories'
import { connectColumnHistogram } from '../../app/composables/summaryTable/columnHistogram'
import { usePageEngine } from '../../app/composables/usePageEngine'
import { createNodeDuckDB } from '../nodeDuckDB'

/**
 * A column summary destroyed while it reads its totals sends nothing more
 * (#312): its table may be dropped by then, and each query sent to it would
 * fail in DuckDB-WASM's one thread for nothing.
 */

const STORAGE = 'http://storage.test/object/'

const realFetch = globalThis.fetch
vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
  if (!url.startsWith(STORAGE))
    return realFetch(input, init)
  // 25 values twice each: the 20 most frequent are labelled, 5 are the tail.
  if (url.endsWith('-tail.csv'))
    return new Response(`id,name\n${Array.from({ length: 50 }, (_, i) => `${i},v${i % 25 + 1}`).join('\n')}\n`)
  return new Response('id,name,score\n1,Thoeris,0.5\n2,Gabija,1.5\n3,,\n')
})

beforeAll(async () => {
  usePageEngine({ duckdb: await createNodeDuckDB({}) })
}, 30_000)

const loadedNames: string[] = []
const spies: { mockRestore: () => void }[] = []
/** Summaries left to destroy, before their table is dropped, should a test fail. */
const summaries: { destroy: () => void }[] = []

afterEach(async () => {
  for (const spy of spies.splice(0))
    spy.mockRestore()
  for (const summary of summaries.splice(0))
    summary.destroy()
  for (const name of loadedNames.splice(0))
    await usePageEngine().drop(name)
})

/** A loaded table: `id,name,score` over three rows, or `id,name` with a tail of values. */
async function loadTable(rows: 'small' | 'tail' = 'small') {
  const engine = usePageEngine()
  const name = engine.newTableName()
  loadedNames.push(name)
  await engine.load(name, { url: `${STORAGE}${name}${rows === 'tail' ? '-tail' : ''}.csv`, format: 'csv' })
  return name
}

/**
 * The SQL of every query the page's coordinator is sent from now on, and the
 * client the next `connect` connects, whose `pending` is its `prepare()`.
 */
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

/**
 * The page's coordinator, but `destroyNow` is called once its `answers`-th
 * query answers (from 1), before the summary reading it goes on, counting
 * only the answers that come while `counting()` holds. `destroyNow` notes in
 * `destroyedAt` how many of `sent` had been sent by then.
 */
function destroyingAfter(sent: string[], answers: number, destroy: () => void, counting = () => true) {
  const { coordinator } = usePageEngine()
  const state: { destroyedAt?: number } = {}
  function destroyNow() {
    state.destroyedAt = sent.length
    destroy()
  }
  let answered = 0
  const destroying = Object.create(coordinator) as typeof coordinator
  destroying.query = ((sql, options) => coordinator.query(sql, options).then((result) => {
    if (counting() && ++answered === answers)
      destroyNow()
    return result
  })) as typeof coordinator.query
  return { coordinator: destroying, state, destroyNow }
}

describe('a column summary destroyed while it reads its totals', { timeout: 30_000 }, () => {
  // Its values table is derived, then three queries read its labelled values,
  // the rest and its empty cells: destroyed after the derive (0) or a query.
  it.each([0, 1, 2])('sends no query once a summary of categories is destroyed after %i of its reads', async (answers) => {
    const engine = usePageEngine()
    const name = await loadTable()
    const { sent, connected } = watchCoordinator()
    let categories: ColumnCategories | undefined
    const { coordinator, state, destroyNow } = destroyingAfter(sent, answers, () => categories!.destroy())
    const destroyingEngine: PageEngine = {
      ...engine,
      coordinator,
      derive: async (table, select) => {
        const derived = await engine.derive(table, select)
        if (answers === 0)
          destroyNow()
        return derived
      },
    }
    categories = connectColumnCategories({ engine: destroyingEngine, table: name, column: 'name', type: 'VARCHAR', selection: Selection.crossfilter() })

    await vi.waitFor(() => expect(state.destroyedAt).toBeDefined())
    await connected[0]!.pending
    expect(sent.slice(state.destroyedAt)).toEqual([])
    expect(categories.error.value).toBeUndefined()
  })

  it('reads every total of a summary of categories that is not destroyed', async () => {
    const engine = usePageEngine()
    const name = await loadTable()
    const { sent, connected } = watchCoordinator()
    const categories = connectColumnCategories({ engine, table: name, column: 'name', type: 'VARCHAR', selection: Selection.crossfilter() })
    summaries.push(categories)

    await vi.waitFor(() => expect(connected[0]?.initialized).toBe(true))
    expect(sent.length).toBeGreaterThanOrEqual(3)
    expect(categories.segments.value.map(segment => segment.segment)).toEqual(['value', 'value', 'empty'])
  })

  // A column of decimals reads its range, then its infinities, then its
  // counts: destroyed after the range (1) or the infinities (2). A column of
  // integers reads no infinities: its counts follow its range.
  it.each([
    { column: 'score', type: 'DOUBLE', answers: 1 },
    { column: 'score', type: 'DOUBLE', answers: 2 },
    { column: 'id', type: 'BIGINT', answers: 1 },
  ])('sends no query once a histogram of $type is destroyed after $answers of its reads', async ({ column, type, answers }) => {
    const name = await loadTable()
    const { sent, connected } = watchCoordinator()
    let histogram: ColumnHistogram | undefined
    const { coordinator, state } = destroyingAfter(sent, answers, () => histogram!.destroy())
    histogram = connectColumnHistogram({ coordinator, table: name, column, type, selection: Selection.crossfilter() })

    await vi.waitFor(() => expect(state.destroyedAt).toBeDefined())
    await connected[0]!.pending
    expect(sent.slice(state.destroyedAt)).toEqual([])
    expect(histogram.ready.value).toBe(false)
  })

  it('reads every total of a histogram that is not destroyed', async () => {
    const { coordinator } = usePageEngine()
    const name = await loadTable()
    const { sent, connected } = watchCoordinator()
    const histogram = connectColumnHistogram({ coordinator, table: name, column: 'score', type: 'DOUBLE', selection: Selection.crossfilter() })
    summaries.push(histogram)

    await vi.waitFor(() => expect(connected[0]?.initialized).toBe(true))
    expect(sent.length).toBeGreaterThanOrEqual(3)
    expect(histogram.ready.value).toBe(true)
    expect(histogram.emptyTotal.value).toBe(1)
  })

  // A value of the tail is read by two queries: the value, then its rows the
  // other filters leave. Its caller picks it once read, so a value read for a
  // destroyed summary would set a filter nothing draws.
  it.each([1, 2])('reads no tail value once a summary of categories is destroyed after %i of its queries', async (answers) => {
    const engine = usePageEngine()
    const name = await loadTable('tail')
    const { sent, connected } = watchCoordinator()
    let categories: ColumnCategories | undefined
    let armed = false
    const { coordinator, state } = destroyingAfter(sent, answers, () => categories!.destroy(), () => armed)
    categories = connectColumnCategories({ engine: { ...engine, coordinator }, table: name, column: 'name', type: 'VARCHAR', selection: Selection.crossfilter() })
    summaries.push(categories)
    await vi.waitFor(() => expect(connected[0]?.initialized).toBe(true))
    expect(categories.segments.value.at(-1)).toMatchObject({ segment: 'tail', values: 5 })

    armed = true
    expect(await categories.tailValueRanked(0)).toBeUndefined()
    expect(state.destroyedAt).toBeDefined()
    expect(sent.slice(state.destroyedAt)).toEqual([])
  })

  it('reads no tail value of a summary of categories already destroyed', async () => {
    const engine = usePageEngine()
    const name = await loadTable('tail')
    const { sent, connected } = watchCoordinator()
    const categories = connectColumnCategories({ engine, table: name, column: 'name', type: 'VARCHAR', selection: Selection.crossfilter() })
    await vi.waitFor(() => expect(connected[0]?.initialized).toBe(true))

    categories.destroy()
    const destroyedAt = sent.length
    expect(await categories.tailValueRanked(0)).toBeUndefined()
    expect(sent.slice(destroyedAt)).toEqual([])
  })

  it('reads a tail value of a summary of categories that is not destroyed', async () => {
    const engine = usePageEngine()
    const name = await loadTable('tail')
    const { connected } = watchCoordinator()
    const categories = connectColumnCategories({ engine, table: name, column: 'name', type: 'VARCHAR', selection: Selection.crossfilter() })
    summaries.push(categories)
    await vi.waitFor(() => expect(connected[0]?.initialized).toBe(true))

    // Ties read alphabetically, so the tail holds v5 to v9.
    expect(await categories.tailValueRanked(0)).toEqual({ value: 'v5', rows: 2, left: 2 })
  })
})
