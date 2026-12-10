import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { usePageEngine } from '../../app/composables/usePageEngine'
import { createNodeDuckDB } from '../nodeDuckDB'

/**
 * The drop of a loaded table (`PageEngine.drop`), over a real DuckDB.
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

const loadedNames: string[] = []

afterEach(async () => {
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

async function tableExists(table: string) {
  const result = await usePageEngine().coordinator.query(
    `SELECT count(*) AS n FROM information_schema.tables WHERE table_name = '${table}'`,
    { cache: false },
  )
  return Number(result.toArray()[0]?.n) === 1
}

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
})
