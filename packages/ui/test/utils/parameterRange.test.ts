import { describe, expect, it } from 'vitest'
import { describeOutOfRange } from '../../app/utils/parameterRange'

describe('describeOutOfRange', () => {
  it('names both bounds when the tool declares both', () => {
    expect(describeOutOfRange(-1, 2, 20000)).toBe('Must be between 2 and 20000')
    expect(describeOutOfRange(20001, 2, 20000)).toBe('Must be between 2 and 20000')
  })

  it('names only the bound the tool declares', () => {
    expect(describeOutOfRange(-1, 0, null)).toBe('Must be at least 0')
    expect(describeOutOfRange(11, undefined, 10)).toBe('Must be at most 10')
  })

  it('says nothing for a value in range, on a bound, or with no bounds', () => {
    expect(describeOutOfRange(5, 2, 20000)).toBeUndefined()
    expect(describeOutOfRange(2, 2, 20000)).toBeUndefined()
    expect(describeOutOfRange(20000, 2, 20000)).toBeUndefined()
    expect(describeOutOfRange(-1, null, null)).toBeUndefined()
  })

  it('says nothing for an empty box', () => {
    expect(describeOutOfRange(null, 2, 20000)).toBeUndefined()
    expect(describeOutOfRange(Number.NaN, 2, 20000)).toBeUndefined()
  })
})
