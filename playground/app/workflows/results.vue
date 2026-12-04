<script lang="ts" setup>
import type { ResultsViewProps } from '#nuxt-galaxy'

// The app-wide results view (ADR 0003): it applies to every workflow of the
// application that has neither an exact nor a name-level view.
const props = defineProps<ResultsViewProps>()

const workflow = computed(() => props.analysis.workflows)

// Galaxy's tab-separated formats, and the two a summary table reads as such.
const TABLE_EXTENSIONS = new Set(['tabular', 'tsv', 'csv', 'parquet', 'bed', 'interval'])

// Each tabular output with a stored copy gets a summary table (#284).
const tables = computed(() => props.analysis.analysis_outputs.filter(({ datasets }) => {
  const { extension } = datasets.galaxy_metadata as { extension?: string }
  return !!datasets.storage_path && !!extension && TABLE_EXTENSIONS.has(extension)
}))
</script>

<template>
  <div class="flex flex-col gap-6">
    <div>
      <h1 class="text-xl font-bold">
        {{ workflow.name }} <VersionBadge :version="workflow.version_key" />
      </h1>
      <p class="text-sm text-muted">
        App-wide results view, applied to <code>{{ workflow.name_key }}/{{ workflow.version_key }}</code>:
        {{ analysis.analysis_outputs.length }} output{{ analysis.analysis_outputs.length === 1 ? '' : 's' }}.
      </p>
    </div>
    <section v-for="output in tables" :key="output.id" class="flex flex-col gap-2">
      <h2 class="text-lg font-semibold">
        {{ output.datasets.dataset_name }}
      </h2>
      <SummaryTable :source="galaxyDatasetSource(output.datasets)" />
    </section>
  </div>
</template>
