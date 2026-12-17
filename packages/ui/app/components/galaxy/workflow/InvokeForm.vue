<script setup lang="ts">
import type { AccordionItem, FormSubmitEvent } from '@nuxt/ui'

import type {
  WorkflowToolParameters,
} from 'blendtype'
import type { Database, EncodedGalaxyWorkflowParameter, StartAnalysisWorkflowParameterValue } from 'nuxt-galaxy'
import type * as z from 'zod'
import type { Props as WorkflowStepProps } from '../../../components/galaxy/workflow/Step.vue'
import { NuxtErrorBoundary } from '#components'
import { computed, ref, startAnalysisRefused, startAnalysisSchema, toValue, useGalaxyDecodeParameters, useStartAnalysis } from '#imports'

import { createReusableTemplate } from '@vueuse/core'
import { log } from 'evlog/client'
import { startMarks } from '../../../utils/startMarks'
// The same naming the graph draws on a node (#89). It was written here first,
// and twice would be two answers to "what is this tool called" — the version
// is still read off `tool_version`, never out of the id, since only a
// toolshed guid carries one (#100).
import { toolDisplayName } from '../../../utils/toolName'

export type UploadedDatasetDb = Database['galaxy']['Views']['uploaded_datasets_with_storage_path']['Row']

export interface Props {
  workflowId: number
  analysisId?: number
}

export type WorkflowParameterValue
  = | string
    | string[]
    | Record<string | number, WorkflowParameterConditionalValue>

interface WorkflowParameterConditionalValue {
  [key: string]: WorkflowParameterValue
}

const props = withDefaults(defineProps<Props>(), {})
const router = useRouter()
const route = useRoute()
const redirectInfo = useSupabaseCookieRedirect()

const workflowId = toRef(() => props.workflowId)
const analysisId = toRef(() => props.analysisId)
// The request, its encoding and the words for a refused start are
// nuxt-galaxy's (#163), so any UI starting an analysis sends and says the same.
const { start: startAnalysis, starting: startingAnalysis, failure: submitError } = useStartAnalysis()
const invokeWorkflowParameterModel = ref<Record<string, WorkflowToolParameters>>({})
const supabase = useSupabaseClient<Database>()
const requestFetch = useRequestFetch()

const queryCache = useQueryCache()

/**
 * How the steps' parameters are gathered: on the workflow's graph, with the
 * selected step's parameters in the step details (#91), or in the flat
 * list the form had before. Both edit one parameter model and submit through
 * one Run, so which is shown changes how the parameters are gathered and
 * never what is sent. The graph comes first: it says where a step sits in
 * the run, which the list cannot.
 */
const parametersView = ref<'graph' | 'list'>('graph')

/**
 * One step's parameter panel, written once and rendered in whichever view is
 * shown: the accordion's body, or the graph's detail panel. Two copies of it
 * would be two places a step could say it cannot be edited, and drift.
 */
const [DefineStepParameters, StepParameters] = createReusableTemplate<{ stepId: string }>()

// Without its row the form knows neither the workflow's Galaxy id nor the
// revision, so the description below is never asked for (#326): a failed
// read is a workflow that could not be read, said and refused as one.
const {
  data: dbWorkflow,
  error: workflowRowError,
  isLoading: readingWorkflowRow,
  refetch: refetchWorkflowRow,
} = useQuery(() => workflowByIdQuery({ id: toValue(workflowId), supabase }))

// A copy whose analysis could not be read would be a fresh start in
// disguise (#326): the workflow's saved parameters and no name. Its failure
// is said, and refuses the start, until a retry reads it.
const {
  data: dbAnalysis,
  error: copiedAnalysisError,
  isLoading: readingCopiedAnalysis,
  refetch: refetchCopiedAnalysis,
} = useQuery(() => {
  const analysisIdVal = toValue(analysisId)
  return {
    ...analysisByIdWithJobsQuery({ id: analysisIdVal!, supabase }),
    enabled: !!analysisIdVal,
  }
})

// A list that could not be read is said beside the pickers (#326), and
// refuses nothing: an empty required input is refused by the schema, and a
// workflow with no dataset inputs never needs the list.
const {
  data: datasets,
  error: datasetsError,
  isLoading: readingDatasets,
  refetch: refetchDatasets,
} = useQuery(() => analysesOutputsViewQuery({ supabase }))

watch(datasetsError, (failure) => {
  if (failure) {
    log.warn({
      action: 'datasets:list_failed',
      tag: 'InvokeForm',
      error: String(failure),
    })
  }
})

