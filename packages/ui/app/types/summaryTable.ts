/** A file format a summary table reads. */
export type SummaryTableFormat = 'csv' | 'tsv' | 'parquet'

/**
 * A Storage object a summary table reads, through a signed URL created with
 * the current session. Its format is the one declared, else its extension's.
 */
export interface SummaryTableSource {
  bucket: string
  path: string
  format?: SummaryTableFormat
}
