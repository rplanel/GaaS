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

// The workflow to start is the analysis's, so without the analysis there is
// no form (#326). Its failure is said in the panel, which keeps the close
// button: below lg this page is all the analysis page's slideover renders.
const {
  data: analysis,
  error: analysisError,
  isLoading: readingAnalysis,
} = useQuery(
  () => analysisByIdWithOutputsAndWorkflowsQuery({ id: toValue(analysisIdFromRoute), supabase }),
)

watch(analysisError, (failure) => {
  if (failure) {
    log.warn({
      action: 'analysis:rerun_read_failed',
      tag: 'AnalysisRerunPage',
      analysisId: toValue(analysisIdFromRoute),
      error: String(failure),
    })
  }
})

const queryCache = useQueryCache()

// The Retry is the reader's word to read the analysis again, not one query
// of it (#349, R1): the page header and the history panel beside this page
// failed with it, and invalidating the analysis's `byId` key reads them all
// in one click (#326, R1).
function retryReadingAnalysis() {
  const id = toValue(analysisIdFromRoute)
  if (id === undefined) {
    return
  }
  queryCache.invalidateQueries({ key: SUPABASE_ANALYSES_QUERY_KEYS.byId(id) }).catch(() => {})
}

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
    v-if="workflowId || analysisError"
    :workflow-id="workflowId"
    :analysis-id="analysisId"
    @close="router.push('/analyses')"
  >
    <UAlert
      v-if="analysisError"
      data-testid="rerun-analysis-error"
      role="alert"
      variant="subtle"
      color="error"
      icon="i-lucide:alert-octagon"
      title="The analysis to copy could not be read"
      :description="analysisError.message"
    >
      <template #actions>
        <UButton
          data-testid="retry-rerun-analysis"
          size="xs"
          color="error"
          variant="outline"
          :loading="readingAnalysis"
          @click="retryReadingAnalysis"
        >
          Retry
        </UButton>
      </template>
    </UAlert>
  </WorkflowRunPanel>
</template>