const workflowGalaxyId = computed(() => {
  const dbWorkflowVal = toValue(dbWorkflow)
  return dbWorkflowVal?.galaxy_id
})
// The revision the row is pinned to, which is the one the server starts
// (#48). Asked for by name so the inputs shown are the inputs that will run;
// Galaxy's latest revision, which the proxy describes when asked for none,
// moves with every save in its editor.
const workflowRevision = computed(() => toValue(dbWorkflow)?.revision)

// One request for the revision and every tool it pins (#87), shared through
// Pinia Colada with anything else reading the same revision. It replaced
// `useGalaxyWorkflow` + `useGalaxyTool`, which fetched 1+N times per mount
// over raw `$fetch` and so deduplicated nothing.
const {
  workflowSteps,
  stepToTool,
  workflowInputs,
  workflowParameters,
  workflowToolSteps,
  workflowParametersModel,
  toolsObj,
  toolInputParameters,
  blockingTools,
  unavailableByStep,
  unconnectedInputsByStep,
  isLoading: describingWorkflow,
  retry: retryDescription,
  error: describeError,
} = useGalaxyWorkflowDescription(workflowGalaxyId, workflowRevision)

/**
 * A read that failed with nothing in hand, and so left the form without
 * what it reads: once read, a refetch that fails keeps the earlier answer
 * beside its error, and the form still has what it needs. The analysis page
 * invalidates the copy's entry on every realtime change while the analysis
 * runs, so that is not a rare case (#326 review).
 */
function unreadFailure<T>(error: Ref<Error | null>, data: Ref<T | undefined>) {
  return computed(() => toValue(data) === undefined ? toValue(error) : null)
}

const workflowRowUnread = unreadFailure(workflowRowError, dbWorkflow)
const copiedAnalysisUnread = unreadFailure(copiedAnalysisError, dbAnalysis)
const datasetsUnread = unreadFailure(datasetsError, datasets)

/**
 * Whether this form copies an analysis it does not hold yet, on its way or
 * failed. Until it arrives the form holds no name and the workflow's saved
 * values, so a start sent then would be a fresh one, not the copy (#326).
 */
const copyNotRead = computed(() => toValue(analysisId) !== undefined && toValue(dbAnalysis) === undefined)

/**
 * Why the workflow could not be read, if it could not: its row first, since
 * without the row there is no description to ask for.
 */
const workflowReadError = computed(() => toValue(workflowRowUnread) ?? toValue(describeError))

/** The one retry the alert offers: the read that failed, which brings the description after it. */
function retryWorkflowRead() {
  if (toValue(workflowRowUnread)) {
    refetchWorkflowRow().catch(() => {})
    return
  }
  retryDescription()
}

// The description logs its own failure; the row's is this form's to trace
// (LOGGING-SPEC §3).
watch(workflowRowError, (failure) => {
  if (failure) {
    log.warn({
      action: 'workflow:row_failed',
      tag: 'InvokeForm',
      workflowId: toValue(workflowId),
      error: String(failure),
    })
  }
})

// The Galaxy this form submits to, for the release it runs (#105). Until it
// answers, and if it never does, nothing is refused on the release's account.
const { data: galaxyInstance, error: galaxyInstanceError } = useQuery(() => galaxyInstanceQuery({ requestFetch }))

// Not reaching it opens the gate for good, which on 24.2 and later lets
// through a submission Galaxy will refuse after the upload, so it leaves a
// trace (LOGGING-SPEC §3), as a description that never arrives does.
watch(galaxyInstanceError, (failure) => {
  if (failure) {
    log.warn({
      action: 'galaxy:instance_failed',
      tag: 'InvokeForm',
      error: String(failure),
    })
  }
})

watch(copiedAnalysisError, (failure) => {
  if (failure) {
    log.warn({
      action: 'analysis:copy_failed',
      tag: 'InvokeForm',
      analysisId: toValue(analysisId),
      error: String(failure),
    })
  }
})

/**
 * Rebuilt whenever the workflow arrives, because what it declares is what
 * there is to validate: one entry per input, so `required` on those fields is
 * something `UForm` can act on rather than a marker beside a field it never
 * sees. The rules themselves, the name's and the datamap's, are nuxt-galaxy's
 * (#163).
 */
const schema = computed(() => startAnalysisSchema<UploadedDatasetDb>(toValue(workflowInputs), toValue(workflowParameters)))

type Schema = z.output<typeof schema.value>

/**
 * `analysisName` is absent until the reader types one. `inputs` is always
 * there, with an absent key for an input nobody has chosen yet: `UForm`
 * validates the object handed to it as `:state`, so a selection kept
 * anywhere else is a selection it cannot refuse (#39). Each Workflow
 * parameter's value is kept here for the same reason (#324), as its widget
 * writes it; the schema turns them into what `parameters` carries.
 */
