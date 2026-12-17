<script setup lang="ts">
import type { Database } from 'nuxt-galaxy'

import type { GalaxyWorkflowExportSchema, SanitizedWorkflowDbItem } from '../types'
import { galaxyWorkflowExportSchema } from 'blendtype'
import * as z from 'zod'
import { fromError } from 'zod-validation-error'

const supabase = useSupabaseClient<Database>()

const { userRole } = useUserRole(supabase)

const { data: dbWorkflows } = useQuery(() => workflowsListQuery({ supabase }))

const sanitizedDbWorkflows = computed<SanitizedWorkflowDbItem[] | null>(() => {
  const dbWorkflowsVal = toValue(dbWorkflows)
  if (dbWorkflowsVal) {
    return dbWorkflowsVal.map<SanitizedWorkflowDbItem>((wf) => {
      try {
        const definition: GalaxyWorkflowExportSchema = galaxyWorkflowExportSchema.loose().parse(wf.definition)
        return { ...wf, definition }
      }
      catch (err) {
        if (err instanceof z.ZodError) {
          const sanitizedErr = fromError(err)
          throw createError({ statusMessage: sanitizedErr.message, cause: sanitizedErr.cause, stack: sanitizedErr.stack, name: sanitizedErr.name })
        }
        const { errorStatus } = useErrorStatus(err)
        const { errorMessage } = useErrorMessage(err)
        throw createError({
          statusCode: toValue(errorStatus),
          statusMessage: toValue(errorMessage),
        })
      }
    })
  }
  return null
})
</script>

<template>
  <!--
    The child page that covers the viewport below `lg` (#345) marks its panel
    `data-covers-viewport`; while such a sibling follows this list, the list
    is out of paint, tab order and assistive tech — what the slideover the
    Start form's page replaced did by trapping focus. The rule skips over
    whatever sits between (`~`, not `+`): this panel is resizable, and Nuxt
    UI renders its resize handle right after it, before the child page.
    `/workflows` hides its only child below `lg` and the analyses page under
    `[workflowId]` covers nothing, so the rule reaches only the routes where
    the list is actually covered.
  -->
  <UDashboardPanel
    id="workflows-list-panel" title="Workflows" :default-size="25" :min-size="20" :max-size="35"
    resizable
    class="[&:has(~_[data-covers-viewport])]:max-lg:invisible"
  >
    <UDashboardNavbar title="Workflows">
      <template #leading>
        <UDashboardSidebarCollapse />
      </template>
      <template #trailing>
        <UBadge :label="sanitizedDbWorkflows?.length ?? 0" variant="subtle" />
      </template>
      <template v-if="userRole === 'admin'" #right>
        <UButton icon="i-lucide-plus" size="md" class="rounded-full" to="/admin/workflows" />
      </template>
    </UDashboardNavbar>
    <WorkflowListPanel :workflows="sanitizedDbWorkflows" />
  </UDashboardPanel>
  <NuxtPage />
</template>
