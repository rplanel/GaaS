import type { SummaryTableColumnType } from '../../app/types/summaryTable'
import { describe, expect, it } from 'vitest'
import { rowsOf } from '../../app/composables/summaryTable/fileRows'

/**
 * The header row of a file whose layout asks to detect one (#355): Galaxy
 * types a `tabular` dataset's columns from the lines after the first and
 * records no column names, so text in the first line's number columns is
 * the only trace of a header row.
 */

const TYPES: SummaryTableColumnType[] = ['text', 'integer', 'decimal']

/** The header row and the rows of `text`, a tab-split file whose columns are typed `types`. */
function read(text: string, types: SummaryTableColumnType[] | undefined = TYPES) {
  const { header, bytes } = rowsOf(new TextEncoder().encode(text), { headerRow: 'detect', types }, '\t')
  return { header, rows: new TextDecoder().decode(bytes).split('\n').filter(Boolean) }
}

describe('a header row detected from the column types', () => {
  it('takes a first line of text in every number column for the header row', () => {
    expect(read('system\tgenes\tscore\nGabija\t2\t0.911\nZorya\t4\tNA\n')).toEqual({
      header: ['system', 'genes', 'score'],
      rows: ['Gabija\t2\t0.911', 'Zorya\t4\tNA'],
    })
  })

  // Galaxy types such a header row as data (!343 R2), so this is the
  // loader's rule for types a results view gives, not a Galaxy dataset's.
  it('finds it past the comments before it', () => {
    expect(read('# a note\n\nsystem\tgenes\tscore\nGabija\t2\t0.911\n')).toEqual({
      header: ['system', 'genes', 'score'],
      rows: ['Gabija\t2\t0.911'],
    })
  })

  // Galaxy types a header row alone as text (!343 R3), so this too is the
  // loader's rule for types a results view gives.
  it('takes a first line alone for the header row of a file with no row', () => {
    expect(read('system\tgenes\tscore\n')).toEqual({ header: ['system', 'genes', 'score'], rows: [] })
  })

  // Each of these reads as a number to Galaxy (Python's `int` and `float`,
  // and `na`), or is empty, which a column title is not.
  it.each(['2', '-2', '+2', '2.', '.5', '2e-92', '6.1E+3', '1e5', '1E5', 'inf', '-Infinity', 'NaN', 'NA', 'na', ''])(
    'keeps a first line with %j in one number column as a row',
    (cell) => {
      const first = `system\t${cell}\tscore`
      expect(read(`${first}\nGabija\t2\t0.911\n`)).toEqual({ header: undefined, rows: [first, 'Gabija\t2\t0.911'] })
    },
  )

  // Neither Python's `int` nor its `float` takes these as Galaxy calls them.
  it.each(['0x1F', '1_000', '1,5', 'n/a', '-', '2 genes'])('takes %j in a number column for a title', (cell) => {
    expect(read(`system\t${cell}\tscore\nGabija\t2\t0.911\n`).header).toEqual(['system', cell, 'score'])
  })

  it('keeps the first line of a file of text columns alone as a row', () => {
    expect(read('system\ttype\nGabija\tGabija\n', ['text', 'text'])).toEqual({
      header: undefined,
      rows: ['system\ttype', 'Gabija\tGabija'],
    })
  })

  it('keeps the first line as a row with no types', () => {
    expect(read('system\tgenes\nGabija\t2\n', undefined).header).toBeUndefined()
  })

  // Types that are not one per column are wrong about the file (#295): they
  // cannot say its first line is a header row.
  it('keeps the first line as a row when the types are not one per column of the file', () => {
    expect(read('system\tgenes\nGabija\t2\n')).toEqual({ header: undefined, rows: ['system\tgenes', 'Gabija\t2'] })
    expect(read('system\tgenes\tscore\tnote\nGabija\t2\t0.911\tfull\n')).toEqual({
      header: undefined,
      rows: ['system\tgenes\tscore\tnote', 'Gabija\t2\t0.911\tfull'],
    })
  })

  it('keeps a first line too short to reach a number column as a row', () => {
    expect(read('system\tgenes\nGabija\t2\t0.911\n').header).toBeUndefined()
  })

  it('counts a header row wider than every row among the file\'s columns', () => {
    expect(read('system\tgenes\tscore\nGabija\t2\n').header).toEqual(['system', 'genes', 'score'])
  })

  it('leaves a # header line to title the columns of rows that read as their types', () => {
    const { header, headerComment, bytes } = rowsOf(new TextEncoder().encode('#system\tgenes\tscore\nGabija\t2\t0.911\n'), { headerRow: 'detect', types: TYPES }, '\t')
    expect(header).toBeUndefined()
    expect(headerComment).toEqual(['system', 'genes', 'score'])
    expect(new TextDecoder().decode(bytes)).toBe('Gabija\t2\t0.911\n')
  })
})
