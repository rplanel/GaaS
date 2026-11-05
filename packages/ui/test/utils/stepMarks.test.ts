/**
 * What each step of a running invocation is drawn as (#90).
 *
 * Pure, and tested without a canvas, because what has to be right here is a
 * claim about a function: that a step which ran nothing is never confused
 * with one that ran something and was skipped, that a step which *cannot*
 * run anything is never drawn as waiting, and that a mapped step's badge
 * accounts for every one of its jobs rather than for the last row to arrive.
 *
 * The job rows are this application's own, as `analysisByIdWithDetailsQuery`
 * serves them — `step_id` is the step's `order_index`, the same key the
 * canvas gives its nodes.
 */

import type { JobState } from 'blendtype'
import type { MarkableJob } from '../../app/utils/stepMarks'
import { describe, expect, it } from 'vitest'
import { aStep } from '../../../nuxt-galaxy/test/describedSteps'
import { stepMarks, stepMarkSummary, unplacedJobs } from '../../app/utils/stepMarks'

/** One recorded job row, reduced to the two fields a mark is derived from. */
function aJob(stepId: number, state: JobState): MarkableJob {
  return { step_id: stepId, state }
}

/** A tool step at 0 and whatever else the case needs. */
function steps(...over: { id: number, type?: 'tool' | 'data_input' | 'parameter_input' | 'data_collection_input' | 'subworkflow' | 'pause' }[]) {
  const described: Record<string, ReturnType<typeof aStep>> = {}
  for (const { id, type } of over) {
    described[String(id)] = aStep(id, type === undefined ? {} : { type })
  }
  return described
}

