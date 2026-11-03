<script setup lang="ts">
import type { ArrayOrNested, ButtonProps, DropdownMenuItem } from '@nuxt/ui'
import type { Database } from 'nuxt-galaxy'
import type { SanitizedAnalysis } from '../../pages/analyses/index.vue'
import { useRoute } from 'vue-router'

// const collapsedModel = defineModel('collapsed', { default: false })
const supabase = useSupabaseClient<Database>()
const router = useRouter()
const route = useRoute()
const toast = useToast()
const isEditingAnalyses = ref<Record<number, string>>({})
/** Why the name being edited was refused, by analysis, in the rule's own words (#194). */
const nameRefusals = ref<Record<number, string>>({})
const actionButtonProps = ref<ButtonProps>({ size: 'xs', variant: 'ghost', color: 'neutral' })

const queryCache = useQueryCache()
// let realtimeChannel: RealtimeChannel

const { data: analyses } = useQuery(
  () => analysesListWithWorkflowAndHistoryQuery({ supabase }),
)

/**
 * Read both lists again after a write: this one and the sidebar's nest under
 * `list()`. Invalidate, never refresh (`packages/ui/AGENTS.md`, #80).
 */
function readListsAgain() {
  queryCache.invalidateQueries({ key: SUPABASE_ANALYSES_QUERY_KEYS.list() }).catch(() => {})
}

// Display-only refresh: this subscription re-fetches displayed rows and must not trigger Galaxy sync.
useSupabaseRealtime('analyses', readListsAgain)

const items: ArrayOrNested<DropdownMenuItem> = [
  [
    {
      label: 'Rename',
      icon: 'i-lucide-pen',
      slot: 'rename',
    },
    {
      label: 'Run again',
      icon: 'i-lucide:refresh-ccw',
      slot: 'rerun',
    },
  ],
  [
    {
      label: 'Delete',
      color: 'error',
      slot: 'delete',
      icon: 'i-lucide-trash',
    },
  ],
]

const analysisId = computed(() => {
  // debugger
  if (route?.params && 'analysisId' in route.params) {
    const analysisId = route.params.analysisId
    if (Array.isArray(analysisId))
      return 0
    return Number.parseInt(analysisId)
  }
  return undefined
})

function forgetRefusal(id: number) {
  const { [id]: refusal, ...otherRefusals } = nameRefusals.value
  nameRefusals.value = otherRefusals
}

function setEditState(id: number, name: string) {
  const isEditingAnalysesVal = toValue(isEditingAnalyses)
  isEditingAnalysesVal[id] = name
  // A refusal is about the name it refused, and this puts the stored name
  // back in the box.
  forgetRefusal(id)
}

function resetEditAnalysis(id: number) {
  const isEditingAnalysesVal = toValue(isEditingAnalyses)
  // By presence, not truthiness: a box the reader has cleared holds `''` and
  // is still being edited (#194).
  if (id in isEditingAnalysesVal) {
    const { [id]: toRemove, ...rest } = isEditingAnalysesVal
    isEditingAnalyses.value = rest
  }
}

const sanitizedAnalyses = computed<SanitizedAnalysis[]>(() => {
  const analysesVal = toValue(analyses)
  if (analysesVal && Array.isArray(analysesVal)) {
    return analysesVal?.map((a) => {
      const { id, name, state, histories: { is_sync } } = a
      return {
        id,
        name,
        state,
        is_sync,
        workflows: {
          name: a.workflows.name,
          version: a.workflows.version_key,
          name_key: a.workflows.name_key,
        },
      }
    })
  }
  return []
})

const analysisRefs = ref<Record<number, Element | null>>({})
watch(analysisId, () => {
  const analysisIdVal = toValue(analysisId)
  if (!analysisIdVal) {
    return
  }
  const analysisRef = analysisRefs.value[analysisIdVal]
  if (analysisRef) {
    analysisRef.scrollIntoView({ block: 'nearest' })
  }
  // debugger
})

