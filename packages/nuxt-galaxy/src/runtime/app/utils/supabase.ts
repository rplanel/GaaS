import type { Database } from '../../types/database'
import { toValue, useSupabaseClient, useSupabaseUser } from '#imports'
import { Context, Data, Effect, Layer } from 'effect'
import { log } from 'evlog/client'
import { userStoragePath } from '../../shared/userStoragePath'

/**
 * Effect service for the client-side Supabase client.
 * This service provides access to the Supabase client instance
 * which can be used to interact with the Supabase database and storage.
 *
 * @class BrowserSupabaseClient
 * @extends Context.Service
 *
 * @example
 * ```typescript
 * // Using the service in an Effect
 * const myEffect = Effect.gen(function* () {
 *   const supabase = yield* BrowserSupabaseClient
 *   // Use supabase client...
 * }).pipe(Effect.provide(BrowserSupabaseClient.layer))
 * ```
 *
 */

export class BrowserSupabaseClient extends Context.Service<
  BrowserSupabaseClient,
  ReturnType<typeof useSupabaseClient<Database>>
>()('nuxt-galaxy/BrowserSupabaseClient') {
  static readonly layer = Layer.effect(
    BrowserSupabaseClient,
    Effect.gen(function* () {
      return useSupabaseClient<Database>()
    }),
  )
}

export class NoSupabaseUserError extends Data.TaggedError('NoSupabaseUserError')<{
  readonly message: string
}> {}

/**
 * Effect service for the user session in Supabase.
 * This service provides access to the current authenticated user,
 * which can be used to perform user-specific operations.
 * @class BrowserSupabaseClaims
 * @extends Context.Service
 */
export class BrowserSupabaseClaims extends Context.Service<
  BrowserSupabaseClaims,
  ReturnType<typeof useSupabaseUser>
>()('nuxt-galaxy/BrowserSupabaseClaims') {
  static readonly layer = Layer.effect(
    BrowserSupabaseClaims,
    Effect.gen(function* () {
      return useSupabaseUser()
    }),
  )
}

export const BrowserSupabaseLayer = Layer.merge(
  BrowserSupabaseClient.layer,
  BrowserSupabaseClaims.layer,
)

export class UploadFileToStorageError extends Data.TaggedError('UploadFileToStorageError')<{
  readonly message: string
}> {}

/**
 * Effect to upload a file to a specified storage bucket in Supabase, under
 * the signed-in user's folder: the `analysis_files` bucket lets a session
 * create a file nowhere else (`userStoragePath`, #269).
 *
 * @param {string} bucket - The name of the storage bucket where the file will be uploaded.
 * @param {File} file - The file to be uploaded.
 * @returns {Effect<unknown, UploadFileToStorageError | NoSupabaseUserError>} An effect that resolves to the uploaded file data or fails with an error.
 */
export function uploadFileToStorageEffect(bucket: string, file: File) {
  return Effect.gen(function* () {
    const supabase = yield* BrowserSupabaseClient
    const { data: auth, error: authError } = yield* Effect.promise(() => supabase.auth.getUser())
    if (authError || !auth.user) {
      return yield* Effect.fail(new NoSupabaseUserError({
        message: `No signed-in user to upload ${file.name} for${authError ? `: ${authError.message}` : ''}`,
      }))
    }
    const { data, error } = yield* Effect.promise(
      () => supabase.storage.from(bucket).upload(userStoragePath(auth.user.id, crypto.randomUUID(), file.name), file),
    )
    if (error) {
      log.error({
        message: 'error uploading file to storage',
        tag: 'uploadFileToStorageEffect',
        error,
      })
      return yield* Effect.fail(
        new UploadFileToStorageError({
          message: `Failed to upload file: ${error.message}`,
        }),
      )
    }
    return data
  })
}

export class InsertUploadedDatasetEffect extends Data.TaggedError('InsertUploadedDatasetEffect')<{
  readonly message: string
}> {}

/**
 * Inserts an uploaded dataset record into the database.
 *
 * This function creates a new record in the 'uploaded_datasets' table within the 'galaxy' schema,
 * associating the uploaded dataset with the current authenticated user.
 *
 * @param uploadedDataset - The dataset information to insert
 * @param uploadedDataset.storageObjectId - The unique identifier of the storage object containing the dataset
 * @param uploadedDataset.datasetName - The human-readable name of the dataset
 *
 * @returns An Effect that resolves to the inserted dataset data on success
 *
 * @throws {NoSupabaseUserError} When no authenticated user is found
 * @throws {UploadFileToStorageError} When the database insertion fails
 *
 * @example
 * ```typescript
 * const dataset = {
 *   storageObjectId: "abc-123",
 *   datasetName: "My Dataset"
 * };
 * const result = yield* insertUploadedDatasetEffect(dataset);
 * ```
 */
export function insertUploadedDatasetEffect(uploadedDataset: { storageObjectId: string, datasetName: string }) {
  return Effect.gen(function* () {
    const supabase = yield* BrowserSupabaseClient
    const user = yield* BrowserSupabaseClaims
    const userVal = toValue(user)

    if (!userVal) {
      return yield* Effect.fail(
        new NoSupabaseUserError({
          message: 'No supabase user found',
        }),
      )
    }
    const { error: authUserError, data: authUser } = yield* Effect.promise(() => supabase.auth.getUser())

    if (authUserError) {
      return yield* Effect.fail(
        new NoSupabaseUserError({
          message: `Failed to get auth user: ${authUserError.message}`,
        }),
      )
    }
    const { data, error } = yield* Effect.promise(
      () => supabase
        .schema('galaxy')
        .from('uploaded_datasets')
        .insert({
          storage_object_id: uploadedDataset.storageObjectId,
          dataset_name: uploadedDataset.datasetName,
          owner_id: authUser.user?.id,
        })
        .select(),
    )
    if (error) {
      return yield* Effect.fail(
        new UploadFileToStorageError({
          message: `Failed to insert dataset: ${error.message}`,
        }),
      )
    }
    return data
  })
}

export class GetSupabaseUserError extends Data.TaggedError('GetSupabaseUserError')<{
  readonly message: string
}> {}

export function getSupabaseUser() {
  return Effect.gen(function* () {
    const supabase = yield* BrowserSupabaseClient
    const { data, error } = yield* Effect.promise(() => supabase.auth.getUser())
    if (error) {
      return yield* Effect.fail(
        new GetSupabaseUserError({
          message: `Failed to get auth user: ${error.message}`,
        }),
      )
    }
    return data.user
  })
}
