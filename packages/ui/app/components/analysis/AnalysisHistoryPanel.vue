<script setup lang="ts">
import type { AnalysisDetail, Database, EncodedGalaxyWorkflowParameter, JobRow } from 'nuxt-galaxy'
import { useSupabaseClient } from '#imports'
import { stepMarks, unplacedJobs } from '../../utils/stepMarks'

const props = withDefaults(defineProps<{
  analysisId: number
}>(), {})

const supabase = useSupabaseClient<Database>()

// Each query reads the prop, so the panel follows the analysis the page
// switches to without being mounted again (#343).
const { data: inputs, refetch: refetchInputs } = useQuery(() =>
  analysisInputsViewByIdQuery({ analysisId: props.analysisId, supabase }),
)

const { data: outputs, refetch: refetchOutputs } = useQuery(() =>
  analysisOutputsViewByIdQuery({ analysisId: props.analysisId, supabase }),
)

// A failed read is the entry's error, shown in the alert at the top of the
// panel (#343). Nothing throws on it: the inputs and outputs are read on
// their own and are still worth showing.
const {
  data: analysis,
  isPending: pendingAnalysis,
  isLoading: readingAnalysis,
  error: analysisError,
} = useQuery(() =>
  analysisByIdWithDetailsQuery({ id: props.analysisId, supabase }),
)
const { errorMessage: analysisErrorMessage } = useErrorMessage(analysisError)
// A refetch that fails keeps the earlier answer beside the error, so the
// analysis below is still shown but its job states may have moved on: say
// so, rather than that it could not be read at all (#343, R4). Not
// "refreshed": the glossary avoids that word, which reads as a failed Sync
// under the page's "Sync now" button (R6).
const analysisReadTitle = computed(() => analysis.value === undefined
  ? 'The analysis could not be read'
  : 'The analysis could not be read again')
const analysisReadDescription = computed(() => analysis.value === undefined
  ? analysisErrorMessage.value
  : `${analysisErrorMessage.value} — what is shown below may be out of date.`)

const queryCache = useQueryCache()

// The Retry the read alert offers is the reader's word to read the analysis
// again — not one query of it (#349, R1). The page reads the analysis on its
// own, and both reads answer from the same database, so they fail together,
// and the alert's wording is the header's: invalidating the analysis's
// `byId` key, as the page's realtime handler does, reads this panel's
// analysis, the page's own and the results view's entry in one click, and
// the header recovers with the panel. The realtime handlers below keep to
// their own lists: there a second writer naming the analysis would read it
// twice, since a fetch aborts and restarts one in flight.
function retryReadingAnalysis() {
  queryCache.invalidateQueries({ key: SUPABASE_ANALYSES_QUERY_KEYS.byId(props.analysisId) }).catch(() => {})
}

// A realtime change is a write (`packages/ui/AGENTS.md`), so this panel reads
// its own lists again whatever their age: `refresh` reads nothing inside the
// stale time (#188). Nothing else shows these rows, so `refetch` is enough,
// and it leaves a failed read as the entry's error. The analysis and its jobs
// are left to the page, whose handler on the same channels invalidates every
// entry under the analysis's `byId` key, this panel's included: naming it
// here too would read it twice, since a fetch aborts and restarts one in flight.
function refetchLists() {
  refetchInputs()
  refetchOutputs()
}

const detailedAnalysis = computed<AnalysisDetail | undefined>(() => {
  const analysisVal = analysis.value
  return analysisVal as AnalysisDetail | undefined
})

const workflowGalaxyId = computed(() => {
  const detailedAnalysisVal = toValue(detailedAnalysis)
  if (detailedAnalysisVal) {
    return detailedAnalysisVal.workflows.galaxy_id
  }
  return undefined
})
// The revision this analysis was started against, recorded on it at start
// (#48). Asked for by name so that the steps and tools shown are the ones
// the jobs ran; Galaxy's latest revision, which the proxy describes when
// asked for none, moves with every save in its editor (#68). An analysis
// started before #48 recorded none: it ran whatever was latest at the time,
// which nothing here can recover, and the revision its workflow row is
// pinned to is the closest description this server holds. #67 lists the
// backfill that would retire the fallback.
const workflowRevision = computed(() => {
  const detailedAnalysisVal = toValue(detailedAnalysis)
  if (detailedAnalysisVal) {
    return detailedAnalysisVal.workflow_revision ?? detailedAnalysisVal.workflows.revision
  }
  return undefined
})

// Display-only refresh: these subscriptions re-fetch displayed rows and must not trigger Galaxy sync.
// Each hears this analysis's rows alone (#205), and follows the prop as the
// lists above do (!213, R2).
useSupabaseRealtime('jobs', refetchLists, { analysisId: () => props.analysisId })
useSupabaseRealtime('analysis_outputs', refetchLists, { analysisId: () => props.analysisId })