describe('stepMarks', () => {
  it('marks every step of the revision, so the canvas never has to guess', () => {
    const marks = stepMarks(
      steps({ id: 0, type: 'data_input' }, { id: 1 }, { id: 2 }),
      [aJob(1, 'ok')],
    )

    expect(Object.keys(marks)).toEqual(['0', '1', '2'])
  })

  describe('a step that runs no job of its own', () => {
    // The whole of AC6. An input is *provided*, not pending: derived from job
    // rows alone it would read "not started" for the entire invocation,
    // because Galaxy never runs a job for one. A subworkflow step reaches
    // the same place by a different route: it runs a whole workflow rather
    // than a tool, and the rows #119 records under its index are the jobs of
    // the steps inside it, not its own. Whether it should stay unmarked now
    // that those rows exist is #124's question, and the glossary's to
    // answer; until it does, this is what `CONTEXT.md` says. A review point
    // (#118) reaches it the first way again: it is a step of the workflow,
    // not a job, and it runs none — what it waits for is a person, which no
    // job row says anything about.
    it.each([
      ['data_input'],
      ['parameter_input'],
      ['data_collection_input'],
      ['subworkflow'],
      ['pause'],
    ] as const)('is unmarked rather than Not started: %s', (type) => {
      const marks = stepMarks(steps({ id: 0, type }), [])

      expect(marks['0']?.state).toBe('unmarked')
      expect(marks['0']?.isRunning).toBe(false)
      expect(marks['0']?.total).toBe(0)
    })

    it('stays unmarked even if a job row somehow names it', () => {
      const marks = stepMarks(steps({ id: 0, type: 'subworkflow' }), [aJob(0, 'running')])

      expect(marks['0']?.state).toBe('unmarked')
      expect(marks['0']?.isRunning).toBe(false)
    })
  })

  describe('a step that could run a job', () => {
    it('is Not started while it has none recorded', () => {
      const marks = stepMarks(steps({ id: 0 }), [])

      expect(marks['0']?.state).toBe('notStarted')
      expect(marks['0']?.total).toBe(0)
    })

    it('is Not started, not Skipped, when nothing ran — these are different things', () => {
      const marks = stepMarks(steps({ id: 0 }, { id: 1 }), [aJob(1, 'skipped')])

      // AC4: a conditional Galaxy declined to run writes a real job row in
      // state `skipped` (`tools/actions/__init__.py:755`); a step whose turn
      // has not come writes nothing at all.
      expect(marks['0']?.state).toBe('notStarted')
      expect(marks['1']?.state).toBe('skipped')
    })

    it('is drawn as paused when Galaxy paused its job', () => {
      // AC5. Galaxy pauses a job whose input dataset is paused or errored
      // (`jobs/handler.py:594`), which is the only paused a published
      // workflow can reach — the `pause` step type cannot be published at
      // all (#118).
      const marks = stepMarks(steps({ id: 0 }), [aJob(0, 'paused')])

      expect(marks['0']?.state).toBe('paused')
      expect(marks['0']?.isRunning).toBe(false)
    })

    it.each([
      ['new', 'queued'],
      ['waiting', 'queued'],
      ['queued', 'queued'],
      ['resubmitted', 'queued'],
      ['upload', 'queued'],
      ['running', 'running'],
      ['paused', 'paused'],
      ['skipped', 'skipped'],
      ['ok', 'succeeded'],
      ['error', 'failed'],
      ['failed', 'failed'],
      ['stop', 'failed'],
      ['stopped', 'failed'],
      ['deleted', 'cancelled'],
      ['deleting', 'cancelled'],
    ] as const)('reads a lone %s job as the step state %s', (state, stepState) => {
      expect(stepMarks(steps({ id: 0 }), [aJob(0, state)])['0']?.state).toBe(stepState)
    })

    it('animates the edges leaving it only while it is running', () => {
      // AC2 reads `isRunning` and nothing else, so a queued step must not
      // answer to it: an animated edge out of a step that has not started is
      // the graph saying something is flowing when nothing is.
      const marks = stepMarks(steps({ id: 0 }, { id: 1 }, { id: 2 }), [
        aJob(0, 'running'),
        aJob(1, 'queued'),
        aJob(2, 'ok'),
      ])

      expect(marks['0']?.isRunning).toBe(true)
      expect(marks['1']?.isRunning).toBe(false)
      expect(marks['2']?.isRunning).toBe(false)
    })
  })

  describe('a mapped step', () => {
    /** One step, thirty elements: twelve finished, three running, fifteen queued. */
    const mapped = [
      ...Array.from({ length: 12 }, () => aJob(0, 'ok')),
      ...Array.from({ length: 3 }, () => aJob(0, 'running')),
      ...Array.from({ length: 15 }, () => aJob(0, 'queued')),
    ]

    it('counts every one of its jobs', () => {
      // AC3, and the reason #84 had to land first: before it, a step that
      // mapped over thirty inputs recorded nothing at all.
      const mark = stepMarks(steps({ id: 0 }), mapped)['0']

      expect(mark?.total).toBe(30)
      expect(mark?.counts).toEqual([
        { state: 'succeeded', count: 12 },
        { state: 'running', count: 3 },
        { state: 'queued', count: 15 },
      ])
    })

    it('takes the most telling of its states as the one it is drawn in', () => {
      const stateOf = (jobs: MarkableJob[]) => stepMarks(steps({ id: 0 }), jobs)['0']?.state

      expect(stateOf(mapped)).toBe('running')
      expect(stateOf([aJob(0, 'ok'), aJob(0, 'error')])).toBe('failed')
      expect(stateOf([aJob(0, 'running'), aJob(0, 'error')])).toBe('failed')
      expect(stateOf([aJob(0, 'ok'), aJob(0, 'paused')])).toBe('paused')
      expect(stateOf([aJob(0, 'ok'), aJob(0, 'skipped')])).toBe('skipped')
      expect(stateOf([aJob(0, 'ok'), aJob(0, 'ok')])).toBe('succeeded')
      // Two of Galaxy's job states, one step state: a step with an errored
      // job and a stopped one has two failures, not one of each.
      expect(stepMarks(steps({ id: 0 }), [aJob(0, 'error'), aJob(0, 'stopped')])['0']?.counts)
        .toEqual([{ state: 'failed', count: 2 }])
    })
  })

  it('ignores a job row naming a step this revision does not declare', () => {
    // Reachable when the revision being described is not the one that ran —
    // an analysis started before #48 recorded none, and the workflow row's
    // pinned revision stands in. Dropping the row is right; throwing on it
    // would cost the reader the whole canvas.
    const marks = stepMarks(steps({ id: 0 }), [aJob(0, 'ok'), aJob(99, 'error')])

    expect(Object.keys(marks)).toEqual(['0'])
    expect(marks['0']?.state).toBe('succeeded')
  })

  it('reads an absent job list as no jobs at all', () => {
    // `AnalysisHistoryPanel` hands `undefined` while the analysis is still
    // being fetched, and an empty canvas is not the moment to throw.
    const marks = stepMarks(steps({ id: 0 }), undefined)

    expect(marks['0']?.state).toBe('notStarted')
  })
})

