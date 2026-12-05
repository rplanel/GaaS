import type { ResultsViewProps } from '#nuxt-galaxy'

type AnalysisOutput = ResultsViewProps['analysis']['analysis_outputs'][number]

/**
 * The outputs of an analysis a results view shows as summary tables (#284):
 * the ones a summary table reads (`isGalaxyTableDataset`) with a stored copy.
 */
export function tableOutputs(outputs: AnalysisOutput[]): AnalysisOutput[] {
  return outputs.filter(({ datasets }) => !!datasets.storage_path && isGalaxyTableDataset(datasets))
}
