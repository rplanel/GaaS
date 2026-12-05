import type { ResultsViewProps } from '#nuxt-galaxy'

type AnalysisOutput = ResultsViewProps['analysis']['analysis_outputs'][number]

/** Galaxy's tab-separated formats, and the two a summary table reads as such. */
const TABLE_EXTENSIONS = new Set(['tabular', 'tsv', 'csv', 'parquet', 'bed', 'interval'])

/** The outputs of an analysis a results view shows as summary tables (#284): the tabular ones with a stored copy. */
export function tableOutputs(outputs: AnalysisOutput[]): AnalysisOutput[] {
  return outputs.filter(({ datasets }) => {
    const { extension } = (datasets.galaxy_metadata ?? {}) as { extension?: string }
    return !!datasets.storage_path && !!extension && TABLE_EXTENSIONS.has(extension)
  })
}
