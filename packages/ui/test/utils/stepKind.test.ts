/**
 * What a node says its kind of step is, in the glossary's words (#89, #118).
 *
 * The word is the fact under test and the icon and the colour ride along:
 * a reader learns what a node is from the badge, and a step type the map
 * forgot would render as a blank one — which is what `satisfies
 * Record<WorkflowStepType, …>` exists to make a compile error instead.
 */

import { describe, expect, it } from 'vitest'
import { stepKind } from '../../app/utils/stepKind'

describe('stepKind', () => {
  it('draws a pause step as a review point, in the glossary\'s word', () => {
    // A pause step is where the workflow stops for its dataset to be
    // reviewed — Galaxy's own name for the module is "Pause for dataset
    // review". The glossary's word is **review point**, so the badge says
    // what the step is for rather than putting Galaxy's identifier in front
    // of a reader. Until #118 the export schema refused a workflow holding
    // one, so no revision carrying one could be published, let alone drawn.
    expect(stepKind('pause').word).toBe('Review point')
  })

  it('warns at a review point, in its own colour and icon', () => {
    // The whole entry is pinned, because each fact is a deliberate choice:
    // `warning` is the one colour no other kind of step wears, and it is
    // what tells a reader the run waits on a person there; the pause icon
    // is the one shape that says "held", not "working". A mutation that
    // gives this entry the subworkflow's icon and colour must fail here
    // (R2 on !234), since nothing else on the canvas would notice.
    expect(stepKind('pause')).toEqual({
      word: 'Review point',
      icon: 'i-lucide:circle-pause',
      color: 'warning',
    })
  })
})
