import { describe, expect, it, vi } from 'vitest'
import { createSSRApp, h } from 'vue'
import { renderToString } from 'vue/server-renderer'
import SummaryTable from '../../app/components/summary-table/SummaryTable.vue'

/**
 * Server-side rendering of a page holding a summary table draws the loading
 * line and never boots DuckDB (#281).
 *
 * The table is rendered to a string, as the server renders it, through Nuxt's
 * own `ClientOnly`: a string render never mounts, so `ClientOnly` draws its
 * fallback, as it does on the server. The page engine, which boots DuckDB, is
 * replaced by a spy that must stay uncalled.
 */

const { usePageEngine } = vi.hoisted(() => ({
  usePageEngine: vi.fn(() => {
    throw new Error('The page engine was reached while rendering on the server')
  }),
}))

vi.mock('../../app/composables/usePageEngine', () => ({ usePageEngine }))

describe('summaryTable on the server', () => {
  it('draws the loading line and never reaches the page engine', async () => {
    const app = createSSRApp({
      render: () => h(SummaryTable, { source: { bucket: 'analysis_files', path: 'systems.parquet' } }),
    })
    const html = await renderToString(app)

    expect(html).toContain('Loading the table…')
    expect(html).not.toContain('<table')
    expect(usePageEngine).not.toHaveBeenCalled()
  })
})
