import type { uploadedDatasetsViewQuery } from '#imports'
import { File } from 'node:buffer'
import { UApp } from '#components'
import { analysesOutputsViewQuery, datasetsCountQuery, diskUsageByUserQuery, useQuery, useSupabaseClient } from '#imports'
import { mockNuxtImport, mountSuspended } from '@nuxt/test-utils/runtime'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { defineComponent, h, ref } from 'vue'
import DatasetsPage from '../../app/pages/datasets/index.vue'

const { stored } = vi.hoisted(() => ({
  /**
   * The datasets the database holds. An upload adds one, and a list shows it
   * only once it reads again: both queries below answer from here.
   */
  stored: { datasets: [] as { dataset_name: string, metadata: { size: number } }[] },
}))

mockNuxtImport('useSupabaseClient', () => () => ({}) as never)

/**
 * Each query keeps the key its real factory gives it, since the key is what
 * the upload has to reach, and answers from `stored` rather than Supabase.
 */
mockNuxtImport<typeof uploadedDatasetsViewQuery>('uploadedDatasetsViewQuery', original => options => ({
  ...original(options),
  query: async () => stored.datasets.map(dataset => ({ ...dataset })) as never,
}))
mockNuxtImport<typeof datasetsCountQuery>('datasetsCountQuery', original => options => ({
  ...original(options),
  query: async () => stored.datasets.length,
}))
mockNuxtImport<typeof analysesOutputsViewQuery>('analysesOutputsViewQuery', original => options => ({
  ...original(options),
  query: async () => stored.datasets.map(dataset => ({ ...dataset })) as never,
}))
mockNuxtImport<typeof diskUsageByUserQuery>('diskUsageByUserQuery', original => options => ({
  ...original(options),
  query: async () => stored.datasets.reduce((total, dataset) => total + dataset.metadata.size, 0),
}))

/** Storage and the insert of the dataset's row, which `upload.vue` hands the chosen file to. */
mockNuxtImport('useUploadFileToStorage', () => () => ({
  pending: ref(false),
  uploadFileToStorage: async (file: File) => {
    stored.datasets.push({ dataset_name: file.name, metadata: { size: file.size } })
  },
}))

/**
 * Stands where the other readers of the uploaded datasets are, each under its
 * real key: the layout's sidebar counts them, the start form's picker lists
 * them, and the profile sums their sizes (!211, R6).
 */
const OtherReaders = defineComponent({
  setup() {
    const supabase = useSupabaseClient()
    const { data: count } = useQuery(() => datasetsCountQuery({ supabase }))
    const { data: picker } = useQuery(() => analysesOutputsViewQuery({ supabase }))
    const { data: diskUsage } = useQuery(() => diskUsageByUserQuery({ supabase, userId: 'reader' }))
    return () => h('div', [
      h('p', { 'data-testid': 'sidebar-count' }, count.value === undefined ? '' : String(count.value)),
      h('p', { 'data-testid': 'picker-count' }, picker.value === undefined ? '' : String(picker.value.length)),
      h('p', { 'data-testid': 'disk-usage' }, diskUsage.value === undefined ? '' : String(diskUsage.value)),
    ])
  },
})

/**
 * #80. Pinia Colada's `refresh` reads again only an entry older than its stale
 * time, 5 s by default, so the table and the count refreshed right after an
 * upload could show the datasets as they were before it. Colada reads the age
 * off `Date.now()`, so with the clock stood still both stay inside their stale
 * time, however slow the run, and only a read that ignores it can pass.
 */
describe('the datasets page after an upload', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] })
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('lists the uploaded dataset, and counts it wherever the uploaded datasets are read', async () => {
    stored.datasets = [{ dataset_name: 'genome.fasta', metadata: { size: 2048 } }]
    const page = await mountSuspended({
      components: { UApp, DatasetsPage, OtherReaders },
      template: '<UApp><DatasetsPage /><OtherReaders /></UApp>',
    })
    const shownBy = (reader: 'sidebar-count' | 'picker-count' | 'disk-usage') => page.find(`[data-testid="${reader}"]`).text()
    await vi.waitFor(() => {
      expect(page.find('table').text()).toContain('genome.fasta')
      expect(shownBy('sidebar-count')).toBe('1')
      expect(shownBy('picker-count')).toBe('1')
      expect(shownBy('disk-usage')).toBe('2048')
    })

    // What the browser does once a reader picks a file: the input holds it
    // and says it changed. The file is Node's, since the upload's preview hands
    // it to Node's `URL.createObjectURL`, which refuses happy-dom's own `File`.
    const input = page.find<HTMLInputElement>('input[type="file"]')
    Object.defineProperty(input.element, 'files', {
      value: [new File(['>contig_1\nACGT\n'], 'plasmid.fasta')],
      configurable: true,
    })
    await input.trigger('change')

    await vi.waitFor(() => expect(stored.datasets.map(dataset => dataset.dataset_name)).toContain('plasmid.fasta'))
    await vi.waitFor(() => {
      expect(page.find('table').text()).toContain('plasmid.fasta')
      expect(shownBy('sidebar-count')).toBe('2')
      expect(shownBy('picker-count')).toBe('2')
      // 2048 bytes, and the 15 of the uploaded file
      expect(shownBy('disk-usage')).toBe('2063')
    })
  })
})
