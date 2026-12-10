import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, it } from 'node:test'
import { startFakeSupabase } from './fakeSupabase.mts'

/** A file of the 256 byte values in order, so any range's bytes are known. */
const dir = mkdtempSync(join(tmpdir(), 'fake-supabase-'))
const file = join(dir, 'table.parquet')
writeFileSync(file, Uint8Array.from({ length: 256 }, (_, i) => i))

describe('startFakeSupabase', () => {
  let storage: Awaited<ReturnType<typeof startFakeSupabase>>
  before(async () => {
    storage = await startFakeSupabase({ bucket: 'benchmark', files: { 'refseq/table.parquet': file, 'my table.parquet': file } })
  })
  after(async () => {
    await storage.close()
    rmSync(dir, { recursive: true })
  })

  /**
   * Sign `path` as supabase-js does, and answer the URL it builds: storage-js
   * runs `encodeURI` over the whole signed URL (2.110.8, `createSignedUrl`).
   */
  async function signedUrl(path: string) {
    const answer = await fetch(`${storage.url}/storage/v1/object/sign/benchmark/${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ expiresIn: 3600 }),
    })
    assert.equal(answer.status, 200)
    const { signedURL } = await answer.json() as { signedURL: string }
    return encodeURI(`${storage.url}/storage/v1${signedURL}`)
  }

  it('signs a path, and serves the byte range asked of its signed URL', async () => {
    const answer = await fetch(await signedUrl('refseq/table.parquet'), { headers: { range: 'bytes=10-13' } })
    assert.equal(answer.status, 206)
    assert.equal(answer.headers.get('content-range'), 'bytes 10-13/256')
    assert.deepEqual([...new Uint8Array(await answer.arrayBuffer())], [10, 11, 12, 13])
  })

  it('serves the rest of the file for an open range, or a range past its end', async () => {
    for (const range of ['bytes=250-', 'bytes=250-999']) {
      const answer = await fetch(await signedUrl('refseq/table.parquet'), { headers: { range } })
      assert.equal(answer.status, 206, range)
      assert.equal(answer.headers.get('content-range'), 'bytes 250-255/256', range)
      assert.deepEqual([...new Uint8Array(await answer.arrayBuffer())], [250, 251, 252, 253, 254, 255], range)
    }
  })

  it('serves a path with a space through the URL supabase-js builds from its signature', async () => {
    const answer = await fetch(await signedUrl('my table.parquet'), { headers: { range: 'bytes=0-1' } })
    assert.equal(answer.status, 206)
    assert.deepEqual([...new Uint8Array(await answer.arrayBuffer())], [0, 1])
  })

  it('tells an object\'s size, as Storage\'s info does', async () => {
    const answer = await fetch(`${storage.url}/storage/v1/object/info/benchmark/refseq/table.parquet`)
    assert.equal(answer.status, 200)
    assert.equal((await answer.json() as { size: number }).size, 256)
  })

  it('lets a page on another origin send supabase-js\'s headers, and read a range\'s', async () => {
    const preflight = await fetch(`${storage.url}/storage/v1/object/sign/benchmark/refseq/table.parquet`, {
      method: 'OPTIONS',
      headers: {
        'origin': 'http://127.0.0.1:3000',
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'apikey, authorization, content-type, x-client-info',
      },
    })
    assert.equal(preflight.status, 204)
    assert.equal(preflight.headers.get('access-control-allow-origin'), '*')
    assert.equal(preflight.headers.get('access-control-allow-headers'), 'apikey, authorization, content-type, x-client-info')
    assert.match(preflight.headers.get('access-control-allow-methods') ?? '', /\bPOST\b/)

    const ranged = await fetch(await signedUrl('refseq/table.parquet'), { headers: { origin: 'http://127.0.0.1:3000', range: 'bytes=0-0' } })
    assert.equal(ranged.headers.get('access-control-allow-origin'), '*')
    const exposed = (ranged.headers.get('access-control-expose-headers') ?? '').split(/,\s*/)
    for (const header of ['content-range', 'content-length', 'accept-ranges'])
      assert.ok(exposed.includes(header), `${header} is not exposed`)
  })

  it('answers a HEAD with the size, saying it serves ranges, as DuckDB asks before reading Parquet', async () => {
    const answer = await fetch(await signedUrl('refseq/table.parquet'), { method: 'HEAD' })
    assert.equal(answer.status, 200)
    assert.equal(answer.headers.get('content-length'), '256')
    assert.equal(answer.headers.get('accept-ranges'), 'bytes')
  })

  it('answers the database as empty, a count as 0, as the app\'s layout asks it while rendering', async () => {
    const answer = await fetch(`${storage.url}/rest/v1/uploaded_datasets?select=*`, {
      method: 'HEAD',
      headers: { prefer: 'count=exact' },
    })
    assert.equal(answer.status, 200)
    assert.equal(answer.headers.get('content-range'), '*/0')
    const rows = await fetch(`${storage.url}/rest/v1/analyses?select=*`)
    assert.deepEqual(await rows.json(), [])
  })

  it('answers 404 for a path it does not hold', async () => {
    const answer = await fetch(`${storage.url}/storage/v1/object/info/benchmark/missing.csv`)
    assert.equal(answer.status, 404)
  })
})
