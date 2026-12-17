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
    the analysis page's slideover, which gives its content no height to
    scroll in (#350); filling the slideover is what lets a form taller than
    the window scroll. The analysis page renders nothing else there while
    this page is open.
  -->
  <WorkflowRunPanel
    v-if="workflowId"
    class="max-lg:absolute max-lg:inset-0"
    :workflow-id="workflowId"
    :analysis-id="analysisId"
    @close="router.push('/analyses')"
  />
</template>
