<script setup lang="ts">
// A summary table over any file in Storage the session can read, named by
// its bucket and path in the query string: /test/summary-table?bucket=analysis_files&path=<path>
const route = useRoute()
const source = computed(() => ({
  bucket: String(route.query.bucket ?? 'analysis_files'),
  path: String(route.query.path ?? ''),
}))
</script>

<template>
  <UDashboardPanel id="summary-table-test-page">
    <template #body>
      <p v-if="!source.path" class="text-sm text-muted">
        Name a file in Storage by its bucket and path: <code>?bucket=analysis_files&amp;path=…</code>
      </p>
      <SummaryTable v-else :source="source" />
    </template>
  </UDashboardPanel>
</template>
