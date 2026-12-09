<script lang="ts" setup>
import { generateSequences } from '#layers/@gaas/ui/app/data/sequences-sample'

const sequences = generateSequences(5000)
</script>

<template>
  <UDashboardPanel id="sequence-browser" title="Sequence browser">
    <template #header>
      <UDashboardNavbar title="Sequence browser">
        <template #leading>
          <UDashboardSidebarCollapse />
        </template>
      </UDashboardNavbar>
    </template>
    <template #body>
      <SequenceBrowser :sequences="sequences" title="My Sequences browser" />
    </template>
  </UDashboardPanel>
</template>
