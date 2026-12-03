/**
 * Where a dataset's file is stored in the `analysis_files` bucket: under the
 * id of its `galaxy.histories` row and the dataset's Galaxy `uuid`, with its
 * name last. The same dataset always lands at the same path, so an attempt
 * that uploads and then fails to write its row is overwritten by the next one,
 * not left behind beside it (#264).
 *
 * - The `uuid` makes the path unique (`galaxy.datasets.uuid` is) and
 *   unguessable. The sync upserts, so a path another user could create first
 *   would let them plant a file the sync then writes someone else's output
 *   into (!269, R3). Since #269 a signed-in user may create a file only under
 *   their own id (`userStoragePath`), never under a history row id; the
 *   `uuid` stays as a second guard. A dataset's encoded Galaxy id can be
 *   computed wherever Galaxy keeps its default id secret; its `uuid` is
 *   random.
 * - The history row id, not the history's Galaxy id: GaaS does not hold the
 *   Galaxy id unique, and two history rows naming one Galaxy history must not
 *   share a folder (!269, R2).
 * - The name stays last because a download, through a signed URL of the path,
 *   is saved under it.
 */
export function datasetStoragePath(historyId: number, datasetUuid: string, name: string): string {
  return `${historyId}/${datasetUuid}/${name}`
}
