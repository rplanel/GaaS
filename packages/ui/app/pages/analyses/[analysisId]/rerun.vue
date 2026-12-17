<script setup lang="ts">
import type { Database } from 'nuxt-galaxy'

const route = useRoute()
const router = useRouter()
const supabase = useSupabaseClient<Database>()

const analysisIdFromRoute = computed(() => {
  if ('analysisId' in route.params) {
    return Number.parseInt(route.params.analysisId as string)
  }
  return undefined
})

const { data: analysis } = useQuery(
  () => analysisByIdWithOutputsAndWorkflowsQuery({ id: toValue(analysisIdFromRoute), supabase }),
)

const workflow = computed(() => {
  const analysisVal = toValue(analysis)
  return analysisVal?.workflows
})

const workflowId = computed(() => workflow.value?.id)
const analysisId = computed(() => toValue(analysisIdFromRoute))
</script>

<template>
  <!--
    The Start form is the page, mounted once at every width (#345): what the
    reader types lives in this one panel. Below `lg` the page renders inside
    the analysis page's slideover, which renders nothing else while this
    page is open and scrolls a form taller than the window (#353).
  -->
  <WorkflowRunPanel
    v-if="workflowId"
    :workflow-id="workflowId"
    :analysis-id="analysisId"
    @close="router.push('/analyses')"
  />
</template>
