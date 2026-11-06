import type { Database } from '../src/runtime/types/database'
import { describe, expect, it } from 'vitest'

describe('database types export', () => {
  it('should export Database type', async () => {
    const types = await import('../dist/runtime/types/database.js')
    expect(types).toBeDefined()
  })

  // #77, R3 of the !235 review: a table the schema has dropped must not be
  // admitted back by the generated types, or `supabase.from('workflows_to_tags')`
  // would typecheck against a table no database holds. The pin is the
  // `@ts-expect-error`: it is unused — and so fails the typecheck, which
  // covers this file — if the block ever returns.
  it('admits no dropped table', () => {
    type GalaxyTables = keyof Database['galaxy']['Tables']
    // @ts-expect-error workflows_to_tags is dropped
    const dropped: GalaxyTables = 'workflows_to_tags'
    expect(dropped).toBe('workflows_to_tags')
  })

  it('should export database types from module entry', async () => {
    // In stub mode dist/runtime is a symlink to src/runtime, so verify the
    // source type file that is re-exported through the module entry.
    const module = await import('../src/runtime/types/database.ts?raw')
    const content = module.default || ''

    // Check that all expected database types are exported
    expect(content).toContain('Database')
    expect(content).toContain('Tables')
    expect(content).toContain('TablesInsert')
    expect(content).toContain('TablesUpdate')
    expect(content).toContain('Enums')
    expect(content).toContain('CompositeTypes')
    expect(content).toContain('Json')
  })
})

describe('nuxt-galaxy types export', () => {
  it('should export nuxt-galaxy types from module entry', async () => {
    const module = await import('../dist/module.d.mts?raw')
    const content = module.default || ''

    // Check that nuxt-galaxy types are re-exported
    expect(content).toContain('nuxt-galaxy')
  })

  it('should have nuxt-galaxy types defined', async () => {
    // In stub mode dist/runtime is a symlink to src/runtime, so the source .ts
    // file is the canonical definition available in the dev/test environment.
    const types = await import('../src/runtime/types/nuxt-galaxy.ts?raw')
    const content = types.default || ''

    // Check that nuxt-galaxy types are defined
    expect(content).toContain('AnalysisRow')
    expect(content).toContain('WorkflowRow')
    expect(content).toContain('HistoryRow')
    expect(content).toContain('JobRow')
    expect(content).toContain('UploadedDatasetRow')
    expect(content).toContain('AnalysisDetail')
    expect(content).toContain('ResultsViewAnalysis')
    expect(content).toContain('AnalysisBody')
    expect(content).toContain('RoleType')
    expect(content).toContain('RolePermission')
  })
})