// One request for the revision and every tool it pins (#87), shared through
// Pinia Colada: the invoke form for the same revision reuses this answer
// rather than fetching 1+N times of its own — and so does `AnalysisJobs`
// below, which asks for the tools this panel no longer reads itself.
const {
  workflowSteps,
  isLoading: describingWorkflow,
  retry: retryDescription,
  error: workflowError,
} = useGalaxyWorkflowDescription(workflowGalaxyId, workflowRevision)

/**
 * Whether the revision could be described at all.
 *
 * `workflowSteps` is `{}` both while the one request is in flight and when it
 * failed, and an empty canvas reads as a workflow of no steps either way.
 */
const hasSteps = computed(() => Object.keys(toValue(workflowSteps)).length > 0)

/**
 * What the analysis was started with, keyed by step id then parameter name,
 * as `AnalysisJobs` decodes it.
 */
const analysisParameters = computed(() => {
  const analysisVal = toValue(detailedAnalysis)
  if (analysisVal?.parameters) {
    return analysisVal.parameters as unknown as EncodedGalaxyWorkflowParameter
  }
  return {} as EncodedGalaxyWorkflowParameter
})

/**
 * The recorded jobs, as `analysisByIdWithDetailsQuery` serves them.
 *
 * Listing them, naming their tools and showing what each was sent is
 * `AnalysisJobs`', not this panel's: the graph's detail panel shows the same
 * block for one step's jobs, and two copies of it would drift (#90, Q7).
 */
const jobs = computed<JobRow[] | undefined>(() => toValue(detailedAnalysis)?.jobs)

/**
 * What each step of the revision is doing, for the canvas to draw (#90, Q4).
 *
 * From the job rows this server already holds, not from Galaxy: they are
 * cached, they are joined on the step's order index — the same key the nodes
 * use — and the page's handler on the realtime channels above already reads
 * them again, so the graph follows a running invocation without a second
 * source or a poll.
 */
const marks = computed(() => stepMarks(toValue(workflowSteps), toValue(jobs)))

/**
 * The job rows the described revision cannot place, said rather than left
 * out in silence (#120): a row naming no step of the revision, or naming an
 * input step, which runs no job of its own and so cannot have run it.
 *
 * Leaving them out of the marks is right — losing the canvas over one
 * unplaceable row would cost a reader far more — but a non-zero count is the
 * evidence that the revision shown is not the one that ran, and that is when
 * the rows that are placed mark the wrong steps and the list below names a
 * job with another step's tool, because a step id is an `order_index` and
 * the same number names a different step in another revision. A row at an
 * input step's index is that same disagreement seen from the other side:
 * the revision that ran had a tool where the one shown has an input. Said
 * here, once, because this panel holds both surfaces the count bears on: the
 * graph above and the jobs list below.
 */
const unplaced = computed(() => unplacedJobs(toValue(workflowSteps), toValue(jobs)))

/**
 * The rows recorded against one step, for the step details (#333).
 *
 * Several for a step that mapped over a collection (#84), which is why the
 * block that lists them is keyed by the job's own id rather than by this one.
 */
function jobsOfStep(stepId: string): JobRow[] {
  return (toValue(jobs) ?? []).filter(job => String(job.step_id) === stepId)
}

const sortedOutputs = computed(() => {
  const outputsVal = toValue(outputs)
  if (outputsVal) {
    return [...outputsVal].sort((a, b) => {
      if (a.dataset_name === null && b.dataset_name === null)
        return 0
      if (a.dataset_name === null)
        return 1
      if (b.dataset_name === null)
        return -1
      return a.dataset_name.localeCompare(b.dataset_name)
    })
  }
  return []
})
</script>

