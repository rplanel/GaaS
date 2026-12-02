/**
 * Where a dataset's file is stored in the `analysis_files` bucket: under the
 * id of its `galaxy.histories` row and the dataset's Galaxy id, the pair a
 * `galaxy.datasets` row is unique on (`unique(history_id, galaxy_id)`). Two
 * rows never share a path, and the same dataset always lands at the same one,
 * so an attempt that uploads and then fails to write its row is overwritten by
 * the next one, not left behind beside it (#264).
 *
 * Not the history's Galaxy id: GaaS does not hold that unique, and two history
 * rows naming one Galaxy history (a second Galaxy instance, a Galaxy rebuilt
 * with the same id secret) would overwrite each other's files (!269, R2).
 *
 * The name stays last because a download, through a signed URL of the path,
 * is saved under it.
 */
export function datasetStoragePath(historyId: number, datasetGalaxyId: string, name: string): string {
  return `${historyId}/${datasetGalaxyId}/${name}`
}