type FormState = Partial<Pick<Schema, 'analysisName'>> & Pick<Schema, 'inputs'> & {
  workflowParameters: Record<string, StartAnalysisWorkflowParameterValue>
}

const state = reactive<FormState>({
  analysisName: undefined,
  inputs: {},
  workflowParameters: {},
})

/**
 * The name a `UFormField` has to carry for the error zod reports at
 * `inputs.<stepId>` to render against it. `UFormField` matches an error by
 * comparing its `name` to the joined issue path, so the two silently
 * disagreeing renders the error nowhere — which is what `input.uuid` did
 * here, one field over from the name #36 repaired.
 */
function inputFieldName(stepId: string) {
  return `inputs.${stepId}`
}

const workflowStepsItems = computed<AccordionItem[] | undefined>(() => {
  const workflowStepsVal = toValue(workflowToolSteps)
  return Object.entries(workflowStepsVal)
    .map(([stepId, step]) => ({ value: stepId, label: toolDisplayName(step.tool_id) }))
})

const workflowStepsToolInfo = computed(() => {
  const toolsVal = toValue(toolsObj)
  const stepToToolVal = toValue(stepToTool)
  const wfStepsToolInfo: {
    [stepId: string]: {
      name: string
      version: string
      description: string
    }
  } = {}
  for (const [stepId, step] of Object.entries(toValue(workflowToolSteps))) {
    wfStepsToolInfo[stepId] = {
      name: toolDisplayName(step.tool_id),
      version: step.tool_version,
      // `stepToTool` names the *pin*, which is what the definitions are
      // keyed by: by bare id a step running one of two pinned versions of a
      // tool read the other one's description (#100).
      description: toolsVal[stepToToolVal[stepId] ?? '']?.description ?? '',
    }
  }
  return wfStepsToolInfo
})

const galaxyWorkflowStepProps = computed(
  () => {
    const workflowStepsItemsVal = toValue(workflowStepsItems)
    const workflowStepsVal = toValue(workflowSteps)
    const toolInputParametersVal = toValue(toolInputParameters)
    const workflowParametersModelVal = toValue(invokeWorkflowParameterModel)
    let props: Record<string, Omit<WorkflowStepProps, 'variant'>> | undefined

    // One record for the whole workflow, built once outside the loop. Written
    // inside it, as #83 had it, every pass threw away the step before and
    // only the last one kept an entry: a workflow of two or more tool steps
    // offered parameters for exactly one of them, and the panels for the rest
    // rendered empty with nothing on screen to say why.
    //
    // `undefined` still means "there is no workflow to describe yet", which
    // is what the guard below decides; `{}` means the workflow is known and
    // declares no tool step. Nothing can tell the two apart today — the
    // template's only read is `galaxyWorkflowStepProps?.[stepId]` — but
    // keeping the distinction costs nothing and leaves the loading state
    // legible to the consolidation this derivation is headed for.
    if (workflowStepsItemsVal) {
      const stepToToolVal = toValue(stepToTool)
      props = {}
      for (const item of workflowStepsItemsVal) {
        const { value: stepId } = item
        if (stepId) {
          const workflowStep = workflowStepsVal[stepId]
          // The tool **this step** pins, `<toolId>@<version>`, never its bare
          // id: a workflow may run the same tool at two versions, and by id
          // alone one of the two steps was offered the other's parameter list
          // bound to its own saved values (#100).
          const pinnedTool = stepToToolVal[stepId]
          if (workflowStep && pinnedTool !== undefined) {
            props[stepId] = {
              workflowStep,
              toolParameters: toolInputParametersVal[pinnedTool],
              workflowParametersModel: workflowParametersModelVal[stepId],
            }
          }
        }
      }
    }
    return props
  },
)

/**
 * Where `login.vue` sends the reader once they are back in: it navigates to
 * whatever this cookie holds and falls back to the default page. Leaving it
 * unset would drop them somewhere other than the workflow they were starting,
 * which is most of what showing the refusal in place was meant to avoid.
 */
function rememberThisPage() {
  redirectInfo.path.value = route.fullPath
}

/**
 * The steps to name above Run, each with the tool that runs it (#97).
 *
 * The per-step alert alone would not satisfy "mark it before submit": the
 * accordion is collapsed until a reader opens it, so a step nobody expands is
 * a step nobody is warned about. This is the summary that is on screen without
 * being asked for — the same two places Q22 marks an unavailable tool, and for
 * the same reason.
 *
 * `refuses` is whether Galaxy would refuse the invocation on this step's
 * account (#105). Such a step disables Run as `blockingTools` does, and is
 * named in a refusal of its own above Run rather than among the steps whose
 * unconnected inputs do not stop the analysis.
 */
