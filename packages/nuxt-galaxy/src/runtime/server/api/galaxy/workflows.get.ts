import { getWorkflowsEffect } from 'blendtype'
import { defineEventHandler } from 'h3'
import { answerGalaxyProxy } from '../../utils/galaxyProxy'

/**
 * The stored workflows of the Galaxy account GaaS runs as, hidden ones
 * included: hidden is a display flag of Galaxy's own list and says nothing
 * about whether GaaS can publish or run a workflow, and the admin page reads
 * a stored workflow absent from this list as one Galaxy no longer has. Only
 * deleted ones are left out, which is what "no longer has" means.
 */
export default defineEventHandler(async (event) => {
  return answerGalaxyProxy(event, 'galaxy workflows', getWorkflowsEffect({ includeHidden: true }))
})
