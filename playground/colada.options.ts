import type { PiniaColadaOptions } from '@pinia/colada'

export default {
  // A query that fails while a page renders on the server leaves its error in
  // the page rather than answering the whole page with a 500 (#302).
  // `@pinia/colada-nuxt` reads this file only from the app's root, so neither
  // nuxt-galaxy nor @gaas/ui can set it for us.
  queryOptions: { ssrCatchError: true },
} satisfies PiniaColadaOptions
