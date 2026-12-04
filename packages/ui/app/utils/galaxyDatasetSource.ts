import type { DatasetRow } from 'nuxt-galaxy'
import type { SummaryTableColumnType, SummaryTableFormat, SummaryTableSource } from '../types/summaryTable'

/** The bucket the sync stores a Galaxy dataset's copy in. */
const DATASETS_BUCKET = 'analysis_files'

/** The part of a dataset's `galaxy_metadata` read here, as the sync stores it. */
interface DatasetMetadata {
  extension?: string
  column_types?: string[]
  column_names?: string[]
}

/**
 * The summary-table source of a Galaxy dataset of the analysis (#278): its
 * stored copy, read in the format its extension names, with its columns laid
 * out as Galaxy recorded them.
 *
 * - `csv` and `parquet` are read as such; every other extension is one of
 *   Galaxy's tab-separated formats (`tabular`, `tsv`, `bed`, `interval`, …).
 * - A column's type comes from Galaxy's `column_types`: `int` is read as
 *   whole numbers, `float` as decimal numbers, anything else as text. A
 *   column Galaxy gave no type is text.
 * - A column's title comes from Galaxy's `column_names`, else from the file
 *   itself, else it is `c1`, `c2`, … (see `SummaryTableLayout`).
 * - A `csv` or `tsv` dataset Galaxy found column names for has a header row:
 *   its first line that is not a comment (`BaseCSV.set_meta`). Galaxy reads
 *   the names off the file's first line, so names that start with `#` were
 *   read off a comment, and the header row titles the columns instead.
 * - A line starting with `#`, or a blank line, is a comment wherever it is,
 *   and is never a row.
 *
 * Galaxy sends `[]` for a tabular dataset with no types or names set, which
 * reads as none. A Parquet file carries its own schema, so it gets no layout.
 */
export function galaxyDatasetSource(dataset: DatasetRow): SummaryTableSource {
  if (!dataset.storage_path)
    throw new Error(`Dataset ${dataset.dataset_name} has no stored copy to read`)
  const metadata = (dataset.galaxy_metadata ?? {}) as DatasetMetadata
  const format = formatOf(metadata.extension)
  const names = metadata.column_names ?? []
  const titles = names.length && !names[0]!.startsWith('#') ? names : undefined
  const source: SummaryTableSource = { bucket: DATASETS_BUCKET, path: dataset.storage_path, format }
  if (format === 'parquet')
    return source
  return {
    ...source,
    layout: {
      titles,
      headerRow: names.length > 0 && (metadata.extension === 'csv' || metadata.extension === 'tsv'),
      types: metadata.column_types?.length ? metadata.column_types.map(typeOf) : undefined,
    },
  }
}

function formatOf(extension: string | undefined): SummaryTableFormat {
  if (extension === 'csv' || extension === 'parquet')
    return extension
  return 'tsv'
}

function typeOf(galaxyType: string): SummaryTableColumnType {
  if (galaxyType === 'int')
    return 'integer'
  if (galaxyType === 'float')
    return 'decimal'
  return 'text'
}
