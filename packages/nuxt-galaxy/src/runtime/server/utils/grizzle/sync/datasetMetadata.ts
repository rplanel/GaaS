import type * as bt from 'blendtype'
import type { GalaxyDatasetMetadata } from '../../../db/schema/galaxy/datasets'

/**
 * A dataset row's `galaxy_metadata`, from the dataset Galaxy answered: the
 * one place it is built, for the output sync, the input sync and the start's
 * record of each input alike (#291).
 *
 * Column types and column names are stored as Galaxy sent them: absent
 * stays absent, and `[]`, which Galaxy sends for a tabular dataset with
 * nothing set, is kept (R1 of the !279 first review). An empty blurb or peek
 * is left out.
 */
export function galaxyMetadataOf(dataset: bt.GalaxyDataset) {
  // `satisfies`, not a return type: Supabase's `Json` takes an object type
  // with no index signature only when it is inferred, never the interface.
  return {
    extension: dataset.extension,
    data_lines: dataset.metadata_data_lines || 0,
    column_types: dataset.metadata_column_types,
    column_names: dataset.metadata_column_names,
    misc_blurb: dataset.misc_blurb || undefined,
    peek: dataset.peek || undefined,
  } satisfies GalaxyDatasetMetadata
}
