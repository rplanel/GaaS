<script lang="ts" setup>
import type { Sequence } from '#layers/@gaas/ui/app/types/sequenceBrowser'
import type { AnalysisInputWithDatasetAndTags, AnalysisOutputWithDatasetAndTags, ResultsViewProps } from '#nuxt-galaxy'
import type { Database } from 'nuxt-galaxy'
import type { Seq } from 'seqparse'
import { parseFile } from 'seqparse'
import { ref, watch } from 'vue'

// The props every results view receives (ADR 0003): the analysis arrives
// loaded, with its workflow, inputs and outputs, so nothing below has to
// query it before rendering.
const props = defineProps<ResultsViewProps>()

const workflow = computed(() => props.analysis.workflows)
const inputs = computed(() => props.analysis.analysis_inputs)
const outputs = computed(() => props.analysis.analysis_outputs)
// A tabular output is shown as a summary table, any other as its text.
const tables = computed(() => tableOutputs(outputs.value))
const textOutputs = computed(() => {
  const tableIds = new Set(tables.value.map(({ id }) => id))
  return outputs.value.filter(({ id }) => !tableIds.has(id))
})

// The one thing the prop cannot carry is the files themselves: they live in
// Storage and are downloaded here, in the browser, on top of the rows the
// prop already names. Only the inputs and the outputs shown as their text
// are: a summary table reads its own file, and refuses one too large to
// download.
const supabase = useSupabaseClient<Database>()

interface DatasetFile<T> {
  entry: T
  blob: Blob
}

async function downloadAll<T extends { datasets: { storage_path: string | null } }>(rows: T[]): Promise<DatasetFile<T>[]> {
  return Promise.all(rows
    .filter(({ datasets }) => !!datasets.storage_path)
    .map(async (entry) => {
      const { data, error } = await supabase.storage.from('analysis_files').download(entry.datasets.storage_path!)
      if (error)
        throw error
      return { entry, blob: data }
    }))
}

function filesKey(kind: string, rows: { datasets: { storage_path: string | null } }[]) {
  const paths = rows.map(({ datasets }) => datasets.storage_path ?? '')
  return [...SUPABASE_DATASETS_BLOB_QUERY_KEYS.byAnalysisId(props.analysisId), kind, { paths }]
}

const { data: inputFiles } = useQuery({
  key: () => filesKey('inputs', inputs.value),
  query: () => downloadAll(inputs.value),
})
const { data: textFiles } = useQuery({
  key: () => filesKey('text-outputs', textOutputs.value),
  query: () => downloadAll(textOutputs.value),
})

interface ParsedInput {
  entry: AnalysisInputWithDatasetAndTags
  sequences: Seq[]
  browserSequences: Sequence[]
}

const parsedInputs = ref<ParsedInput[]>([])

interface ParsedOutput {
  entry: AnalysisOutputWithDatasetAndTags
  text: string
}

const parsedOutputs = ref<ParsedOutput[]>([])

watch(
  textFiles,
  async (files) => {
    if (!files?.length) {
      parsedOutputs.value = []
      return
    }
    const results = await Promise.all(
      files.map(async (item) => {
        const text = await item.blob.text()
        return { entry: item.entry, text }
      }),
    )
    parsedOutputs.value = results
  },
  { immediate: true },
)

function transformToBrowserSequences(seqs: Seq[]): Sequence[] {
  let currentOffset = 0
  const padding = 10

  return seqs.map((seq, index): Sequence => {
    const start = currentOffset
    const length = seq.seq.length
    const end = start + length
    currentOffset = end + padding

    return {
      id: `seq-${index}`,
      name: seq.name || `Sequence ${index + 1}`,
      start,
      end,
      length,
      type: 'sequence',
      strand: 1,
    }
  })
}

watch(
  inputFiles,
  async (files) => {
    if (!files?.length) {
      parsedInputs.value = []
      return
    }
    const results = await Promise.all(
      files.map(async (item) => {
        const text = await item.blob.text()
        const fileName = item.entry.datasets.dataset_name || 'unknown.fasta'
        const sequences = parseFile(text, { fileName })
        const browserSequences = transformToBrowserSequences(sequences)
        return { entry: item.entry, sequences, browserSequences }
      }),
    )
    parsedInputs.value = results
  },
  { immediate: true },
)
</script>

<template>
  <div>
    <h1 class="text-xl font-bold">
      {{ workflow.name }}
      <VersionBadge :version="workflow.version_key" />
    </h1>
    <p class="text-sm text-muted">
      {{ analysis.name }}: {{ inputs.length }} input{{ inputs.length === 1 ? '' : 's' }},
      {{ outputs.length }} output{{ outputs.length === 1 ? '' : 's' }}
    </p>

    <div v-if="inputs.length" class="mt-4">
      <h2 class="text-lg font-semibold">
        Inputs
      </h2>
      <ul class="text-sm text-muted">
        <li v-for="input in inputs" :key="input.id">
          {{ input.datasets.dataset_name }}
          <UBadge v-for="tag in input.tags" :key="tag.id" variant="subtle" size="xs" class="ms-1">
            {{ tag.label }}
          </UBadge>
        </li>
      </ul>
      <UCard v-for="(item, i) in parsedInputs" :key="`input-${i}`" variant="outline" class="my-4">
        <template #title>
          <h3 class="font-semibold mb-2">
            {{ item.entry.datasets.dataset_name }}
            ({{ item.sequences.length }} sequence{{ item.sequences.length > 1 ? 's' : '' }})
          </h3>
        </template>

        <UScrollArea class="h-96">
          <UCard v-for="(seq, j) in item.sequences" :key="`seq-${j}`" :title="seq.name" variant="subtle" class="m-2">
            <template #description>
              <p class="text-sm text-muted">
                {{ seq.seq.length }} bp | type : {{ seq.type }}
              </p>
            </template>
            <div class="space-y-1">
              <pre class="text-sm p-2 rounded overflow-x-auto">{{ seq.seq }}</pre>
            </div>
          </UCard>
        </UScrollArea>
      </UCard>
    </div>
    <div v-if="outputs.length" class="mt-4">
      <h2 class="text-lg font-semibold">
        Outputs
      </h2>
      <ul class="text-sm text-muted">
        <li v-for="output in outputs" :key="output.id">
          {{ output.datasets.dataset_name }}
          <UBadge v-for="tag in output.tags" :key="tag.id" variant="subtle" size="xs" class="ms-1">
            {{ tag.label }}
          </UBadge>
        </li>
      </ul>
      <UCard v-for="output in tables" :key="output.id" variant="outline" class="my-4">
        <template #title>
          <h3 class="font-semibold">
            {{ output.datasets.dataset_name }}
          </h3>
        </template>
        <SummaryTable :source="galaxyDatasetSource(output.datasets)" />
      </UCard>
      <UCard v-for="(item, i) in parsedOutputs" :key="`output-${i}`" variant="outline" class="my-4">
        <template #title>
          <h3 class="font-semibold">
            {{ item.entry.datasets.dataset_name }}
          </h3>
        </template>
        <UScrollArea class="h-64">
          <UCard variant="subtle" class="m-2">
            <pre class="text-sm p-2 rounded overflow-x-auto">{{ item.text }}</pre>
          </UCard>
        </UScrollArea>
      </UCard>
    </div>
  </div>
</template>
