import { Effect, Layer } from 'effect'
import { describe, expect, it, vi } from 'vitest'
import { BrowserSupabaseClient, NoSupabaseUserError, uploadFileToStorageEffect } from '../../../src/runtime/app/utils/supabase'

/**
 * The Datasets-page upload stores its file under the signed-in user's id,
 * the only folder the `analysis_files` bucket lets a session create in
 * (#269). `test/server/db/storageInsertPolicy.test.ts` proves the policy.
 */

function fakeSupabase(user: { id: string } | null) {
  const upload = vi.fn(async (path: string) => ({ data: { id: 'object-id', path }, error: null }))
  const client = {
    auth: { getUser: vi.fn(async () => ({ data: { user }, error: null })) },
    storage: { from: vi.fn(() => ({ upload })) },
  }
  return { upload, client, layer: Layer.succeed(BrowserSupabaseClient, client as any) }
}

describe('uploadFileToStorageEffect', () => {
  it('uploads the file under the signed-in user\'s id, a random id, then its name', async () => {
    const { upload, client, layer } = fakeSupabase({ id: 'user-1' })
    const file = new File(['ACGT'], 'reads.fasta')

    await uploadFileToStorageEffect('analysis_files', file).pipe(Effect.provide(layer), Effect.runPromise)

    expect(client.storage.from).toHaveBeenCalledWith('analysis_files')
    expect(upload).toHaveBeenCalledWith(expect.stringMatching(/^user-1\/[0-9a-f-]{36}\/reads\.fasta$/), file)
  })

  it('gives two uploads of the same name two paths', async () => {
    const { upload, layer } = fakeSupabase({ id: 'user-1' })
    const file = new File(['ACGT'], 'reads.fasta')

    await uploadFileToStorageEffect('analysis_files', file).pipe(Effect.provide(layer), Effect.runPromise)
    await uploadFileToStorageEffect('analysis_files', file).pipe(Effect.provide(layer), Effect.runPromise)

    expect(upload.mock.calls[0]![0]).not.toBe(upload.mock.calls[1]![0])
  })

  it('uploads nothing when no user is signed in', async () => {
    const { upload, layer } = fakeSupabase(null)

    const error = await uploadFileToStorageEffect('analysis_files', new File(['x'], 'x.txt')).pipe(
      Effect.provide(layer),
      Effect.flip,
      Effect.runPromise,
    )

    expect(error).toBeInstanceOf(NoSupabaseUserError)
    expect(upload).not.toHaveBeenCalled()
  })
})
