/**
 * What the Start form's graph marks (#91).
 *
 * Q10: only what would refuse the submission is marked, and nothing else.
 * Each case below is one way to be refused paired with its harmless twin,
 * because the twin is the decorative warning a reader would learn to ignore.
 */

import type { StartMarksGate } from '../../app/utils/startMarks'
import { describe, expect, it } from 'vitest'
import { startMarks } from '../../app/utils/startMarks'

function gate(over: Partial<StartMarksGate> = {}): StartMarksGate {
  return {
    blockingTools: [],
    unavailableByStep: {},
    unconnectedInputsByStep: {},
    galaxyRelease: '26.1',
    inputs: [],
    chosenInputs: {},
    ...over,
  }
}

const notInstalled = { toolId: 'cat1', toolVersion: '1.0.0', reason: 'not_installed' } as const
const unreachable = { toolId: 'sort1', toolVersion: '2.0.0', reason: 'unreachable' } as const

describe('startMarks', () => {
  it('marks a step whose pinned tool Galaxy does not hold, and not one it merely could not reach', () => {
    const marks = startMarks(gate({
      blockingTools: [notInstalled],
      unavailableByStep: { 1: notInstalled, 2: unreachable },
    }))

    expect(marks['1']?.state).toBe('cannotRun')
    expect(marks['2']).toBeUndefined()
  })

  describe('a dataset parameter nothing feeds', () => {
    const required = [{ name: 'input1', label: 'Reads', optional: false }]
    const optional = [{ name: 'input2', label: 'Index', optional: true }]

    it('marks a required one on a release that refuses it (24.2 and later)', () => {
      const marks = startMarks(gate({ galaxyRelease: '24.2', unconnectedInputsByStep: { 3: required } }))

      expect(marks['3']?.state).toBe('cannotRun')
    })

    it('leaves a required one unmarked on a release that runs without it, and on one not known yet', () => {
      expect(startMarks(gate({ galaxyRelease: '24.1', unconnectedInputsByStep: { 3: required } }))['3']).toBeUndefined()
      expect(startMarks(gate({ galaxyRelease: undefined, unconnectedInputsByStep: { 3: required } }))['3']).toBeUndefined()
    })

    it('leaves an optional one unmarked on every release', () => {
      expect(startMarks(gate({ galaxyRelease: '26.1', unconnectedInputsByStep: { 3: optional } }))['3']).toBeUndefined()
    })
  })

  describe('an input step of the workflow', () => {
    it('is marked until a dataset is chosen for it, and unmarked once one is', () => {
      const inputs = ['0', '1']

      const before = startMarks(gate({ inputs, chosenInputs: {} }))
      const after = startMarks(gate({ inputs, chosenInputs: { 0: { id: 7 } } }))

      expect(before['0']?.state).toBe('cannotRun')
      expect(before['1']?.state).toBe('cannotRun')
      expect(after['0']).toBeUndefined()
      expect(after['1']?.state).toBe('cannotRun')
    })

    // `USelectMenu` writes `undefined` back when a choice is cleared, so the
    // key outlives the dataset.
    it('is marked again once its choice is cleared', () => {
      expect(startMarks(gate({ inputs: ['0'], chosenInputs: { 0: undefined } }))['0']?.state).toBe('cannotRun')
    })
  })

  it('marks nothing when nothing would refuse the submission', () => {
    expect(startMarks(gate({
      unavailableByStep: { 2: unreachable },
      inputs: ['0'],
      chosenInputs: { 0: { id: 7 } },
    }))).toEqual({})
  })
})