describe('unplacedJobs', () => {
  it('reports the rows naming a step the described revision does not declare, by row count and step id', () => {
    // `stepMarks` drops these rows on purpose (#120): losing the whole canvas
    // over one unplaceable row would cost a reader far more. What must not
    // happen is the drop going unmentioned, because a non-zero count is the
    // evidence that the revision shown is not the one that ran — which is
    // exactly when the rows that *are* placed mark the wrong steps.
    const unplaced = unplacedJobs(steps({ id: 0 }, { id: 1 }), [
      aJob(0, 'ok'),
      aJob(7, 'ok'),
      aJob(9, 'error'),
      aJob(7, 'running'),
    ])

    expect(unplaced?.count).toBe(3)
    expect(unplaced?.stepIds).toEqual(['7', '9'])
  })

  // An input step never legitimately gets a job row — Galaxy runs no job for
  // one — so a row at its index is the same evidence of a revision
  // disagreement as a row naming no step at all: the revision that ran had a
  // tool there. `stepMarks` hands an input step no mark whatever its rows
  // say, so counting it as placed would drop the row in silence, which is
  // the whole of #120 again by another door.
  it.each([
    ['data_input'],
    ['data_collection_input'],
    ['parameter_input'],
    // A review point runs no job either, so a row at its index is the same
    // evidence of drift as one at an input step's (R1 on !234): what it waits
    // on is a person, which no job row records anything about.
    ['pause'],
  ] as const)('reports a row naming a %s step, which cannot have run it', (type) => {
    const unplaced = unplacedJobs(steps({ id: 1, type }, { id: 2 }), [aJob(1, 'ok'), aJob(2, 'ok')])

    expect(unplaced).toEqual({ count: 1, stepIds: ['1'] })
  })

  it('reports both kinds together, in one list of step ids', () => {
    const unplaced = unplacedJobs(steps({ id: 1, type: 'data_input' }, { id: 2 }), [
      aJob(7, 'ok'),
      aJob(1, 'ok'),
      aJob(2, 'ok'),
    ])

    expect(unplaced).toEqual({ count: 2, stepIds: ['1', '7'] })
  })

  it('places a subworkflow step\'s rows, which are the jobs of the steps inside it', () => {
    // #119 records a subworkflow's nested jobs against the subworkflow step's
    // own index, at whatever depth they ran: rows there are legitimate, and
    // calling them unplaced would blame the revision for the jobs it ran.
    const unplaced = unplacedJobs(steps({ id: 0 }, { id: 1, type: 'subworkflow' }), [
      aJob(0, 'ok'),
      aJob(1, 'ok'),
      aJob(1, 'running'),
    ])

    expect(unplaced).toBeNull()
  })

  it('says nothing when every row names a step the revision declares', () => {
    expect(unplacedJobs(steps({ id: 0 }, { id: 1 }), [aJob(1, 'ok'), aJob(0, 'error')])).toBeNull()
  })

  it('says nothing while the job list is still being read', () => {
    expect(unplacedJobs(steps({ id: 0 }), undefined)).toBeNull()
  })

  it('says nothing when no revision could be described at all', () => {
    // While the one request is in flight, or when it failed, the steps read
    // `{}` and every row would name an undeclared step; a report there would
    // blame a revision that could not be shown — the description failure has
    // its own alert.
    expect(unplacedJobs({}, [aJob(7, 'ok')])).toBeNull()
  })

  it('lists the step ids smallest first, not as strings', () => {
    // A step id is an `order_index`, so 9 comes before 100; sorted as
    // strings the report would read "Steps 100, 9" (R5 of !231's review,
    // whose lexicographic mutation survived the fixtures' 7 and 9, which
    // sort the same either way).
    const unplaced = unplacedJobs(steps({ id: 0 }), [aJob(100, 'ok'), aJob(9, 'error')])

    expect(unplaced?.stepIds).toEqual(['9', '100'])
  })
})

describe('stepMarkSummary', () => {
  it('says what a mapped step is doing, accounting for every job', () => {
    const mark = stepMarks(steps({ id: 0 }), [
      ...Array.from({ length: 12 }, () => aJob(0, 'ok')),
      ...Array.from({ length: 3 }, () => aJob(0, 'running')),
    ])['0']!

    // The Succeeded count leads as a fraction so the total is always on the
    // badge; the rest follow as plain counts. A badge that named only some
    // of the states would be the count read as the whole of a step again.
    // In the glossary's words throughout — `12/15 ok, 3 running` put two
    // Galaxy identifiers on the node.
    expect(stepMarkSummary(mark)).toBe('12/15 Succeeded, 3 Running')
  })

  it('leads with the total even when nothing has finished', () => {
    const mark = stepMarks(steps({ id: 0 }), Array.from({ length: 30 }, () => aJob(0, 'queued')))['0']!

    expect(stepMarkSummary(mark)).toBe('0/30 Succeeded, 30 Queued')
  })

  it('says nothing for a step with one job or none', () => {
    // A single job's state is already the node's colour, and a badge reading
    // "1/1 Succeeded" beside it is noise.
    const marks = stepMarks(steps({ id: 0 }, { id: 1 }, { id: 2, type: 'data_input' }), [aJob(0, 'ok')])

    expect(stepMarkSummary(marks['0']!)).toBeNull()
    expect(stepMarkSummary(marks['1']!)).toBeNull()
    expect(stepMarkSummary(marks['2']!)).toBeNull()
  })
})
