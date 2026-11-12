<script setup lang="ts">
import type { Database } from 'nuxt-galaxy'
import { format } from 'date-fns'
import { useDefinedBreakpoints } from '../../composables/useDefinedBreakpoints'

definePageMeta({
  name: 'analysis-detail',
})

const router = useRouter()
const route = useRoute('analysis-detail')
const supabase = useSupabaseClient<Database>()
const toast = useToast()
const analysisId = ref<number | undefined>(undefined)
const isOpen = ref(true)
const isSyncing = ref(false)
const { isSmallDesktopOrMobile } = useDefinedBreakpoints()

const analysisIdFromRoute = computed(() => {
  const analysisIdParam = route.params.analysisId
  return Number.parseInt(analysisIdParam as string)
})

const { data: analysis } = useQuery(
  () => analysisByIdWithOutputsAndWorkflowsQuery({ id: toValue(analysisIdFromRoute), supabase }),
)
const queryCache = useQueryCache()

watch(() => {
  if (route?.params && 'analysisId' in route.params) {
    const analysisIdParam = route.params.analysisId
    if (Array.isArray(analysisIdParam)) {
      return 0
    }
    if (analysisIdParam !== undefined) {
      return Number.parseInt(analysisIdParam as string)
    }
    return route.params.analysisId
  }
}, (newAnalysisId) => {
  if (newAnalysisId !== undefined) {
    analysisId.value = Number.parseInt(newAnalysisId as string)
  }
  else {
    analysisId.value = undefined
  }
}, { immediate: true, deep: true })

// Display-only refresh: these subscriptions re-fetch displayed rows and must not trigger Galaxy sync.
// Each hears this analysis's rows alone (#205). The `jobs` and `analysis_outputs`
// channels are the history panel's too (#170). The analysis's own row carries its
// name, so a rename made elsewhere reaches the header (#203). Nothing listens to
// `histories`: on each tick the sync writes it after the analysis row and the
// jobs and outputs these channels hear (!213, R4), and once the analysis has
// ended, the analysis row's synced mark follows it (#262).
useSupabaseRealtime('analyses', handleUpdates, { analysisId: analysisIdFromRoute })
useSupabaseRealtime('jobs', handleUpdates, { analysisId: analysisIdFromRoute })
useSupabaseRealtime('analysis_outputs', handleUpdates, { analysisId: analysisIdFromRoute })

// Every cache entry under this analysis, not only this page's own: the results
// page below reads a dedicated entry of the same analysis (ADR 0003) and the
// view it renders can never query for itself, so a `refresh()` here, which
// reaches one entry, left the view with the outputs it was first handed until
// a focus change or a navigation (#58). Keys nest under `byId`, so the prefix
// takes in every entry, and only the active ones are refetched. A failed read
// is the entry's error (`packages/ui/AGENTS.md`; !211, R8).
function handleUpdates() {
  queryCache.invalidateQueries({ key: SUPABASE_ANALYSES_QUERY_KEYS.byId(toValue(analysisIdFromRoute)) }).catch(() => {})
}

/**
 * What a failed sync tells the reader, by the status the endpoint answered
 * (#208). The server's own words are never shown, as the list's delete does
 * (#201): ofetch's message is a request line, `<request>: <status> <phrase>`,
 * and the phrase is missing over HTTP/2, so nothing the endpoint writes for
 * this reader reaches one. A 401 is a session that expired; a 403 names
 * another owner; a 404 an analysis that is gone, deleted elsewhere or an id
 * that is no number; a 503 a Galaxy that is down, which the sync needs. Any
 * other status gets the fixed sentence at the call.
 */
const SYNC_FAILURE_SENTENCES: Partial<Record<number, string>> = {
  401: 'Your session expired. Sign in again to sync it.',
  403: 'You are not allowed to sync this analysis.',
  404: 'The analysis is no longer there. It may have been deleted elsewhere.',
  503: 'Galaxy is unavailable right now. Try again in a few minutes.',
}