const stepsWithUnconnectedInputs = computed(() => {
  const toolInfo = toValue(workflowStepsToolInfo)
  const release = toValue(galaxyInstance)?.version_major
  return Object.entries(toValue(unconnectedInputsByStep)).map(([stepId, inputs]) => ({
    stepId,
    toolName: toolInfo[stepId]?.name ?? stepId,
    description: describeUnconnectedDatasetInputs(inputs),
    refuses: unconnectedInputsRefuseInvocation(inputs, release),
  }))
})

const stepsRefusingUnconnectedInputs = computed(() => toValue(stepsWithUnconnectedInputs).filter(step => step.refuses))
const stepsWarnedForUnconnectedInputs = computed(() => toValue(stepsWithUnconnectedInputs).filter(step => !step.refuses))

/**
 * Everything that refuses the submission before it is sent, in one place, so
 * that Run's disabled state and the refusal in `runAnalysis` — the one that
 * holds when Enter submits past a disabled button — cannot disagree.
 *
 * A copy not read yet refuses here rather than in nuxt-galaxy's gate
 * (#326): what a copy is seeded from is this form's business. Unlike a
 * description, a copy still on its way refuses too: it is one row, Run says
 * it is busy meanwhile, and what it would send is not the copy asked for.
 */
const submissionRefused = computed(() => startAnalysisRefused({
  blockingTools: toValue(blockingTools),
  unconnectedInputsByStep: toValue(unconnectedInputsByStep),
  galaxyRelease: toValue(galaxyInstance)?.version_major,
  descriptionFailed: Boolean(toValue(workflowReadError)),
}) || toValue(copyNotRead))

/**
 * What the graph marks: only what would refuse the submission (Q10), by the
 * same verdicts Run is disabled by. Whatever else the form warns about is
 * named in the alerts above Run and in the step's own panel, not on a node.
 */
const graphMarks = computed(() => startMarks({
  blockingTools: toValue(blockingTools),
  unavailableByStep: toValue(unavailableByStep),
  unconnectedInputsByStep: toValue(unconnectedInputsByStep),
  galaxyRelease: toValue(galaxyInstance)?.version_major,
  inputs: toValue(workflowInputs),
  chosenInputs: state.inputs,
  workflowParameters: toValue(workflowParameters),
  workflowParameterValues: state.workflowParameters,
}))

const hasSteps = computed(() => Object.keys(toValue(workflowSteps)).length > 0)

/**
 * The same sentence, by step, so the panel and the summary cannot word one
 * step's mark two ways — and the same verdict, so the panel colours it as the
 * summary does.
 */
const unconnectedInputsMark = computed(() => Object.fromEntries(
  toValue(stepsWithUnconnectedInputs).map(step => [step.stepId, step]),
))

/**
 * What the editable parameter model is *of*: the analysis being copied, and
 * the set of steps the revision declares.
 *
 * The seeding below is keyed on this rather than on the model object,
 * because the model is rebuilt whenever the description is — and the Retry
 * beside an unavailable step refetches it on purpose. Re-seeding then would
 * throw away everything the reader had typed, with nothing on screen to say
 * so. A pinned revision is immutable, so the same steps mean the same saved
 * values and there is nothing new to seed from.
 */
const parameterModelSource = computed(() => [
  toValue(analysisId) ?? 'none',
  toValue(dbAnalysis) ? 'loaded' : 'pending',
  Object.keys(toValue(workflowParametersModel)).join(','),
  Object.keys(toValue(workflowParameters)).join(','),
].join('|'))

/**
 * What each Workflow parameter's field opens with (#324): the value a copied
 * analysis was given, else the default its author saved, else nothing. A
 * required boolean with neither opens off, which is what its switch shows:
 * a switch has no "no value" to show, and refusing one that reads off would
 * be refusing what the reader sees as a value. An optional one stays without
 * a value until it is touched, so it is left out as an empty optional is.
 */
function seededWorkflowParameters(copied: Record<string, Record<string, unknown>> | undefined) {
  return Object.fromEntries(Object.entries(toValue(workflowParameters)).map(([stepId, parameter]) => {
    const fromCopy = copied?.[stepId]?.input as StartAnalysisWorkflowParameterValue
    const requiredBoolean = parameter.type === 'boolean' && !parameter.optional
    return [stepId, fromCopy ?? parameter.default ?? (requiredBoolean ? false : undefined)]
  }))
}

