<script setup lang="ts">
import type { Database } from 'nuxt-galaxy'

const route = useRoute()
const router = useRouter()
const supabase = useSupabaseClient<Database>()

const analysisIdFromRoute = computed(() => {
  if ('analysisId' in route.params) {
    return Number.parseInt(route.params.analysisId as string)
  }
  return undefined
})

const { data: analysis } = useQuery(
  () => analysisByIdWithOutputsAndWorkflowsQuery({ id: toValue(analysisIdFromRoute), supabase }),
)

const workflow = computed(() => {
  const analysisVal = toValue(analysis)
  return analysisVal?.workflows
})

const workflowId = computed(() => workflow.value?.id)
const analysisId = computed(() => toValue(analysisIdFromRoute))
</script>

<template>
  <!--
    The Start form is the page, at every width (#345). It used to be mounted a
    second time in a slideover below `lg`, and the two copies held their own
    state: what the reader typed lived only in the one a dismissed slideover
    threw away, and the panel's dashboard id was in the document twice. The
    reads, which the ticket named too, were not doubled — every query the
    form runs is a Colada query, so the copies shared one cache entry per
    key and read once each.

    Below `lg` this page renders inside the analysis panel's own slideover
    (#350), whose content stacks the history above this panel without room to
    scroll — the panel laid out past the bottom edge, where the page's own
    second slideover used to be the only form a reader could reach. Covering
    that content box below `lg` is the room the page gives the panel — the
    same element, resized, not remounted. The panel paints itself opaque
    (`max-lg:bg-default`; neither the panel's theme nor anything in it paints
    a background) so the history under it does not show through, and marks
    itself `data-covers-viewport`: while a sibling covers the content,
    `[analysisId].vue` takes the covered header and history out of paint,
    tab order and assistive tech — what the slideover the Start form's page
    replaced did by trapping its focus. What that container still does to
    this page is #350's, out of scope here: crossing `lg` remounts it (the
    parent's two branches each hold their own `<NuxtPage />`), and Escape
    dismisses the slideover, this form and what was typed with it. The
    panel's close button is the only way out the page itself offers, and it
    leaves the page.
  -->
  <WorkflowRunPanel
    v-if="workflowId"
    class="max-lg:absolute max-lg:inset-0 max-lg:bg-default"
    data-covers-viewport
    :workflow-id="workflowId"
    :analysis-id="analysisId"
    @close="router.push('/analyses')"
  />
</template>
