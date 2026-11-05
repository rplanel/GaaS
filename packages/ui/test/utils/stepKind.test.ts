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
})
