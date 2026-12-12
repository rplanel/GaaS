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

async function loadTable() {
  const engine = usePageEngine()
  const name = engine.newTableName()
  loadedNames.push(name)
  await engine.load(name, { url: `${STORAGE}${name}.csv`, format: 'csv' })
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
 * query answers (from 1), before the summary reading it goes on. `destroyNow`
 * notes in `destroyedAt` how many of `sent` had been sent by then.
 */
function destroyingAfter(sent: string[], answers: number, destroy: () => void) {
  const { coordinator } = usePageEngine()
  const state: { destroyedAt?: number } = {}
  function destroyNow() {
    state.destroyedAt = sent.length
    destroy()
  }
  let answered = 0
  const destroying = Object.create(coordinator) as typeof coordinator
  destroying.query = ((sql, options) => coordinator.query(sql, options).then((result) => {
    if (++answered === answers)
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
  // counts: destroyed after the range (1) or the infinities (2).
  it.each([1, 2])('sends no query once a histogram is destroyed after %i of its reads', async (answers) => {
    const name = await loadTable()
    const { sent, connected } = watchCoordinator()
    let histogram: ColumnHistogram | undefined
    const { coordinator, state } = destroyingAfter(sent, answers, () => histogram!.destroy())
    histogram = connectColumnHistogram({ coordinator, table: name, column: 'score', type: 'DOUBLE', selection: Selection.crossfilter() })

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
})
