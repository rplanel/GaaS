import type { Layer } from 'effect'
import type { GalaxyDataset } from './types'
import { Effect } from 'effect'
import { DatasetError, extractStatusCode, formatErrorMessage } from './errors'
import { GalaxyFetch, toGalaxyServiceUnavailable, withRetry } from './galaxy'
import { galaxyCall } from './galaxyCall'

export function getDatasetEffect(datasetId: string, historyId: string) {
  return Effect.gen(function* () {
    const fetchApi = yield* GalaxyFetch
    return yield* galaxyCall(
      signal => fetchApi<GalaxyDataset>(
        `api/histories/${historyId}/contents/${datasetId}`,
        {
          method: 'GET',
          signal,
        },
      ),
      caughtError => new DatasetError({
        message: formatErrorMessage('dataset', datasetId, 'Error getting', caughtError),
        datasetId,
        historyId,
        statusCode: extractStatusCode(caughtError),
        cause: caughtError,
      }),
    )
  }).pipe(withRetry)
}

export function getDataset(datasetId: string, historyId: string, layer: Layer.Layer<GalaxyFetch>) {
  return getDatasetEffect(datasetId, historyId).pipe(
    toGalaxyServiceUnavailable,
    Effect.provide(layer),
    Effect.runPromise,
  )
}
