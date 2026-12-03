/**
 * The recorder's one call to Galaxy (#109).
 *
 * Apart from `record-workflow-fixtures.mts`, which runs on import, so that
 * `pnpm test:scripts` can reach the status a refusal carries: a 503 reported
 * as anything but a 503 would be recorded as a missing tool by
 * `refusedToolOrThrow`.
 */

/** A non-2xx answer, carrying its status so a caller can tell a 404 from the rest. */
export class GalaxyRefused extends Error {
  status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

/**
 * One GET against Galaxy, shaped like `blendtype`'s `GalaxyFetch`: the key
 * travels in `x-api-key`, and a non-2xx answer is an error carrying whatever
 * Galaxy said, because a fixture recorded from a 404 body is worse than no
 * fixture.
 *
 * The key is optional. A public instance serves its *published* workflows to
 * anyone — list, show and export alike — and that is how a shape this
 * account's own workflows do not carry gets found and recorded without
 * anybody's credentials being involved.
 */
export async function galaxyGet<T>(base: string, key: string | undefined, pathAndQuery: string): Promise<T> {
  const url = `${base.replace(/\/+$/, '')}/${pathAndQuery.replace(/^\/+/, '')}`
  const response = await fetch(url, {
    headers: key === undefined ? { accept: 'application/json' } : { 'x-api-key': key, 'accept': 'application/json' },
  })
  if (!response.ok) {
    const said = await response.text().catch(() => '')
    throw new GalaxyRefused(response.status, `GET ${pathAndQuery} answered ${response.status}: ${said.slice(0, 400)}`)
  }
  return await response.json() as T
}
