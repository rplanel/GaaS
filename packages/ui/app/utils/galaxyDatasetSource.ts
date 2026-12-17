import type { DatasetRow } from 'nuxt-galaxy'
import type { SummaryTableColumnType, SummaryTableFormat, SummaryTableLayout, SummaryTableSource } from '../types/summaryTable'

/** The bucket the sync stores a Galaxy dataset's copy in. */
const DATASETS_BUCKET = 'analysis_files'

/**
 * The Galaxy extensions a summary table reads: `csv`, `parquet`, and the
 * tab-separated formats `tabular`, `tsv`, `bed` and `interval`.
 */
const TABLE_EXTENSIONS: ReadonlySet<string> = new Set(['tabular', 'tsv', 'csv', 'parquet', 'bed', 'interval'])

/** The part of a dataset's `galaxy_metadata` read here, as the sync stores it. */
interface DatasetMetadata {
  extension?: string
  column_types?: string[]
  column_names?: string[]
}

/**
 * Whether a summary table reads a Galaxy dataset (#284): whether its
 * extension is `tabular`, `tsv`, `csv`, `parquet`, `bed` or `interval`.
 * Whether it has a stored copy to read is another question.
 */
export function isGalaxyTableDataset(dataset: DatasetRow): boolean {
  const { extension } = (dataset.galaxy_metadata ?? {}) as DatasetMetadata
  return !!extension && TABLE_EXTENSIONS.has(extension)
}

/**
 * The summary-table source of a Galaxy dataset of the analysis (#278): its
 * stored copy, read in the format its extension names, with its columns laid
 * out as Galaxy recorded them (see `SummaryTableLayout`). It throws for a
 * dataset with no stored copy, or one `isGalaxyTableDataset` refuses.
 *
 * - `csv` and `parquet` are read as such, and `tabular`, `tsv`, `bed` and
 *   `interval` as tab-separated.
 * - `csv` and `tsv` are read the way Galaxy's `BaseCSV.set_meta` reads them,
 *   cells possibly quoted, and the others the way `Tabular.set_meta` does,
 *   each line cut at every tab (`reading`).
 * - A column's type comes from Galaxy's `column_types`: `int` is read as
 *   whole numbers, `float` as decimal numbers, anything else as text. When
 *   Galaxy gave no types, every column is text. When it did not give one per
 *   column of the file, its types are wrong about the file (a `tsv` it typed
 *   off a comment line), so none is used: each column is typed from its
 *   cells, and the mismatch is logged (#295, `SummaryTableLayout.types`).
 * - Galaxy's `column_names` that are not one per column of the file title
 *   no column either (`SummaryTableLayout.titles`).
 * - A `csv` or `tsv` dataset Galaxy found column names for has a header row.
 *   Galaxy reads the names off the file's first line. When they do not start
 *   with `#`, that line is the header row and the names title the columns.
 *   When they do, the line was a comment, and the header row is found in the
 *   file (`headerRow: 'comment-or-first'`), which titles the columns: it is
 *   the last `#` line before the first line that is not a comment, its `#`
 *   taken off, when it has more than one field, however many that line has
 *   (a `#chrom` header, after `##` lines or not), or when it is the file's
 *   only `#` line and both have one field; else the first line that is not
 *   a comment (the MacSyFinder outputs, which start with
 *   `# macsyfinder 2.0` and more `#` lines of one field). A last `#` line
 *   that is a comment holding a comma in a `csv` (`# run date,2026-12-01`),
 *   or a tab in a `tsv`, is therefore taken for the header row, and the
 *   real header row is read as a row.
 * - A `tabular` dataset Galaxy found no column names for has a header row
 *   when its first line reads as one (`headerRow: 'detect'`, #355). Galaxy
 *   records no names for it and, when the file's first line is not a
 *   comment, takes that line for a header and types the columns from the
 *   lines after it. So the first line that is not a comment is the header
 *   row when Galaxy typed at least one column `int` or `float`, and in every
 *   such column the line's cell is filled and reads as no number. A header
 *   row Galaxy typed as data gives no such sign and is read as a row: in a
 *   table of text columns alone, after a `#` or blank line, or alone in its
 *   file. So is one with no cell in a number column (R's `write.table`).
 * - Any other dataset has no header row, and Galaxy's `column_names`, if
 *   any, title its columns, a leading `#` taken off the first: a `bed` or
 *   `interval` dataset, whose format has no header row, and a `tabular`
 *   dataset with column names.
 *
 * Galaxy sends `[]` for a tabular dataset with no types or names set, which
 * reads as none. A Parquet file carries its own schema, so it gets no layout.
 */
export function galaxyDatasetSource(dataset: DatasetRow): SummaryTableSource {
  if (!dataset.storage_path)
    throw new Error(`Dataset ${dataset.dataset_name} has no stored copy to read`)
  const metadata = (dataset.galaxy_metadata ?? {}) as DatasetMetadata
  const { extension } = metadata
  if (!isGalaxyTableDataset(dataset))
    throw new Error(`Dataset ${dataset.dataset_name} is ${extension ?? 'of no known format'}, which a summary table cannot read`)
  const format: SummaryTableFormat = extension === 'csv' || extension === 'parquet' ? extension : 'tsv'
  const source: SummaryTableSource = { bucket: DATASETS_BUCKET, path: dataset.storage_path, format }
  if (format === 'parquet')
    return source
  const names = metadata.column_names ?? []
  const types = metadata.column_types?.length ? metadata.column_types.map(typeOf) : undefined
  return { ...source, layout: { ...linesOf(extension, names), types } }
}

/** How a dataset of Galaxy format `extension` has its lines read, and what titles its columns. */
function linesOf(extension: string | undefined, names: string[]): Omit<SummaryTableLayout, 'types'> {
  if (extension !== 'csv' && extension !== 'tsv') {
    if (!names.length)
      return extension === 'tabular' ? { reading: 'split', headerRow: 'detect' } : { reading: 'split' }
    return { reading: 'split', titles: [names[0]!.replace(/^#\s*/, ''), ...names.slice(1)] }
  }
  if (!names.length)
    return { reading: 'quoted' }
  if (names[0]!.startsWith('#'))
    return { reading: 'quoted', headerRow: 'comment-or-first' }
  return { reading: 'quoted', headerRow: 'first', titles: names }
}

function typeOf(galaxyType: string): SummaryTableColumnType {
  if (galaxyType === 'int')
    return 'integer'
  if (galaxyType === 'float')
    return 'decimal'
  return 'text'
}
