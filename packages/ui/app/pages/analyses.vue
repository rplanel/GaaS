<script setup lang="ts">
import type { Database } from 'nuxt-galaxy'

const defaultSize = ref(25)
// const minMaxPanelSize = { min: 15, max: 50 }
const supabase = useSupabaseClient<Database>()
// The layout's sidebar reads the same key, so the two share one cache entry,
// and a write that invalidates the lists reaches both (#80).
const { data: analysesList } = useQuery(() => analysesListQuery({ supabase }))
</script>

<template>
  <UDashboardPanel id="analyses-list-panel" :default-size="defaultSize" :min-size="5" :max-size="20" resizable>
    <UDashboardNavbar title="Analyses">
      <template #title>
        <div class="flex items-center gap-2">
          <span class="text-base font-semibold truncate">Analyses</span>
          <UBadge :label="analysesList?.length ?? 0" variant="subtle" size="xs" />
        </div>
      </template>
      <template #right>
        <UButton icon="i-lucide-plus" size="sm" color="neutral" variant="soft" to="/workflows" />
      </template>
    </UDashboardNavbar>
    <AnalysisListPanel />
  </UDashboardPanel>
  <NuxtPage />
</template>
