<script setup lang="ts">
const cards = [
  {
    title: 'Mosaic table',
    description: 'the data table is powered by Mosaic',
    to: '/test/mosaic',
  },
  {
    title: 'Meili table',
    description: 'the data table is powered by Meili',
    to: '/test/meili',
  },

  {
    title: 'Meili with Mosaic table',
    description: 'the data table is powered by Meili with Mosaic',
    to: '/test/meili-with-mosaic',
  },
  {
    title: 'Summary table',
    description: 'a summary table over a file in Storage, on Mosaic and DuckDB-WASM',
    to: '/test/summary-table',
  },
  {
    title: 'Sequence browser',
    description: 'a sequence browser powered by D3',
    to: '/test/sequence-browser',
  },
]
</script>

<template>
  <UDashboardPanel id="list-tests-page">
    <template #body>
      <UPage>
        <UPageGrid>
          <UPageCard v-for="(card, index) in cards" :key="index" v-bind="card" />
        </UPageGrid>
      </UPage>
    </template>
  </UDashboardPanel>
</template>
