/**
 * Where a dataset's file is stored in the `analysis_files` bucket: under the
 * Galaxy ids of its history and of the dataset, the pair a `galaxy.datasets`
 * row is unique on. The same dataset always lands at the same path, so an
 * attempt that uploads and then fails to write its row is overwritten by the
 * next one, not left behind beside it (#264). The name stays last because a
 * download, through a signed URL of the path, is saved under it.
 */
export function datasetStoragePath(historyGalaxyId: string, datasetGalaxyId: string, name: string): string {
  return `${historyGalaxyId}/${datasetGalaxyId}/${name}`
}