<template>
  <template v-if="pendingAnalysis">
    <div class="hidden lg:flex flex-1 items-center justify-center">
      <div class="flex items-center gap-4">
        <USkeleton class="h-20 w-20 rounded-full" />
        <div class="grid gap-2">
          <USkeleton class="h-8 w-62.5" />
          <USkeleton class="h-8 w-50" />
        </div>
      </div>
    </div>
  </template>

  <slot v-else>
    <!--
      Beside the rest of the panel, like the description's failure below: the
      inputs and outputs are read on their own and still arrive (#343). It
      shows the error's own message, never a request line; #209 may reword
      it with the app's other failed reads.
    -->
    <UAlert
      v-if="analysisError"
      data-testid="analysis-read-error"
      :title="analysisReadTitle"
      :description="analysisReadDescription"
      color="error"
      variant="soft"
      icon="i-mdi:alert-circle-outline"
      class="mb-3"
    >
      <template #actions>
        <UButton
          data-testid="retry-analysis-read"
          size="xs"
          color="error"
          variant="outline"
          :loading="readingAnalysis"
          @click="retryReadingAnalysis()"
        >
          Retry
        </UButton>
      </template>
    </UAlert>
    <!--
      Shown *beside* the analysis, never instead of it. Everything below —
      the inputs, the jobs and their states, stdout, stderr, the outputs —
      comes from this server's own database and needs Galaxy for nothing;
      only the tool names and parameter labels do. Replacing the page with
      this alert would cost a reader the whole analysis because a proxy was
      briefly unwell, and the branch reached here for the first time when
      #87 gave the composable a real `error` — the pair it replaced declared
      one and never assigned it, so this was dead code that had never run.
    -->
    <UAlert
      v-if="workflowError"
      data-testid="workflow-description-error"
      :description="`${workflowError.message} — tool names and parameter labels are unavailable.`"
      color="warning"
      variant="soft"
      icon="i-mdi:alert-circle-outline"
      class="mb-3"
    >
      <template #actions>
        <UButton
          data-testid="retry-workflow-description"
          size="xs"
          color="warning"
          variant="outline"
          :loading="describingWorkflow"
          @click="retryDescription()"
        >
          Retry
        </UButton>
      </template>
    </UAlert>
    <!--
      The shape of what ran, drawn from the revision this analysis was started
      against (#89). Above the jobs rather than instead of them: the graph says
      how the steps are joined, which a list cannot, and the list says what each
      one did, which #90 will bring onto the canvas as per-step marks.

      Only when there are steps to draw. A description that failed leaves this
      out and says so in the alert above, rather than showing an empty canvas
      that looks like a workflow of no steps.
    -->
    <template v-if="hasSteps">
      <USeparator label="Graph" />
      <UPageCard variant="ghost" :ui="{ container: 'lg:grid-cols-1' }">
        <GalaxyWorkflowGraphView :steps="workflowSteps" :marks="marks">
          <!--
            The panel says what the definition declares about the step and
            then what actually ran there, in the **same** block the list
            below uses rather than a second one that would drift from it
            (Q7).
          -->
          <template #detail="{ selection, openSubworkflow }">
            <div class="flex flex-col gap-4">
              <GalaxyWorkflowGraphStepDetails :selection="selection" @open="openSubworkflow" />
              <!--
                Only for a step of the workflow itself that runs jobs at all.
                A job row's `step_id` is the *outer* step's order index, so a
                step inside a subworkflow has no rows of its own (#119); and
                an input step has none and never will, so "no jobs recorded
                yet" would promise something still to come.
              -->
              <template
                v-if="selection
                  && selection.path.length === 0
                  && marks[selection.stepId]?.state !== 'unmarked'"
              >
                <USeparator label="Jobs" />
                <GalaxyAnalysisJobs
                  :jobs="jobsOfStep(selection.stepId)"
                  :workflow-galaxy-id="workflowGalaxyId"
                  :workflow-revision="workflowRevision"
                  :parameters="analysisParameters"
                />
              </template>
            </div>
          </template>
        </GalaxyWorkflowGraphView>
      </UPageCard>
      <!--
        `unplacedJobs` itself says nothing until a revision has been
        described, so the description-failure alert above keeps that case;
        this placement is what puts the report under the graph, beside the
        marks that place what they can, and above the jobs list that names a
        job by the described revision's tool. "Cannot be placed" rather than
        "names a step this revision does not declare": a row naming an input
        step names a declared step, and is unplaced all the same.
      -->
      <UAlert
        v-if="unplaced"
        data-testid="unplaced-jobs"
        :title="`${unplaced.count} job row${unplaced.count === 1 ? '' : 's'} cannot be placed on this revision`"
        :description="`Step${unplaced.stepIds.length === 1 ? '' : 's'} ${unplaced.stepIds.join(', ')} — the revision shown may not be the one that ran, `
          + 'so a step may be drawn with another step\'s job and a job listed under another step\'s tool.'"
        color="warning"
        variant="soft"
        icon="i-mdi:alert-circle-outline"
        class="mt-3"
      />
    </template>

    <USeparator label="Inputs" />
    <UPageCard variant="ghost" :ui="{ container: 'lg:grid-cols-1' }">
      <GalaxyAnalysisIoDatasetsList :items="inputs" />
    </UPageCard>

    <USeparator label="Jobs" />

    <UPageCard variant="ghost" :ui="{ container: 'lg:grid-cols-1' }">
      <GalaxyAnalysisJobs
        :jobs="jobs"
        :workflow-galaxy-id="workflowGalaxyId"
        :workflow-revision="workflowRevision"
        :parameters="analysisParameters"
      />
    </UPageCard>

    <USeparator label="Outputs" />

    <UPageCard variant="ghost" :ui="{ container: 'lg:grid-cols-1' }">
      <GalaxyAnalysisIoDatasetsList :items="sortedOutputs" />
    </UPageCard>
  </slot>
</template>
