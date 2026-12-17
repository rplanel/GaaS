<script setup lang="ts">
interface Props {
  workflowId?: number | undefined
}
withDefaults(defineProps<Props>(), { workflowId: undefined })

const router = useRouter()
</script>

<template>
  <!--
    The Start form is the page, mounted once at every width (#345): what the
    reader types lives in this one panel, and the close button is the only
    way out. Below `lg`, `workflows.vue` hides the list beside it so the
    panel has the row.
  -->
  <WorkflowRunPanel v-if="workflowId" :workflow-id="workflowId" @close="router.push('/workflows')" />
</template>