defineShortcuts({
  arrowdown: () => {
    const index = sanitizedAnalyses.value.findIndex(analysis => analysis.id === analysisId.value)
    if (index === -1 || index === sanitizedAnalyses.value.length - 1) {
      const curr = sanitizedAnalyses.value[0]
      if (curr)
        router.push(`/analyses/${curr.id}/results`)
    }
    else if (index < sanitizedAnalyses.value.length - 1) {
      const curr = sanitizedAnalyses.value[index + 1]
      if (curr)
        router.push(`/analyses/${curr.id}/results`)
    }
  },
  arrowup: () => {
    const index = sanitizedAnalyses.value.findIndex(analysis => analysis.id === analysisId.value)
    if (index === -1 || index === 0) {
      const curr = sanitizedAnalyses.value[sanitizedAnalyses.value.length - 1]
      if (curr)
        router.push(`/analyses/${curr.id}/results`)
    }
    else if (index <= sanitizedAnalyses.value.length - 1) {
      const curr = sanitizedAnalyses.value[index - 1]
      if (curr)
        router.push(`/analyses/${curr.id}/results`)
    }
  },
})

/**
 * What a failed delete tells the reader, by the status the endpoint answered
 * (#201). The server's own words are never shown, as `describePublishFailure`
 * does: none this endpoint can send the panel is written for a reader. Any
 * other status gets the fixed sentence. A 404 is not a failure: the analysis
 * is gone, and `deleteItem` says so on its own (#206).
 */
const DELETE_FAILURE_SENTENCES: Partial<Record<number, string>> = {
  401: 'Your session expired. Sign in again to delete it.',
  // The delete removes the analysis's Galaxy history first.
  503: 'Galaxy is unavailable right now. Try again in a few minutes.',
}

async function deleteItem(item: SanitizedAnalysis) {
  try {
    await $fetch(`/api/db/analyses/${item.id}`, { method: 'DELETE' })
    readListsAgain()
    toast.add({
      title: 'Analysis Deleted',
      description: 'The analysis has been deleted.',
    })
  }
  catch (error) {
    const statusCode = statusCodeOf(error)
    // The analysis was deleted elsewhere (#206). What the reader asked for is
    // done, so the lists read again, as after a delete, and nothing failed.
    if (statusCode === 404) {
      readListsAgain()
      toast.add({
        title: 'Analysis already deleted',
        description: 'It was deleted elsewhere, so it is no longer listed.',
        color: 'neutral',
      })
      return
    }
    // The analysis stays listed, and the reader is told why (#201).
    // The log reads the server's words off the body, never the reason phrase,
    // which HTTP/2 does not carry (`serverRefusal.ts`, #63; !215, R4). With
    // no body, as when the network fails, ofetch's own message names the
    // request.
    log.error({
      action: 'analysis:delete_failed',
      tag: 'AnalysisListPanel',
      analysisId: item.id,
      statusCode,
      error: serverWordsOf(error) ?? String(error),
    })
    toast.add({
      title: 'Could not delete the analysis',
      description: (statusCode !== undefined && DELETE_FAILURE_SENTENCES[statusCode]) || 'The analysis is still listed. Please try again.',
      color: 'error',
      icon: 'i-lucide-circle-x',
    })
  }
}

async function editAnalysisName(id: number) {
  const isEditingAnalysesVal = toValue(isEditingAnalyses)
  if (id in isEditingAnalysesVal) {
    // The rule starting an analysis applies (#194), so a rename cannot store
    // a name the start would refuse. What is written is the trimmed name.
    const parsed = analysisNameSchema.safeParse(isEditingAnalysesVal[id])
    if (!parsed.success) {
      nameRefusals.value = { ...nameRefusals.value, [id]: parsed.error.issues[0]!.message }
      return
    }
    // The name passes now, so an earlier refusal no longer applies, while the
    // write is under way or if the database then refuses it.
    forgetRefusal(id)
    const { error } = await supabase
      .schema('galaxy')
      .from('analyses')
      .update({ name: parsed.data })
      .eq('id', id)
      .select()
    if (error) {
      // The name passed the rule, so editing it would not help: the refusal is
      // the session's or the network's, said in a toast rather than under the
      // box, which keeps the typed name for another try (#201).
      log.error({ action: 'analysis:rename_failed', tag: 'AnalysisListPanel', analysisId: id, error: error.message, code: error.code })
      toast.add({
        title: 'Could not rename the analysis',
        description: 'The name was not changed. Please try again.',
        color: 'error',
        icon: 'i-lucide-circle-x',
      })
      return
    }
    resetEditAnalysis(id)
    // The analysis's own entries show the name too, its page header among them.
    readListsAgain()
    queryCache.invalidateQueries({ key: SUPABASE_ANALYSES_QUERY_KEYS.byId(id) }).catch(() => {})
  }
}
</script>

