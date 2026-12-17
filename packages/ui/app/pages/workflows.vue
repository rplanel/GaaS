<script setup lang="ts">
import type { Database } from 'nuxt-galaxy'

import type { GalaxyWorkflowExportSchema, SanitizedWorkflowDbItem } from '../types'
import { galaxyWorkflowExportSchema } from 'blendtype'
import * as z from 'zod'
import { fromError } from 'zod-validation-error'

const supabase = useSupabaseClient<Database>()

const { userRole } = useUserRole(supabase)

const { data: dbWorkflows } = useQuery(() => workflowsListQuery({ supabase }))

const route = useRoute()
const startFormIsOpen = computed(() => route.name === 'workflows-workflowId-run')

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
    Below `lg` the list and the Start form do not fit side by side: the list
    is a sized panel that takes the whole row, and the form beside it is left
    no width. While the Start form is the page, the list steps aside (#345).
  -->
  <UDashboardPanel
    id="workflows-list-panel" title="Workflows" :default-size="25" :min-size="20" :max-size="35"
    resizable
    :class="startFormIsOpen ? 'max-lg:hidden' : undefined"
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
