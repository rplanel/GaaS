import type { ColumnHistogram } from '../../app/composables/summaryTable/columnHistogram'
import type { SummaryTableLayout } from '../../app/types/summaryTable'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Selection } from '@uwdata/mosaic-core'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { connectColumnHistogram } from '../../app/composables/summaryTable/columnHistogram'
import { usePageEngine } from '../../app/composables/usePageEngine'
import { createNodeDuckDB } from '../nodeDuckDB'

/**
 * The drop of a loaded table (`PageEngine.drop`), over a real DuckDB.
 */

const STORAGE = 'http://storage.test/object/'
/** `systems.parquet`: 250 rows. */
const PARQUET = `${STORAGE}systems.parquet`

const realFetch = globalThis.fetch
vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
  if (!url.startsWith(STORAGE))
    return realFetch(input, init)
  if (url.endsWith('-reloaded.csv'))
    return new Response('id,name\n1,Thoeris\n')
  // Bytes that are no UTF-8 text: DuckDB refuses to read them.
  if (url.endsWith('-unreadable.csv'))
    return new Response(new Uint8Array([0x69, 0x64, 0x0A, 0xFF, 0xFE, 0x0A]))
  return new Response('id,name\n1,Thoeris\n2,Gabija\n3,Zorya\n')
})

let duckdb: Awaited<ReturnType<typeof createNodeDuckDB>>

beforeAll(async () => {
  duckdb = await createNodeDuckDB({ [PARQUET]: join(dirname(fileURLToPath(import.meta.url)), '../fixtures/summaryTable/systems.parquet') })
  usePageEngine({ duckdb })
}, 30_000)

// happy-dom's frame is one immediate tick, shorter than DuckDB takes to
// answer a query, so a drop that no longer waited a frame would still pass.
// A browser's frame is about 16 ms.
beforeEach(() => {
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => setTimeout(() => callback(performance.now()), 16))
})

const loadedNames: string[] = []
const histograms: ColumnHistogram[] = []

afterEach(async () => {
  for (const histogram of histograms.splice(0))
    histogram.destroy()
  for (const name of loadedNames.splice(0))
    await usePageEngine().drop(name)
  vi.unstubAllGlobals()
})

async function loadTable(layout?: SummaryTableLayout) {
  const engine = usePageEngine()
  const name = engine.newTableName()
  loadedNames.push(name)
  await engine.load(name, { url: `${STORAGE}${name}.csv`, format: 'csv', layout })
  return name
}

async function tableExists(table: string) {
  const result = await usePageEngine().coordinator.query(
    `SELECT count(*) AS n FROM information_schema.tables WHERE table_name = '${table}'`,
    { cache: false },
  )
  return Number(result.toArray()[0]?.n) === 1
}

async function preaggregatedTables() {
  const result = await usePageEngine().coordinator.query(
    `SELECT table_name AS name FROM information_schema.tables WHERE table_schema = 'mosaic'`,
    { cache: false },
  )
  return result.toArray().map(row => String(row.name))
}

describe('the file of a loaded CSV table', { timeout: 30_000 }, () => {
  it.each([
    ['as DuckDB detects it', undefined],
    ['as a layout says', { headerRow: 'first' } satisfies SummaryTableLayout],
  ])('is let go once its rows are in the table, read %s', async (_, layout) => {
    const name = await loadTable(layout)

    // The table holds the rows: the file's bytes, up to the ceiling's
    // worth, would stay in DuckDB's memory for as long as the table is open.
    expect(await duckdb.globFiles(`${name}.csv`)).toEqual([])
    const read = await usePageEngine().coordinator.query(`SELECT count(*) AS n FROM ${name}`, { cache: false })
    expect(Number(read.toArray()[0]?.n)).toBe(3)
  })

  it('is let go when its rows could not be read into the table', async () => {
    const engine = usePageEngine()
    const name = engine.newTableName()
    loadedNames.push(name)

    await expect(engine.load(name, { url: `${STORAGE}${name}-unreadable.csv`, format: 'csv' })).rejects.toThrow()

    // No later drop lets go of it: the engine keeps no file for a table.
    expect(await duckdb.globFiles(`${name}.csv`)).toEqual([])
  })
})

describe('the file of a loaded Parquet table', { timeout: 30_000 }, () => {
  it('is kept while the table is read in place, and let go with the table', async () => {
    const engine = usePageEngine()
    const name = engine.newTableName()
    loadedNames.push(name)
    await engine.load(name, { url: PARQUET, format: 'parquet' })
    const read = await engine.coordinator.query(`SELECT count(*) AS n FROM ${name}`, { cache: false })
    expect(Number(read.toArray()[0]?.n)).toBe(250)
    expect(await duckdb.globFiles(`${name}.parquet`)).toHaveLength(1)

    await engine.drop(name)

    expect(await duckdb.globFiles(`${name}.parquet`)).toEqual([])
  })
})

describe('dropping a loaded table', { timeout: 30_000 }, () => {
  it('answers every query sent before the drop, though Mosaic holds a query a frame to consolidate it', async () => {
    const engine = usePageEngine()
    const name = await loadTable()

    // Sent, not yet queued: Mosaic gathers queries for a frame, and queues
    // an exec, such as a drop, at once.
    const read = engine.coordinator.query(`SELECT count(*) AS n FROM ${name}`, { cache: false })
    const drop = engine.drop(name)

    expect(Number((await read).toArray()[0]?.n)).toBe(3)
    await drop
    expect(await tableExists(name)).toBe(false)
  })

  it('answers every query sent before a load under a name already loaded, which drops it first', async () => {
    const engine = usePageEngine()
    const name = await loadTable()

    // A read of the table as it was: a reload of other rows must not answer it.
    const read = engine.coordinator.query(`SELECT count(*) AS n FROM ${name}`, { cache: false })
    const reload = engine.load(name, { url: `${STORAGE}${name}-reloaded.csv`, format: 'csv' })

    expect(Number((await read).toArray()[0]?.n)).toBe(3)
    await reload
    const reread = await engine.coordinator.query(`SELECT count(*) AS n FROM ${name}`, { cache: false })
    expect(Number(reread.toArray()[0]?.n)).toBe(1)
  })

  it('drops a table Mosaic pre-aggregates over the dropped one while the drop waits', async () => {
    const engine = usePageEngine()
    const name = await loadTable()
    const selection = Selection.crossfilter()
    for (let i = 0; i < 2; i++) {
      histograms.push(connectColumnHistogram({
        coordinator: engine.coordinator,
        table: name,
        column: 'id',
        type: 'BIGINT',
        selection,
      }))
    }
    await vi.waitFor(() => expect(histograms.every(histogram => histogram.ready.value)).toBe(true))
    expect(await preaggregatedTables()).toEqual([])

    const drop = engine.drop(name)
    // A task later the drop waits for the queries sent before it, a frame at
    // least. Activating one histogram then pre-aggregates the other's counts
    // over the table.
    await new Promise(resolve => setTimeout(resolve))
    histograms[0]!.activate()
    await drop
    loadedNames.splice(loadedNames.indexOf(name), 1)

    // Its creation was queued before the drop, so it has run by now.
    expect(await preaggregatedTables()).toEqual([])
  })
})