watch(parameterModelSource, () => {
  // Named rather than `Record<string, any>`: `datamap` is a nullable `Json`
  // column, and only a type that says so makes the `?? {}` below something
  // the compiler enforces instead of something a comment promises.
  const dbAnalysisVal = toValue(dbAnalysis) as {
    name: string
    parameters: EncodedGalaxyWorkflowParameter
    datamap: Record<string, UploadedDatasetDb> | null
  } | null | undefined

  if (props.analysisId && dbAnalysisVal) {
    state.analysisName = `Copy of ${dbAnalysisVal.name}`
    const { decodedParameters } = useGalaxyDecodeParameters(
      dbAnalysisVal.parameters,
    )
    invokeWorkflowParameterModel.value = decodedParameters.value
    state.workflowParameters = seededWorkflowParameters(decodedParameters.value as Record<string, Record<string, unknown>>)
    // A stored analysis whose datamap no longer covers every input the
    // workflow declares re-runs as a field error on the ones it misses,
    // rather than as a submission with a gap in it. Copied rather than
    // shared: the picker writes into this object, and the original belongs to
    // the query cache. Dropping the `?? {}` is a type error, not a silent
    // regression.
    state.inputs = { ...dbAnalysisVal.datamap ?? {} }
  }
  else {
    invokeWorkflowParameterModel.value = workflowParametersModel.value
    state.workflowParameters = seededWorkflowParameters(undefined)
  }
}, { immediate: true })

/**
 * `UForm` hands the submit event the schema's *output*, so the name arrives
 * already validated as a non-empty string and the datamap already carries a
 * selection for every input the workflow declares. Reading both from
 * `event.data` rather than from `state` is what stops an empty name being a
 * falsy value this function has to guard against: there is no branch left to
 * fall through, because there is no `undefined` to fall through on.
 *
 * It also decides what the datamap may contain: the schema names the inputs
 * this workflow declares, and keeps nothing else, so a selection stored
 * against a step the workflow has since dropped is not sent. The form asks
 * for exactly what it showed.
 */
async function runAnalysis(event: FormSubmitEvent<Schema>) {
  // Cleared even when the gate below refuses, so a refusal still on screen
  // from an earlier attempt is never read as this one's answer. A start that
  // is sent clears it as well.
  submitError.value = null
  // The refusal that does not depend on the button: Enter submits a form
  // whatever Run's disabled state. `startAnalysisRefused` says what refuses,
  // and why a description still in flight does not; the alerts above Run
  // have already named the reason.
  if (toValue(submissionRefused)) {
    return
  }
  // A Workflow parameter's value is the schema's to send (#324): the model
  // a copy was decoded into may still hold the one it was first given, which
  // a reader who cleared it does not want sent again.
  const workflowParameterSteps = new Set(Object.keys(toValue(workflowParameters)))
  const toolParameters = Object.fromEntries(
    Object.entries(toValue(invokeWorkflowParameterModel)).filter(([stepId]) => !workflowParameterSteps.has(stepId)),
  )
  const created = await startAnalysis({
    name: event.data.analysisName,
    datamap: event.data.inputs,
    parameters: { ...toolParameters, ...event.data.workflowParameters },
    workflowId: props.workflowId,
  })
  // Refused, or answered with no analysis: either way already described.
  if (!created) {
    return
  }
  // Every list of analyses nests under `list()`, the sidebar's included.
  // Invalidate, never refresh (`packages/ui/AGENTS.md`, #80).
  queryCache.invalidateQueries({ key: SUPABASE_ANALYSES_QUERY_KEYS.list() }).catch(() => {})
  router.push(`/analyses/${created.id}`)
}
</script>

