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
async function loadTsv(text: string, layout: SummaryTableLayout, numbers?: string[]) {
  const engine = usePageEngine()
  const name = engine.newTableName()
  loadedNames.push(name)
  files.set(`${name}.tsv`, text)
  const loaded = await engine.load(name, { url: `${STORAGE}${name}.tsv`, format: 'tsv', layout, numbers })
  return { name, loaded }
}

/** The values of `column` of table `name`, in file order, as DuckDB writes them. */
async function valuesOf(name: string, column: string) {
  const answer = await usePageEngine().coordinator.query(`SELECT "${column}"::VARCHAR AS v FROM ${name} ORDER BY "__gaas_row_${name}"`, { cache: false })
  return (answer.toArray() as { v: string | null }[]).map(row => row.v)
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
  // and the infinities and NaN no whole ones.
  it('reads infinities and NaN among whole numbers as decimal numbers', async () => {
    const { name } = await loadTsv('a\t1\nb\tinf\nc\t-inf\nd\tnan\ne\t1e20\n', { types: ['text'] })

    expect(await columnsOf(name)).toEqual([['c1', 'VARCHAR'], ['c2', 'DOUBLE']])
  })

  // DuckDB reads `1e20` as a whole number, as it reads `1e3` as 1000.
  it('reads numbers past 2¹²⁷ as decimal numbers, and 1e20 as a whole one', async () => {
    const { name } = await loadTsv('1e20\t1e20\n7\t1e40\n', { types: ['text'] })

    expect(await columnsOf(name)).toEqual([['c1', 'HUGEINT'], ['c2', 'DOUBLE']])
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

/**
 * A column of whole numbers is stored as `BIGINT`, as `HUGEINT` when one of
 * its values does not fit `BIGINT`, and as `DOUBLE` when one does not fit
 * `HUGEINT`, so no value that is a number reads as empty (#317). It becomes
 * one by a layout's `integer` type, by the types its cells read as (#295),
 * or by `EngineSource.numbers`.
 */
describe('a column of whole numbers past 2⁶³', { timeout: 30_000 }, () => {
  /** Unsigned 64-bit hashes, half of which are past 2⁶³ (#317). */
  const HASHES = ['18446744073709551615', '9223372036854775808', '9007199254740993', '12']
  /** 2¹²⁸, past `HUGEINT`, and −(2⁶³ + 1). */
  const PAST_HUGEINT = ['340282366920938463463374607431768211456', '-9223372036854775809', '12']
  const tsv = (values: string[]) => `hash\n${values.join('\n')}\n`

  /** Each way a column becomes whole numbers, loading `values` under the header `hash`. */
  const paths = [
    ['a layout types it integer', (values: string[]) => loadTsv(tsv(values), { headerRow: 'first', types: ['integer'] })],
    ['its cells read as whole numbers (#295)', (values: string[]) => loadTsv(tsv(values), { headerRow: 'first', types: ['text', 'text'] })],
    ['it is text made numbers', (values: string[]) => loadTsv(tsv(values), { headerRow: 'first', types: ['text'] }, ['hash'])],
  ] as const

  it.each(paths)('is stored as HUGEINT and read exactly when %s', async (_, load) => {
    const { name } = await load(HASHES)

    expect(await columnsOf(name)).toEqual([['hash', 'HUGEINT']])
    expect(await valuesOf(name, 'hash')).toEqual(HASHES)
  })

  it.each(paths)('is stored as DOUBLE, with no value empty, past HUGEINT when %s', async (_, load) => {
    const { name } = await load(PAST_HUGEINT)

    expect(await columnsOf(name)).toEqual([['hash', 'DOUBLE']])
    expect(await valuesOf(name, 'hash')).toEqual(['3.402823669209385e+38', '-9.223372036854776e+18', '12.0'])
  })

  /**
   * Below −2⁶³ only (!314 R2), the second one a whole number DuckDB's cast of
   * a HUGEINT to a DOUBLE rounds to another DOUBLE than its digits read as
   * (!314 R1).
   */
  const BELOW_BIGINT = ['-9223372036854775809', '-9223372036854778880', '12']

  it.each(paths)('is stored as HUGEINT and read exactly below −2⁶³ when %s', async (_, load) => {
    const { name } = await load(BELOW_BIGINT)

    expect(await columnsOf(name)).toEqual([['hash', 'HUGEINT']])
    expect(await valuesOf(name, 'hash')).toEqual(BELOW_BIGINT)
  })

  /** Past 2⁶⁴, rounded apart by DuckDB's HUGEINT-to-DOUBLE cast too (!314 R1). */
  const PAST_UINT64 = ['27670116110564333567', '12']

  it.each(paths)('is stored as HUGEINT and read exactly past 2⁶⁴ when %s', async (_, load) => {
    const { name } = await load(PAST_UINT64)

    expect(await columnsOf(name)).toEqual([['hash', 'HUGEINT']])
    expect(await valuesOf(name, 'hash')).toEqual(PAST_UINT64)
  })

  /** BIGINT's bounds, a value past 2⁵³, and one DuckDB's HUGEINT-to-DOUBLE cast rounds apart (!314 R1). */
  const IN_BIGINT = ['9223372036854775807', '-9223372036854775808', '9007199254740993', '-4611686018427389440']

  it.each(paths)('stays BIGINT when every value fits it and %s', async (_, load) => {
    const { name } = await load(IN_BIGINT)

    expect(await columnsOf(name)).toEqual([['hash', 'BIGINT']])
    expect(await valuesOf(name, 'hash')).toEqual(IN_BIGINT)
  })

  it('widens a later column a layout types integer, beside a narrower one (!314 R3)', async () => {
    const { name } = await loadTsv('a\tb\tc\n1\tx\t18446744073709551615\n', { headerRow: 'first', types: ['integer', 'text', 'integer'] })

    expect(await columnsOf(name)).toEqual([['a', 'BIGINT'], ['b', 'VARCHAR'], ['c', 'HUGEINT']])
    expect(await valuesOf(name, 'c')).toEqual(['18446744073709551615'])
  })

  // `0x8000000000000000` reads as a HUGEINT, but as no DOUBLE, so as no
  // number: it reads as empty, and widens nothing (!314 R5).
  it('widens nothing for a hex value past 2⁶³ in text made numbers', async () => {
    const { name } = await loadTsv(tsv(['0x8000000000000000', '7']), { headerRow: 'first', types: ['text'] }, ['hash'])

    expect(await columnsOf(name)).toEqual([['hash', 'BIGINT']])
    expect(await valuesOf(name, 'hash')).toEqual([null, '7'])
  })

  // What is no whole number in a column a layout types integer reads as it
  // did: a word, an infinity and NaN as empty, which widens nothing; `3.5`
  // rounded, as DuckDB casts it.
  it('reads words, infinities and NaN in a column a layout types integer as empty, and widens nothing for them', async () => {
    const { name } = await loadTsv(tsv(['none', 'inf', 'nan', '3.5', '7']), { headerRow: 'first', types: ['integer'] })

    expect(await columnsOf(name)).toEqual([['hash', 'BIGINT']])
    expect(await valuesOf(name, 'hash')).toEqual([null, null, null, '4', '7'])
  })

  // Stored as DOUBLE, a cell reads as it does in a BIGINT column: `3.5`
  // rounded, `0x10` as 16 (!314 R4), an infinity as empty.
  it('reads cells as in a BIGINT column in a column a layout types integer, stored as DOUBLE past HUGEINT', async () => {
    const { name } = await loadTsv(tsv(['340282366920938463463374607431768211456', 'inf', '3.5', '0x10', '7']), { headerRow: 'first', types: ['integer'] })

    expect(await columnsOf(name)).toEqual([['hash', 'DOUBLE']])
    expect(await valuesOf(name, 'hash')).toEqual(['3.402823669209385e+38', null, '4.0', '16.0', '7.0'])
  })

  it('keeps a column a layout types integer BIGINT in a file with no row', async () => {
    const { name } = await loadTsv('# nothing found\n', { titles: ['hash'], types: ['integer'] })

    expect(await columnsOf(name)).toEqual([['hash', 'BIGINT']])
  })
})
