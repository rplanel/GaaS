<script setup lang="ts">
withDefaults(defineProps<{
  /** The workflow to start; absent, the panel shows its default slot in the form's place (#326). */
  workflowId?: number | undefined
  analysisId?: number | undefined
}>(), {
  workflowId: undefined,
  analysisId: undefined,
})

const emits = defineEmits(['close'])
</script>

<template>
  <UDashboardPanel id="workflow-run-panel" class="overflow-auto">
    <UDashboardNavbar title="Invoke" :toggle="false">
      <template #leading>
        <UButton icon="i-lucide-x" color="neutral" variant="ghost" class="-ms-1.5" @click="emits('close')" />
      </template>
    </UDashboardNavbar>
    <GalaxyServiceGuard>
      <div class="flex flex-col sm:flex-row justify-between gap-1 p-4 sm:px-6 border-b border-(--ui-border)">
        <!--
          The whole width, not the form's own: the workflow's graph (#91) has
          no width of its own, and shrink-wrapped it draws as a sliver.
        -->
        <div class="flex-1 min-w-0 sm:my-1.5">
          <GalaxyWorkflowInvokeForm v-if="workflowId" :workflow-id="workflowId" :analysis-id="analysisId" />
          <!-- Why there is no form, said inside the panel so its close button stays the way out. -->
          <slot v-else />
        </div>
      </div>
    </GalaxyServiceGuard>
  </UDashboardPanel>
</template>