async function syncAnalysis() {
  isSyncing.value = true
  try {
    await $fetch(`/api/db/analyses/${analysisIdFromRoute.value}/sync`, { method: 'POST' })
    toast.add({
      title: 'Sync requested',
      description: 'The analysis sync has been requested.',
      color: 'success',
      icon: 'i-lucide-circle-check',
    })
  }
  catch (error) {
    const statusCode = statusCodeOf(error)
    // The sync was not requested, and the reader is told why (#208). The log
    // reads the server's words off the body, never the reason phrase, which
    // HTTP/2 does not carry (`serverRefusal.ts`, #63; !215, R4). With no
    // body, as when the network fails, ofetch's own message names the request.
    log.error({
      action: 'analysis:sync_failed',
      tag: 'analyses/[analysisId]',
      analysisId: analysisIdFromRoute.value,
      statusCode,
      error: serverWordsOf(error) ?? String(error),
    })
    toast.add({
      title: 'Sync failed',
      description: (statusCode !== undefined && SYNC_FAILURE_SENTENCES[statusCode]) || 'Sync request failed. Please try again or check the analysis status.',
      color: 'error',
      icon: 'i-lucide-circle-x',
    })
  }
  finally {
    isSyncing.value = false
  }
}

function enterMotion(delay: number = 0) {
  return {
    initial: { opacity: 0, y: 16 },
    animate: { opacity: 1, y: 0 },
    transition: { duration: 0.6, delay },
  }
}
</script>

<template>
  <UDashboardPanel
    :id="`history-panel-${analysisIdFromRoute}`" class="overflow-auto" :min-size="60" :ui="{
      body: 'p-0 sm:p-0',
    }"
  >
    <template #header>
      <UDashboardNavbar v-if="analysis" :toggle="true">
        <template #leading>
          <UButton
            icon="i-lucide-x" color="neutral" variant="ghost" class="-ms-1.5"
            @click="router.push('/analyses')"
          />
        </template>
        <template #default>
          <UBadge color="neutral" variant="soft">
            {{ format(new Date(analysis.created_at), 'dd MMM HH:mm') }}
          </UBadge>
        </template>
        <template #right>
          <UTooltip text="Rename Analysis">
            <UButton color="neutral" variant="ghost" icon="i-lucide-pen" />
          </UTooltip>
          <UTooltip text="Sync now">
            <UButton color="primary" variant="ghost" icon="i-lucide:refresh-cw" :loading="isSyncing" @click="syncAnalysis" />
          </UTooltip>
          <UTooltip text="Run Again">
            <UButton color="neutral" variant="ghost" icon="i-lucide:refresh-ccw" />
          </UTooltip>
          <UTooltip text="Delete Analysis">
            <UButton color="error" variant="ghost" icon="i-lucide-trash" />
          </UTooltip>
        </template>
      </UDashboardNavbar>
    </template>

    <template #body>
      <USlideover v-if="isSmallDesktopOrMobile" v-model:open="isOpen">
        <template #content>
          <UPage>
            <UPageHeader
              :ui="{
                title: 'px-6 ',
                root: 'border-b-0',

              }"
            >
              <template #title>
                <Motion as="span" v-bind="enterMotion(0.2)">
                  {{ analysis?.name || 'Unnamed' }}
                </Motion>
              </template>
            </UPageHeader>
            <AnalysisHistoryPanel v-if="analysisId" :analysis-id="analysisId" @close="router.push('/analyses')" />
            <NuxtPage />
          </UPage>
        </template>
      </USlideover>
      <template v-else>
        <UPage>
          <UPageHeader
            :ui="{
              title: 'px-6 ',
              root: 'border-b-0',
            }"
          >
            <template #title>
              <Motion as="span" v-bind="enterMotion(0.2)" class="inline-block">
                {{ analysis?.name || 'Unnamed' }}
              </Motion>
            </template>
          </UPageHeader>
          <UPageBody>
            <AnalysisHistoryPanel v-if="analysisId" :analysis-id="analysisId" @close="router.push('/analyses')" />
            <NuxtPage />
          </UPageBody>
        </UPage>
      </template>
    </template>
  </UDashboardPanel>
</template>
