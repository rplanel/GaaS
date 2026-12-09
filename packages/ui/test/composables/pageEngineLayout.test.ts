import type { SummaryTableLayout } from '../../app/types/summaryTable'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { usePageEngine } from '../../app/composables/usePageEngine'
import { createNodeDuckDB } from '../nodeDuckDB'

/**
 * A CSV or TSV file loaded by the page engine as its layout says, when the
 * layout's titles or types do not fit the file (#295): Galaxy's metadata
 * can be wrong, and the file is what the table shows.
 */

const STORAGE = 'http://storage.test/object/'

/** The files Storage serves, by name. */
const files = new Map<string, string>()

const realFetch = globalThis.fetch
vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
  if (!url.startsWith(STORAGE))
    return realFetch(input, init)
  const text = files.get(url.slice(STORAGE.length))
  return text === undefined ? new Response(null, { status: 404 }) : new Response(text)
})

beforeAll(async () => {
  usePageEngine({ duckdb: await createNodeDuckDB({}) })
}, 30_000)

const loadedNames: string[] = []

afterEach(async () => {
  files.clear()
  for (const name of loadedNames.splice(0))
    await usePageEngine().drop(name)
})

/** Load `text` as a TSV file laid out as `layout`, and answer what `load` answered. */
async function loadTsv(text: string, layout: SummaryTableLayout) {
  const engine = usePageEngine()
  const name = engine.newTableName()
  loadedNames.push(name)
  files.set(`${name}.tsv`, text)
  const loaded = await engine.load(name, { url: `${STORAGE}${name}.tsv`, format: 'tsv', layout })
  return { name, loaded }
}

/** The file's own columns of table `name`, with their DuckDB types. */
async function columnsOf(name: string) {
  const described = await usePageEngine().coordinator.query(`DESCRIBE ${name}`, { cache: false })
  return (described.toArray() as { column_name: string, column_type: string }[])
    .filter(column => !column.column_name.startsWith('__gaas_'))
    .map(column => [column.column_name, column.column_type])
}

describe('a layout whose types do not fit the file', { timeout: 30_000 }, () => {
  it('types each column from its cells, and reports the mismatch', async () => {
    const { name, loaded } = await loadTsv('a\t1\t2.5\nb\t2\t3\n', { types: ['text'] })

    expect(await columnsOf(name)).toEqual([['c1', 'VARCHAR'], ['c2', 'BIGINT'], ['c3', 'DOUBLE']])
    expect(loaded.mismatches).toEqual([{ field: 'types', given: 1, read: 3 }])
  })

  it('types them from their cells too when it gives more types than the file has columns', async () => {
    const { name, loaded } = await loadTsv('a\t1\nb\t2\n', { types: ['text', 'text', 'integer'] })

    expect(await columnsOf(name)).toEqual([['c1', 'VARCHAR'], ['c2', 'BIGINT']])
    expect(loaded.mismatches).toEqual([{ field: 'types', given: 3, read: 2 }])
  })

  it('leaves empty cells out of a column\'s type, and makes a column of words and numbers text', async () => {
    const { name } = await loadTsv('1\t\t7\tx\n\t\t2\t3\n 4\t \tnone\t5\n \t\t\t6\n', { types: ['text'] })

    // Blank and missing cells say nothing about the type; one word among
    // numbers makes the column text, as does having nothing but blanks.
    expect(await columnsOf(name)).toEqual([['c1', 'BIGINT'], ['c2', 'VARCHAR'], ['c3', 'VARCHAR'], ['c4', 'VARCHAR']])
  })

  // As Python's `float()` reads them, which Galaxy's own guess uses: numbers,
  // and none of them whole, as `1e20` is past the whole numbers DuckDB holds.
  it('reads infinities, NaN and numbers past the whole range as decimal numbers', async () => {
    const { name } = await loadTsv('a\t1\nb\tinf\nc\t-inf\nd\tnan\ne\t1e20\n', { types: ['text'] })

    expect(await columnsOf(name)).toEqual([['c1', 'VARCHAR'], ['c2', 'DOUBLE']])
  })

  it('keeps a header row\'s columns as text in a file with no row', async () => {
    const { name, loaded } = await loadTsv('gene\tcount\n', { headerRow: 'first', titles: ['gene', 'count', 'score'], types: ['integer'] })

    expect(await columnsOf(name)).toEqual([['gene', 'VARCHAR'], ['count', 'VARCHAR']])
    expect(loaded.mismatches).toEqual([{ field: 'titles', given: 3, read: 2 }, { field: 'types', given: 1, read: 2 }])
  })
})

describe('a layout whose titles do not fit the file', { timeout: 30_000 }, () => {
  it('titles the columns from the header row, and reports the mismatch', async () => {
    const { name, loaded } = await loadTsv('gene\tcount\nA\t3\n', { headerRow: 'first', titles: ['# tool 2.0'], types: ['text', 'integer'] })

    expect(await columnsOf(name)).toEqual([['gene', 'VARCHAR'], ['count', 'BIGINT']])
    expect(loaded.mismatches).toEqual([{ field: 'titles', given: 1, read: 2 }])
  })

  it('titles the columns c1, c2, … with no header row', async () => {
    const { name, loaded } = await loadTsv('A\t3\n', { titles: ['gene', 'count', 'score'] })

    expect(await columnsOf(name)).toEqual([['c1', 'VARCHAR'], ['c2', 'VARCHAR']])
    expect(loaded.mismatches).toEqual([{ field: 'titles', given: 3, read: 2 }])
  })
})

describe('a layout that fits the file', { timeout: 30_000 }, () => {
  it('keeps its titles and types, even where the cells would read otherwise', async () => {
    const { name, loaded } = await loadTsv('7\t3\n8\t4\n', { titles: ['id', 'count'], types: ['text', 'integer'] })

    expect(await columnsOf(name)).toEqual([['id', 'VARCHAR'], ['count', 'BIGINT']])
    expect(loaded.mismatches).toEqual([])
  })

  it('reports nothing when it gives no titles and no types', async () => {
    const { name, loaded } = await loadTsv('7\t3\n', {})

    expect(await columnsOf(name)).toEqual([['c1', 'VARCHAR'], ['c2', 'VARCHAR']])
    expect(loaded.mismatches).toEqual([])
  })

  it('reports nothing for a file with no row, which says nothing of its columns', async () => {
    const { name, loaded } = await loadTsv('# nothing found\n', { titles: ['gene', 'count'], types: ['text', 'integer'] })

    expect(await columnsOf(name)).toEqual([['gene', 'VARCHAR'], ['count', 'BIGINT']])
    expect(loaded.mismatches).toEqual([])
  })
})
