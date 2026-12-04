<script setup lang="ts">
import type { SummaryTableSource } from '../../types/summaryTable'

/**
 * A summary table over a tabular file (ADR 0011). It renders in the browser
 * only: server-side rendering draws the loading line and never boots DuckDB.
 */
defineProps<{
  source: SummaryTableSource
}>()
</script>

<template>
  <ClientOnly>
    <SummaryTableView :source="source" />
    <template #fallback>
      <p class="text-sm text-muted">
        Loading the table…
      </p>
    </template>
  </ClientOnly>
</template>
