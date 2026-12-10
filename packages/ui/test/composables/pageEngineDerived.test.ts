import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { usePageEngine } from '../../app/composables/usePageEngine'
import { createNodeDuckDB } from '../nodeDuckDB'

/**
 * Tables derived from a loaded table (`PageEngine.derive`), and the drop of
 * one of them before the table itself (`PageEngine.dropDerived`), over a real
 * DuckDB.
 */

const STORAGE = 'http://storage.test/object/'

const realFetch = globalThis.fetch
vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
  if (!url.startsWith(STORAGE))
    return realFetch(input, init)
  return new Response('id,name\n1,Thoeris\n2,Gabija\n3,Zorya\n')
})

beforeAll(async () => {
  usePageEngine({ duckdb: await createNodeDuckDB({}) })
}, 30_000)

// happy-dom's frame is one immediate tick, shorter than DuckDB takes to
// answer a query, so a drop that no longer waited a frame would still pass.
// A browser's frame is about 16 ms.
beforeEach(() => {
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => setTimeout(() => callback(performance.now()), 16))
})

const loadedNames: string[] = []

afterEach(async () => {
  for (const name of loadedNames.splice(0))
    await usePageEngine().drop(name)
  vi.unstubAllGlobals()
})

async function loadTable() {
  const engine = usePageEngine()
  const name = engine.newTableName()
  loadedNames.push(name)
  await engine.load(name, { url: `${STORAGE}${name}.csv`, format: 'csv' })
  return name
}

async function tableExists(table: string) {
  const result = await usePageEngine().coordinator.query(
    `SELECT count(*) AS n FROM information_schema.tables WHERE table_name = '${table}'`,
    { cache: false },
  )
  return Number(result.toArray()[0]?.n) === 1
}

describe('dropping a derived table', { timeout: 30_000 }, () => {
  it('drops it and leaves the table\'s other derived tables', async () => {
    const engine = usePageEngine()
    const name = await loadTable()
    const kept = await engine.derive(name, `SELECT id FROM ${name} WHERE id < 3`)
    const dropped = await engine.derive(name, `SELECT id FROM ${name} WHERE id = 3`)

    await engine.dropDerived(name, dropped)

    expect(await tableExists(dropped)).toBe(false)
    expect(await tableExists(kept)).toBe(true)
  })

  it('answers every query sent before the drop, though Mosaic holds a query a frame to consolidate it', async () => {
    const engine = usePageEngine()
    const name = await loadTable()
    const derived = await engine.derive(name, `SELECT id FROM ${name} WHERE id < 3`)

    // Sent, not yet queued: Mosaic gathers queries for a frame, and queues
    // an exec, such as a drop, at once.
    const read = engine.coordinator.query(`SELECT count(*) AS n FROM ${derived}`, { cache: false })
    const drop = engine.dropDerived(name, derived)

    expect(Number((await read).toArray()[0]?.n)).toBe(2)
    await drop
    expect(await tableExists(derived)).toBe(false)
  })

  it('does nothing for a table that is not one of the loaded table\'s', async () => {
    const engine = usePageEngine()
    const name = await loadTable()
    const other = await loadTable()
    const derived = await engine.derive(other, `SELECT id FROM ${other}`)

    await engine.dropDerived(name, derived)
    await engine.dropDerived(name, 'derived_table_999999')

    expect(await tableExists(derived)).toBe(true)
  })
})