<template>
  <div class="overflow-y-auto divide-y divide-default overflow-x-auto">
    <template v-if="sanitizedAnalyses.length === 0">
      <div class="flex items-center justify-center p-4 text-muted text-sm">
        No analyses yet
      </div>
    </template>
    <template v-else>
      <div
        v-for="analysis in sanitizedAnalyses" :key="analysis.id"
        :ref="(el) => { analysisRefs[analysis.id] = el as Element | null }"
      >
        <NuxtLink :to="`/analyses/${analysis.id}/results`">
          <div
            class="flex flex-col cursor-pointer border-l-2 transition-colors p-4 sm:px-6" :class="[
              analysisId === analysis.id
                ? 'border-primary bg-primary/10'
                : 'border-bg hover:border-primary hover:bg-primary/5',
            ]"
          >
            <!-- row 1 -->
            <div class="flex items-start gap-2 justify-between">
              <!-- Left side: Status icon + content -->
              <div class="flex item-center gap-2 truncate">
                <!-- status icon -->
                <div>
                  <UTooltip :text="analysis.name">
                    <GalaxyStatus :state="analysis.state" />
                  </UTooltip>
                  <!-- Content (hidden when collapsed) -->
                  <!-- Editing mode -->
                </div>
                <!-- item title -->
                <div class="truncate">
                  <!-- The row truncates, so the box shrinks to keep its buttons in view
                       and the refusal wraps rather than being clipped (!206) -->
                  <UFormField
                    v-if="analysis.id in isEditingAnalyses" :error="nameRefusals[analysis.id]" size="sm"
                    :ui="{ error: 'whitespace-normal' }"
                  >
                    <div class="flex items-center gap-1">
                      <UInput
                        v-model="isEditingAnalyses[analysis.id]" size="sm" class="flex-1 min-w-0"
                        aria-label="Name of the analysis"
                      />
                      <UButton
                        color="success" variant="ghost" size="sm" icon="i-lucide:check"
                        aria-label="Save the name"
                        @click.prevent="editAnalysisName(analysis.id)"
                      />
                      <UButton
                        color="warning" variant="ghost" size="sm" icon="i-mdi:cancel"
                        aria-label="Cancel renaming"
                        @click.prevent="resetEditAnalysis(analysis.id)"
                      />
                    </div>
                  </UFormField>
                  <!-- Normal mode -->
                  <template v-else>
                    <div class="text-md font-medium text-highlighted truncate">
                      {{ analysis.name }}
                    </div>
                  </template>
                </div>
              </div>
              <!-- Right side: Action dropdown -->
              <div>
                <UDropdownMenu :items="items">
                  <UButton v-bind="actionButtonProps" icon="tabler:dots-vertical" />
                  <template #delete-label>
                    <div @click.prevent="deleteItem(analysis)">
                      Delete
                    </div>
                  </template>
                  <template #rename-label>
                    <div @click.prevent="setEditState(analysis.id, analysis.name)">
                      Rename
                    </div>
                  </template>
                  <template #rerun-label>
                    <div @click.prevent="router.push(`/analyses/${analysis.id}/rerun`)">
                      Run again
                    </div>
                  </template>
                </UDropdownMenu>
              </div>
            </div>
            <!-- row 2  -->
            <div class="text-muted text-sm truncate">
              {{ analysis.workflows.name }}
              <UBadge :label="analysis.workflows.version" size="sm" variant="subtle" color="neutral" />
            </div>
          </div>
        </NuxtLink>
      </div>
    </template>
  </div>
</template>
