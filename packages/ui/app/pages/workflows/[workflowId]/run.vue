<script setup lang="ts">
interface Props {
  workflowId?: number | undefined
}
withDefaults(defineProps<Props>(), { workflowId: undefined })

const router = useRouter()
</script>

<template>
  <!--
    The Start form is the page, at every width (#345). It used to be mounted a
    second time in a slideover below `lg`, and the two copies held their own
    state: what the reader typed lived only in the one a dismissed slideover
    threw away, and the panel's dashboard id was in the document twice. The
    reads, which the ticket named too, were not doubled — every query the
    form runs is a Colada query, so the copies shared one cache entry per
    key and read once each. There is no way to dismiss the page's own copy
    other than the panel's close button, which leaves the page.

    Below `lg` the workflows list is a sized panel, which takes the whole row
    (`w-full lg:w-(--width)`), so the unsized panel beside it has no room: it
    laid out at zero width, off the edge of the group, where the slideover's
    copy used to be the only form a reader could reach. Covering the group
    below `lg` is the room the page gives it — the same element, resized, not
    remounted, so what the reader has typed survives every resize. The panel
    paints itself opaque (`max-lg:bg-default`; neither the panel's theme nor
    anything in it paints a background) so the covered list does not show
    through, and marks itself `data-covers-viewport`: while a sibling covers
    the viewport below `lg`, `workflows.vue` takes the covered list out of
    paint, tab order and assistive tech — what the slideover this replaces
    did by trapping its focus.
  -->
  <WorkflowRunPanel
    v-if="workflowId"
    class="max-lg:absolute max-lg:inset-0 max-lg:bg-default"
    data-covers-viewport
    :workflow-id="workflowId"
    @close="router.push('/workflows')"
  />
</template>
