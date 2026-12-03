/**
 * Where a file uploaded through a signed-in user's session is stored in the
 * `analysis_files` bucket: under the user's id, then a random id for this
 * upload, with the file's name last.
 *
 * - The user's id comes first because the bucket's insert policy lets a
 *   session create a file under its own id only (#269). The service-role sync
 *   writes under a history row id, an integer, so no user can create a file
 *   at a path the sync will write first.
 * - The random id keeps two uploads of the same name apart: a session cannot
 *   overwrite a file, so a second upload to the same path would fail.
 * - The name stays last because a download, through a signed URL of the path,
 *   is saved under it.
 *
 * Its one caller is the Datasets page's upload, in the browser
 * (`uploadFileToStorageEffect`). The server writes no file through a session
 * since #291 removed its own upload: only the service-role sync writes, at
 * `datasetStoragePath`. It stays in `shared/` from when both halves named
 * this folder.
 */
export function userStoragePath(userId: string, uploadId: string, name: string): string {
  return `${userId}/${uploadId}/${name}`
}