<template>
  <DefineStepParameters v-slot="{ stepId }">
    <!--
      A step whose tool could not be read is un-editable and says so, rather
      than rendering an empty panel that looks like a tool with no parameters
      (#96). The retry is the only way back: the description is cached
      without expiry, so a tool installed since, or a Galaxy that has come
      back, is picked up when the reader asks for it.
    -->
    <UAlert
      v-if="unavailableByStep[stepId]"
      :data-testid="`step-unavailable-${stepId}`"
      role="status"
      variant="subtle"
      color="warning"
      icon="i-lucide:unplug"
      title="This step cannot be edited"
      :description="describeUnavailableTool(unavailableByStep[stepId]!)"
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
    <template v-else-if="galaxyWorkflowStepProps?.[stepId]">
      <!--
        A data parameter nothing feeds (#97). A warning where Galaxy starts
        the analysis anyway, and coloured as the refusal it is where Galaxy
        would refuse it (#105) — the summary above Run says which. There is
        no field to offer either way: a data parameter is fed by a
        connection, by one of the workflow's own input steps or by a default
        the workflow gives it, never by a widget on this panel, which is why
        it is a mark and not a picker.
      -->
      <UAlert
        v-if="unconnectedInputsMark[stepId]"
        :data-testid="`step-unconnected-${stepId}`"
        role="status"
        variant="subtle"
        :color="unconnectedInputsMark[stepId]?.refuses ? 'error' : 'warning'"
        icon="i-lucide:unlink"
        title="An input of this step is not connected"
        :description="unconnectedInputsMark[stepId]?.description"
      />
      <GalaxyWorkflowStep
        v-bind="galaxyWorkflowStepProps[stepId]" variant="form"
      />
    </template>
  </DefineStepParameters>
  <NuxtErrorBoundary>
    <UForm :schema="schema" :state="state" @submit.prevent="runAnalysis">
      <UFormField label="Name of the analysis" name="analysisName" required>
        <UInput
          v-model="state.analysisName" type="text" name="name" placeholder="Enter the name of the analysis"
          class="w-full"
        />
      </UFormField>
      <!--
        Gated on what the workflow declares, not on the list of datasets
        having arrived: these fields are where the errors for those inputs
        render, so hiding them until the list loads — or for ever, if the
        query for it fails — would leave Run doing nothing the reader can
        see, which is the shape both #36 and #39 are about. An empty picker
        is the honest state while the list is on its way.
      -->
      <div v-if="Object.keys(workflowInputs).length > 0" class="mt-5" data-testid="workflow-inputs">
        <h3 class="font-bold text-lg ">
          <template v-if="Object.values(workflowInputs).length > 1">
            Select workflow inputs
          </template>
          <template v-else>
            Select workflow input
          </template>
        </h3>

        <!--
          An empty picker reads as "you have no datasets" (#326): when the
          list could not be read, the pickers say so, with the way back.
        -->
        <UAlert
          v-if="datasetsUnread"
          data-testid="datasets-error"
          role="alert"
          variant="subtle"
          color="warning"
          icon="i-lucide:alert-triangle"
          title="Your datasets could not be read"
          :description="datasetsUnread.message"
          class="my-2"
        >
          <template #actions>
            <UButton
              data-testid="retry-datasets"
              size="xs"
              color="warning"
              variant="outline"
              :loading="readingDatasets"
              @click="refetchDatasets().catch(() => {})"
            >
              Retry
            </UButton>
          </template>
        </UAlert>

        <!--
          An optional input (#325) says so beside its label, as an optional
          parameter does, and its choice can be cleared: the workflow runs
          without it, and the schema leaves it out of the datamap.
        -->
        <UFormField
          v-for="(input, stepId) in workflowInputs" :key="stepId" :label="input.label" :required="!input.optional"
          :hint="input.optional ? 'Optional' : undefined"
          :name="inputFieldName(stepId)" :data-testid="`workflow-input-${stepId}`"
        >
          <USelectMenu
            v-model="state.inputs[stepId]" :clear="input.optional" :search-input="{
              placeholder: 'Filter...',
              icon: 'i-lucide-search',
            }" icon="i-material-symbols:dataset"
            :items="datasets ?? []" label-key="dataset_name" class="w-full" :name="inputFieldName(stepId)"
          />
        </UFormField>
      </div>

      <!--
        A value for each Workflow parameter (#324), beside the inputs: like
        them it is the workflow's own, not a step's, and its error renders on
        its field here whichever view the steps are shown in.
      -->
      <div v-if="Object.keys(workflowParameters).length > 0" class="mt-5 flex flex-col gap-2" data-testid="workflow-parameters">
        <h3 class="font-bold text-lg">
          Workflow parameters
        </h3>
        <GalaxyWorkflowParameterField
          v-for="(parameter, stepId) in workflowParameters" :key="stepId"
          v-model="state.workflowParameters[stepId]" :step-id="String(stepId)" :parameter="parameter"
        />
      </div>

      <USeparator icon="i-lucide:workflow" class="mt-5 mb-3" />
      <div class="flex items-center justify-between gap-2 mb-2">
        <h3 class="font-bold text-lg">
          Step parameters
        </h3>
        <UFieldGroup size="xs">
          <UButton
            icon="i-lucide:workflow"
            :variant="parametersView === 'graph' ? 'solid' : 'outline'"
            color="neutral"
            :aria-pressed="parametersView === 'graph'"
            data-testid="parameters-view-graph"
            @click="parametersView = 'graph'"
          >
            Graph
          </UButton>
          <UButton
            icon="i-lucide:list"
            :variant="parametersView === 'list' ? 'solid' : 'outline'"
            color="neutral"
            :aria-pressed="parametersView === 'list'"
            data-testid="parameters-view-list"
            @click="parametersView = 'list'"
          >
            List
          </UButton>
        </UFieldGroup>
      </div>
      <div v-if="parametersView === 'list' && workflowStepsToolInfo">
        <UAccordion
          :items="workflowStepsItems" :ui="{
            header:
              'hover:bg-elevated px-2 rounded-[calc(var(--ui-radius))]',

          }"
        >
          <template #default="{ item: { value: stepId } }">
            <div
              v-if="stepId !== undefined"
              class="grid grid-flow-col auto-cols-auto items-center justify-between w-full gap-5 break-words"
            >
              <div class="grid grid-flow-row auto-rows-auto break-words">
                <div class="font-bold text-info grow break-all">
                  {{ workflowStepsToolInfo[stepId]?.name }}
                </div>
                <div class="font-medium text-sm opacity-60 grow break-words">
                  {{ workflowStepsToolInfo[stepId]?.description }}
                </div>
              </div>
              <div>
                <VersionBadge :version="workflowStepsToolInfo[stepId]?.version" />
              </div>
            </div>
          </template>
          <template #body="{ item: { value: stepId } }">
            <div class="p-2">
              <div class="ring ring-default rounded-[calc(var(--ui-radius)*2)]">
                <StepParameters v-if="stepId !== undefined" :step-id="stepId" />
              </div>
            </div>
          </template>
        </UAccordion>
        <USeparator class="mt-5 mb-3" />
      </div>

      <!--
        The same steps on the graph (#91): the canvas that follows an
        analysis, handed the marks that would refuse this submission rather
        than a running analysis's (Q2', Q10), with the selected step's
        parameters in the step details — under the graph below a 1024 px
        container, beside it from that width (#333).
      -->
      <div v-if="parametersView === 'graph' && hasSteps" class="mb-3">
        <GalaxyWorkflowGraphView :steps="workflowSteps" :marks="graphMarks">
          <template #detail="{ selection, openSubworkflow }">
            <div class="flex flex-col gap-4">
              <GalaxyWorkflowGraphStepDetails :selection="selection" @open="openSubworkflow" />
              <!--
                Only a step of the workflow itself is given anything to fill.
                A step inside a subworkflow takes no value from this form, in
                the list or here.
              -->
              <template v-if="selection && selection.path.length === 0">
                <template v-if="workflowInputs[selection.stepId]">
                  <USeparator label="Dataset" />
                  <!--
                    Chosen above, with the other inputs, where the form
                    renders an input's error: a second picker here would be a
                    second field for one value, and an input nobody selects on
                    the canvas would have nowhere to show it was left out.
                  -->
                  <p class="text-sm" data-testid="graph-input-dataset">
                    <template v-if="state.inputs[selection.stepId]">
                      {{ state.inputs[selection.stepId]?.dataset_name }}
                    </template>
                    <template v-else-if="workflowInputs[selection.stepId]?.optional">
                      No dataset chosen. The workflow runs without one; choose one under {{ workflowInputs[selection.stepId]?.label }}, above, to give it one.
                    </template>
                    <template v-else>
                      No dataset chosen yet. Choose one under {{ workflowInputs[selection.stepId]?.label }}, above.
                    </template>
                  </p>
                </template>
                <template v-else-if="workflowParameters[selection.stepId]">
                  <USeparator label="Value" />
                  <!--
                    The same value as the field above (#324), edited in
                    either: a reader filling the workflow in on the canvas
                    gives it here.
                  -->
                  <GalaxyWorkflowParameterField
                    v-model="state.workflowParameters[selection.stepId]" :step-id="selection.stepId"
                    :parameter="workflowParameters[selection.stepId]!"
                  />
                </template>
                <template v-else-if="workflowToolSteps[selection.stepId]">
                  <USeparator label="Parameters" />
                  <StepParameters :step-id="selection.stepId" />
                </template>
              </template>
            </div>
          </template>
        </GalaxyWorkflowGraphView>
      </div>

      <UAlert
        v-if="submitError"
        role="alert"
        variant="subtle"
        color="error"
        icon="i-lucide:alert-octagon"
        :title="submitError.title"
        :description="submitError.description"
        class="mb-3"
      >
        <template v-if="submitError.signIn" #actions>
          <UButton
            data-testid="start-analysis-failure-sign-in"
            color="error"
            variant="outline"
            size="xs"
            to="/login"
            @click="rememberThisPage"
          >
            Sign in
          </UButton>
        </template>
      </UAlert>
      <!--
        A description that never arrived leaves the form with no inputs and
        no steps, which is indistinguishable from a workflow that declares
        none — so it says so, and offers the only way back. The retry beside
        an unavailable step cannot serve here: there are no steps to render
        it in. A row that could not be read is said here too (#326): without
        it there is no description to ask for.
      -->
      <UAlert
        v-if="workflowReadError"
        data-testid="workflow-description-error"
        role="alert"
        variant="subtle"
        color="error"
        icon="i-lucide:alert-octagon"
        title="This workflow could not be read"
        :description="workflowReadError.message"
        class="mb-3"
      >
        <template #actions>
          <UButton
            data-testid="retry-workflow-description"
            size="xs"
            color="error"
            variant="outline"
            :loading="readingWorkflowRow || describingWorkflow"
            @click="retryWorkflowRead()"
          >
            Retry
          </UButton>
        </template>
      </UAlert>
      <!--
        The analysis this form copies, when it could not be read (#326). The
        form would otherwise start the workflow afresh under an empty name,
        with nothing on screen to say the copy never arrived.
      -->
      <UAlert
        v-if="copiedAnalysisUnread"
        data-testid="copied-analysis-error"
        role="alert"
        variant="subtle"
        color="error"
        icon="i-lucide:alert-octagon"
        title="The analysis to copy could not be read"
        :description="copiedAnalysisUnread.message"
        class="mb-3"
      >
        <template #actions>
          <UButton
            data-testid="retry-copied-analysis"
            size="xs"
            color="error"
            variant="outline"
            :loading="readingCopiedAnalysis"
            @click="refetchCopiedAnalysis().catch(() => {})"
          >
            Retry
          </UButton>
        </template>
      </UAlert>
      <!--
        Marked before submit, and only what would refuse it (Q10): Galaxy
        will not run a revision whose tools are not installed at the versions
        it pins, so this analysis cannot start until they are. A tool merely
        unreachable is not here — Galaxy may be well again by the time the
        reader submits, and the values that will be sent come from the
        workflow's saved parameters rather than from the tool definition.
      -->
      <UAlert
        v-if="blockingTools.length > 0"
        data-testid="blocking-tools"
        role="alert"
        variant="subtle"
        color="error"
        icon="i-lucide:alert-octagon"
        title="This version cannot be run"
        class="mb-3"
      >
        <template #description>
          <ul class="list-disc ps-5">
            <li v-for="tool in blockingTools" :key="`${tool.toolId}@${tool.toolVersion}`">
              {{ describeUnavailableTool(tool) }}
            </li>
          </ul>
        </template>
      </UAlert>
      <!--
        A required dataset input nothing feeds, on a Galaxy that refuses the
        invocation for it: 24.2 and later (#105). Refused here for the reason
        the tools above are, before the datasets have been uploaded rather
        than by Galaxy after. Each step is named here or in the warning
        below, never both.
      -->
      <UAlert
        v-if="stepsRefusingUnconnectedInputs.length > 0"
        data-testid="blocking-unconnected-inputs"
        role="alert"
        variant="subtle"
        color="error"
        icon="i-lucide:unlink"
        title="Some steps cannot run without an input that is not connected"
        class="mb-3"
      >
        <template #description>
          <ul class="list-disc ps-5">
            <li v-for="step in stepsRefusingUnconnectedInputs" :key="step.stepId">
              <span class="font-medium">{{ step.toolName }}</span>: {{ step.description }}
            </li>
          </ul>
        </template>
      </UAlert>
      <!--
        Marked before submit and not blocking (#97): Galaxy accepts an
        invocation whose data parameter nothing feeds when the parameter is
        optional, or on a release before 24.2, so Run stays enabled and this
        says what the analysis will do. A release the form has not learnt
        lands here too. Named here as well as in the step panel because the
        accordion is collapsed until a reader opens it, and a warning only
        visible behind a click is not a warning given before submit.
      -->
      <UAlert
        v-if="stepsWarnedForUnconnectedInputs.length > 0"
        data-testid="unconnected-inputs"
        role="status"
        variant="subtle"
        color="warning"
        icon="i-lucide:unlink"
        title="Some steps have an input that is not connected"
        class="mb-3"
      >
        <template #description>
          <ul class="list-disc ps-5">
            <li v-for="step in stepsWarnedForUnconnectedInputs" :key="step.stepId">
              <span class="font-medium">{{ step.toolName }}</span>: {{ step.description }}
            </li>
          </ul>
        </template>
      </UAlert>
      <UButton
        type="submit"
        :loading="startingAnalysis || (copyNotRead && !copiedAnalysisUnread)"
        :disabled="submissionRefused"
      >
        Run
      </UButton>
    </UForm>
    <template #error="{ error }">
      <pre>{{ error }}</pre>
    </template>
  </NuxtErrorBoundary>
</template>
