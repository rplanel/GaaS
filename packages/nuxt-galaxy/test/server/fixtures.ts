import type { SupabaseClient } from '@supabase/supabase-js'
import type { GalaxyDataset, GalaxyHistoryDetailed, GalaxyInvocation, GalaxyVersion, GalaxyWorkflow, GalaxyWorkflowExport, InvocationJobsSummary, ShowFullJobResponse } from 'blendtype'
import type { LogLevel } from 'effect'
import type { EventHandlerRequest, H3Event } from 'h3'
import type { Mock } from 'vitest'
import type { Database } from '../../src/runtime/types/database'
import { GalaxyApiError, GalaxyFetch } from 'blendtype'
import { Cause, Effect, Exit, Layer, Logger, References } from 'effect'
import { expect, vi } from 'vitest'
import { Drizzle } from '../../src/runtime/server/utils/drizzle'
import { ServerSupabaseClaims, ServerSupabaseClient } from '../../src/runtime/server/utils/grizzle/supabase'
import { workflowDefinition } from './workflowDefinition'

// ============================================================================
// Galaxy Mock Data (reusable across all tests)
// ============================================================================

export const mockGalaxyVersion: GalaxyVersion = {
  version_major: '23',
  version_minor: '1',
}

export const mockGalaxyHistory: GalaxyHistoryDetailed = {
  model_class: 'History',
  id: 'galaxy-history-1',
  name: 'Test History',
  deleted: false,
  purged: false,
  published: false,
  annotation: '',
  tags: [],
  contents_url: '/api/histories/galaxy-history-1/contents',
  size: 0,
  user_id: 'galaxy-user-1',
  create_time: '2024-01-01T00:00:00.000Z',
  update_time: '2024-01-01T00:00:00.000Z',
  importable: false,
  slug: null,
  username_and_slug: null,
  genome_build: null,
  state: 'ok',
  state_ids: {
    new: [],
    upload: [],
    queued: [],
    running: [],
    ok: [],
    empty: [],
    error: [],
    paused: [],
    setting_metadata: [],
    failed_metadata: [],
    deferred: [],
    discarded: [],
  },
  state_details: {
    new: 0,
    upload: 0,
    queued: 0,
    running: 0,
    ok: 0,
    empty: 0,
    error: 0,
    paused: 0,
    setting_metadata: 0,
    failed_metadata: 0,
    deferred: 0,
    discarded: 0,
  },
  hid_counter: 1,
  empty: true,
}

export const mockGalaxyWorkflow: GalaxyWorkflow = {
  model_class: 'StoredWorkflow',
  id: 'galaxy-workflow-1',
  name: 'Test Workflow',
  create_time: new Date('2024-01-01'),
  update_time: new Date('2024-01-01'),
  published: false,
  importable: false,
  deleted: false,
  hidden: false,
  tags: ['name:test-workflow', 'version:1.0'],
  latest_workflow_uuid: 'uuid-123',
  url: '/api/workflows/galaxy-workflow-1',
  owner: 'test-owner',
  inputs: {},
  annotation: null,
  license: null,
  creator: null,
  source_metadata: null,
  steps: {},
  version: 1,
}

/** A workflow that declares no steps. `workflowDefinition` owns the shape. */
export const mockGalaxyWorkflowExport: GalaxyWorkflowExport = workflowDefinition({})

export const mockGalaxyDataset: GalaxyDataset = {
  dataset_id: 'galaxy-dataset-1',
  type: 'txt',
  extension: 'txt',
  purged: false,
  deleted: false,
  name: 'Test Dataset',
  file_size: 1024,
  tags: ['tag1', 'tag2'],
  resubmitted: false,
  create_time: '2024-01-01T00:00:00.000Z',
  state: 'ok',
  creating_job: 'galaxy-job-1',
  visible: true,
  history_id: 'galaxy-history-1',
  accessible: true,
  uuid: 'dataset-uuid-1',
  metadata_comment_lines: 0,
  metadata_data_lines: 100,
  misc_blurb: '100 lines',
  peek: 'first line of data',
}

export const mockGalaxyInvocation: GalaxyInvocation = {
  model_class: 'WorkflowInvocation',
  id: 'galaxy-invocation-1',
  state: 'scheduled',
  update_time: '2024-01-01T00:00:00.000Z',
  create_time: '2024-01-01T00:00:00.000Z',
  workflow_id: 'galaxy-workflow-1',
  history_id: 'galaxy-history-1',
  uuid: 'invocation-uuid-1',
  steps: [],
}

export const mockGalaxyInvocationJobsSummary: InvocationJobsSummary = {
  model: 'WorkflowInvocation',
  id: 'galaxy-invocation-1',
  states: { ok: 1 },
  populated_state: 'ok',
}

export const mockGalaxyJob: ShowFullJobResponse = {
  model_class: 'Job',
  id: 'galaxy-job-1',
  state: 'ok',
  create_time: '2024-01-01T00:00:00.000Z',
  update_time: '2024-01-01T00:00:00.000Z',
  tool_id: 'test-tool-id',
  exit_code: 0,
  stderr: '',
  stdout: 'Job completed',
  params: {} as Record<string, never>,
}

// ============================================================================
// Database Mock Data (matches Drizzle schema shapes)
// ============================================================================

export const mockDbUser = {
  user: {
    id: 1,
    email: 'admin@example.org',
    instanceId: 1,
    createdAt: new Date('2024-01-01'),
  },
  instance: {
    id: 1,
    url: 'https://galaxy.example.com',
    name: 'Test Galaxy',
    createdAt: new Date('2024-01-01'),
  },
}

export const mockDbHistory = {
  id: 1,
  name: 'Test History',
  galaxyId: 'galaxy-history-1',
  ownerId: 'owner-uuid-1',
  userId: 1,
  state: 'new' as const,
  isSync: false,
  createdAt: new Date('2024-01-01'),
}

export const mockDbWorkflow = {
  id: 1,
  name: 'Test Workflow',
  galaxyId: 'galaxy-workflow-1',
  userId: 1,
  versionKey: '1.0',
  nameKey: 'test-workflow',
  revision: 1,
  revisionUuid: 'fa95ecd4-ed11-49e2-b3d6-8f178b807256',
  definition: {},
  publishedAt: new Date('2024-01-01'),
  publishedBy: 'owner-uuid-1',
  active: true,
}

export const mockDbAnalysis = {
  id: 1,
  name: 'Test Analysis',
  historyId: 1,
  workflowId: 1,
  state: 'scheduled' as const,
  galaxyId: 'galaxy-invocation-1',
  ownerId: 'owner-uuid-1',
  isSync: false,
  parameters: {},
  datamap: {},
  invocation: mockGalaxyInvocation as unknown,
  createdAt: new Date('2024-01-01'),
}

export const mockDbDataset = {
  id: 1,
  datasetName: 'Test Dataset',
  galaxyId: 'galaxy-dataset-1',
  ownerId: 'owner-uuid-1',
  storageObjectId: 'storage-object-1',
  storagePath: 'path/to/file.txt',
  historyId: 1,
  uuid: 'dataset-uuid-1',
  createdAt: new Date('2024-01-01'),
  galaxyMetadata: {
    extension: 'txt',
    data_lines: 100,
    misc_blurb: '100 lines',
    peek: 'first line',
  },
}

export const mockDbJob = {
  id: 1,
  galaxyId: 'galaxy-job-1',
  stepId: 0,
  state: 'ok' as const,
  toolId: 'test-tool-id',
  ownerId: 'owner-uuid-1',
  analysisId: 1,
  stderr: '',
  stdout: 'Job completed',
  exitCode: 0,
  createdAt: new Date('2024-01-01'),
}

export const mockDbTag = {
  id: 1,
  label: 'tag1',
}

export const mockDbAnalysisInput = {
  id: 1,
  analysisId: 1,
  datasetId: 1,
  state: 'ok' as const,
}

export const mockDbAnalysisOutput = {
  id: 1,
  analysisId: 1,
  datasetId: 1,
  jobId: 1,
  state: 'ok' as const,
}

export const mockSupabaseUser = {
  id: 'owner-uuid-1',
  email: 'user@example.com',
  aud: 'authenticated',
  role: 'authenticated',
  app_metadata: {},
  user_metadata: {},
  created_at: '2024-01-01T00:00:00.000Z',
}

// ============================================================================
// Mock Layer Factories
// ============================================================================

type GalaxyFetchService = GalaxyFetch['Service']

/**
 * Creates a mock GalaxyFetch layer that returns a configured response.
 * Supports providing different responses per URL pattern.
 */
export function createMockGalaxyLayer<T>(response: T): Layer.Layer<GalaxyFetch> {
  return Layer.effect(
    GalaxyFetch,
    Effect.sync(() =>
      (async () => response) as unknown as GalaxyFetchService,
    ),
  )
}

/** One call the routed Galaxy double answered, as it was asked. */
export interface RecordedGalaxyRequest {
  url: string
  query: unknown
}

/**
 * A routed Galaxy double that also keeps every request it answered, for a
 * test that asserts on *how* Galaxy was asked rather than on the answer —
 * which URLs, in which order, and with which query.
 *
 * The recorder lives beside the router rather than in a test file because a
 * second copy drifts: one written inline dropped the `Error` entry's throw
 * and handed a refusal back as a payload.
 */
export function createRecordingRoutedGalaxyLayer(
  routes: Record<string, unknown | Array<unknown | Error>>,
): { layer: Layer.Layer<GalaxyFetch>, requests: RecordedGalaxyRequest[] } {
  const counters: Record<string, number> = {}
  const requests: RecordedGalaxyRequest[] = []
  const layer = Layer.effect(
    GalaxyFetch,
    Effect.sync(() =>
      (async (url: string, options?: { query?: unknown }) => {
        requests.push({ url, query: options?.query })
        for (const [pattern, response] of Object.entries(routes)) {
          if (url.includes(pattern)) {
            const index = counters[pattern] ?? 0
            counters[pattern] = index + 1
            const value = Array.isArray(response)
              ? response[Math.min(index, response.length - 1)]
              : response
            if (value instanceof Error) {
              throw value
            }
            return value
          }
        }
        throw new Error(`No mock route for URL: ${url}`)
      }) as unknown as GalaxyFetchService,
    ),
  )
  return { layer, requests }
}

export function createRoutedGalaxyLayer(
  routes: Record<string, unknown | Array<unknown | Error>>,
): Layer.Layer<GalaxyFetch> {
  return createRecordingRoutedGalaxyLayer(routes).layer
}

/** One Galaxy request, as the effect under test made it. */
export interface RecordedGalaxyCall {
  method: string
  url: string
  /**
   * The `query` ofetch was handed, when there was one. blendtype puts some
   * parameters in the path and others here — the revision an invocation or a
   * workflow read is pinned to travels as `query.version` — so a test that
   * has to say which revision was asked for cannot read the URL alone.
   */
  query?: Record<string, unknown>
}

/**
 * Creates a GalaxyFetch layer that records every call it answers, and answers
 * each one from `answer` (an `Error` is thrown rather than returned). Two
 * effects can address the same path and differ only by method — creating and
 * removing a history are both `api/histories` — so a test that has to say
 * which of them ran needs the method, which the routed layer above discards.
 */
export function createRecordingGalaxyLayer(
  answer: (call: RecordedGalaxyCall) => unknown,
): { calls: RecordedGalaxyCall[], layer: Layer.Layer<GalaxyFetch> } {
  const calls: RecordedGalaxyCall[] = []
  return {
    calls,
    layer: Layer.succeed(
      GalaxyFetch,
      (async (url: string, options?: { method?: string, query?: Record<string, unknown> }) => {
        const call = { method: options?.method ?? 'GET', url, query: options?.query }
        calls.push(call)
        const response = answer(call)
        if (response instanceof Error) {
          throw response
        }
        return response
      }) as unknown as GalaxyFetchService,
    ),
  }
}

/**
 * Creates a GalaxyFetch layer that always throws.
 */
export function createFailingGalaxyLayer(error: Error): Layer.Layer<GalaxyFetch> {
  return Layer.succeed(
    GalaxyFetch,
    (async () => { throw error }) as unknown as GalaxyFetchService,
  )
}

/**
 * Creates a GalaxyFetch layer that returns a transient HTTP error for the first
 * `failureCount` calls matching any of `failingPatterns`, then falls back to the
 * provided route responses. Useful for exercising the 503/429 retry path end-to-end.
 */
export function create503GalaxyLayer(
  routes: Record<string, unknown>,
  failingPatterns: string[],
  options?: { failureCount?: number, statusCode?: number, message?: string },
): Layer.Layer<GalaxyFetch> {
  let failuresRemaining = options?.failureCount ?? 1
  const statusCode = options?.statusCode ?? 503
  const message = options?.message ?? 'Service Unavailable'
  return Layer.effect(
    GalaxyFetch,
    Effect.sync(() =>
      (async (url: string) => {
        if (failuresRemaining > 0 && failingPatterns.some(pattern => url.includes(pattern))) {
          failuresRemaining--
          throw new GalaxyApiError({ message, statusCode })
        }
        for (const [pattern, response] of Object.entries(routes)) {
          if (url.includes(pattern)) {
            if (response instanceof Error)
              throw response
            return response
          }
        }
        throw new Error(`No mock route for URL: ${url}`)
      }) as unknown as GalaxyFetchService,
    ),
  )
}

// ============================================================================
// Drizzle Mock Utilities
// ============================================================================

/**
 * Creates a mock Drizzle query builder chain.
 * Each method returns `this` for chaining, and terminal methods return the configured result.
 */
const drizzleChainMethods = [
  'select',
  'from',
  'where',
  'innerJoin',
  'leftJoin',
  'insert',
  'values',
  'returning',
  'onConflictDoUpdate',
  'onConflictDoNothing',
  'update',
  'set',
  'delete',
  'limit',
  'orderBy',
  'groupBy',
] as const

/** A mocked Drizzle query chain: every builder method is a spy returning the chain. */
export type MockDrizzleChain = Record<typeof drizzleChainMethods[number] | 'then', Mock>

export function createMockDrizzleResult(result: unknown): MockDrizzleChain {
  const chainable = {} as MockDrizzleChain

  for (const method of drizzleChainMethods) {
    chainable[method] = vi.fn(() => chainable)
  }

  // Terminal method: .then() resolves with the mock result
  chainable.then = vi.fn((resolve: (v: unknown) => unknown) => Promise.resolve(resolve(result)))

  return chainable
}

type DrizzleSelectMethod = 'from' | 'where' | 'innerJoin' | 'orderBy' | 'limit' | 'groupBy'
// Includes 'onConflictDoNothing' because production insert paths use it,
// even though the original acceptance criteria did not list it.
type DrizzleInsertMethod = 'values' | 'onConflictDoUpdate' | 'onConflictDoNothing' | 'returning'
type DrizzleUpdateMethod = 'set' | 'where' | 'returning'
type DrizzleDeleteMethod = 'where' | 'returning'

/**
 * A chain that rejects. Only the named methods are stubbed, so a query that
 * reaches for anything else fails loudly instead of quietly chaining.
 */
function createDrizzleRejectChain(methods: readonly (keyof MockDrizzleChain)[], error: Error): MockDrizzleChain {
  const chain = {} as MockDrizzleChain
  for (const method of methods) {
    if (method === 'then') {
      throw new Error(`Cannot overwrite '.then' on a Drizzle reject chain; 'then' is reserved for the terminal thenable.`)
    }
    chain[method] = vi.fn(() => chain)
  }
  // A query that `await`s the chain supplies both callbacks; one that ends in
  // `.then(fn)` supplies only the first, so fall back to a rejected promise
  // instead of calling an undefined `reject`.
  chain.then = vi.fn((_resolve: unknown, reject?: (e: Error) => unknown) => {
    if (!reject)
      return Promise.reject(error)
    return reject(error)
  })
  return chain
}

export function mockDrizzleSelectRejects(methods: [DrizzleSelectMethod, ...DrizzleSelectMethod[]], error: Error) {
  return vi.fn(() => createDrizzleRejectChain(methods, error))
}

export function mockDrizzleInsertRejects(methods: [DrizzleInsertMethod, ...DrizzleInsertMethod[]], error: Error) {
  return vi.fn(() => createDrizzleRejectChain(methods, error))
}

export function mockDrizzleUpdateRejects(methods: [DrizzleUpdateMethod, ...DrizzleUpdateMethod[]], error: Error) {
  return vi.fn(() => createDrizzleRejectChain(methods, error))
}

export function mockDrizzleDeleteRejects(methods: [DrizzleDeleteMethod, ...DrizzleDeleteMethod[]], error: Error) {
  return vi.fn(() => createDrizzleRejectChain(methods, error))
}

/** The query methods a `createMockDrizzle` client answers to, root or transaction. */
export type MockDrizzleQueries = Record<'select' | 'insert' | 'update' | 'delete', Mock<() => MockDrizzleChain>>

/**
 * Creates a mock Drizzle instance that returns configurable results.
 * Use `setResult()` to change the returned data between test cases, or
 * `enqueueResult()` to push a FIFO queue of results popped one per
 * `.select()`/`.insert()`/`.update()`/`.delete()` call (falling back to
 * `currentResult` when the queue is empty). The queue is what makes the
 * multi-query trend path (`selectTrendRange` + `selectTrendBuckets` under
 * `Effect.all`) testable with a distinct result per query.
 */
export function createMockDrizzle() {
  let currentResult: unknown = []
  const resultQueue: unknown[] = []

  const shiftResult = () =>
    resultQueue.length > 0 ? resultQueue.shift()! : currentResult

  const queries = {
    select: vi.fn(() => createMockDrizzleResult(shiftResult())),
    insert: vi.fn(() => createMockDrizzleResult(shiftResult())),
    update: vi.fn(() => createMockDrizzleResult(shiftResult())),
    delete: vi.fn(() => createMockDrizzleResult(shiftResult())),
  }

  // Taking `Object.assign`'s return value is what puts `transaction` on the
  // type; assigning onto `queries` as a statement would hide it from callers.
  // The callback receives the same client, so writes inside a transaction land
  // on the same spies unless a test replaces the implementation.
  const mock = Object.assign(queries, {
    transaction: vi.fn((cb: (client: MockDrizzleQueries) => Promise<unknown>) => cb(queries)),
  })

  return {
    mock,
    setResult: (result: unknown) => { currentResult = result },
    enqueueResult: (result: unknown) => { resultQueue.push(result) },
    layer: Layer.succeed(Drizzle, mock as any),
  }
}

// ============================================================================
// Supabase Mock Utilities
// ============================================================================

/**
 * Creates a mock Supabase client with chainable query builder.
 */
export function createMockSupabaseClient(overrides?: {
  authUser?: { user: typeof mockSupabaseUser } | null
  authError?: { message: string, code: string } | null
  session?: { access_token: string } | null
  sessionError?: { message: string, code: string } | null
  queryResult?: { data: unknown, error: unknown }
  storageResult?: { data: unknown, error: unknown }
}) {
  const defaults = {
    authUser: { user: mockSupabaseUser },
    authError: null,
    session: { access_token: 'mock-access-token' },
    sessionError: null,
    queryResult: { data: [], error: null },
    storageResult: { data: { id: 'storage-id', path: 'path/to/file' }, error: null },
  }
  const opts = { ...defaults, ...overrides }

  const queryChain: Record<string, unknown> = {}
  const queryMethods = ['from', 'select', 'insert', 'update', 'delete', 'eq', 'where', 'single', 'maybeSingle']
  for (const method of queryMethods) {
    queryChain[method] = vi.fn(() => queryChain)
  }
  queryChain.then = vi.fn((resolve: (v: unknown) => unknown) =>
    Promise.resolve(resolve(opts.queryResult)),
  )

  const storageChain: Record<string, unknown> = {}
  const storageMethods = ['upload', 'createSignedUrl', 'download', 'remove']
  for (const method of storageMethods) {
    storageChain[method] = vi.fn(() =>
      Promise.resolve(opts.storageResult),
    )
  }

  return {
    schema: vi.fn(() => queryChain),
    from: vi.fn(() => queryChain),
    auth: {
      getUser: vi.fn(() =>
        Promise.resolve({
          data: opts.authUser,
          error: opts.authError,
        }),
      ),
      getSession: vi.fn(() =>
        Promise.resolve({
          data: { session: opts.session },
          error: opts.sessionError,
        }),
      ),
    },
    storage: {
      from: vi.fn(() => storageChain),
    },
  }
}

// ============================================================================
// Stateful Supabase double
// ============================================================================

/** A row as Postgres holds it: `timestamptz` read back with an explicit offset. */
export type SupabaseRow = Record<string, unknown>

/** A query the stateful double was asked to run against one table. */
type StatefulAction = 'select' | 'insert' | 'update' | 'delete'

/** What `createStatefulSupabase` hands back. */
export interface StatefulSupabase {
  /** The rows a table holds now; `delete` replaces the array it stored. */
  rows: (table: string) => SupabaseRow[]
  /**
   * The argument lists the double saw, keyed by chain method — `from`, `eq`,
   * `update`, `delete`, … — in call order, for the assertions a test cannot
   * make against the rows alone.
   */
  calls: Record<string, unknown[][]>
  supabase: SupabaseClient<Database>
}

/** Reads `column` out of `row`, following a dot into an embedded row (`datasets.galaxy_id`). */
function rowValue(row: SupabaseRow, column: string): unknown {
  return column.split('.').reduce<unknown>(
    (value, key) => (value === null || value === undefined ? undefined : (value as SupabaseRow)[key]),
    row,
  )
}

/** A PostgREST value, as the `or(...)` grammar writes it. */
function postgrestValue(raw: string): unknown {
  if (raw === 'true')
    return true
  if (raw === 'false')
    return false
  if (raw === 'null')
    return null
  return raw
}

/** Orders two non-null values as Postgres would: numbers numerically, the rest as strings. */
function compareValues(left: unknown, right: unknown): number {
  if (typeof left === 'number' && typeof right === 'number')
    return left - right
  const a = String(left)
  const b = String(right)
  return a < b ? -1 : a > b ? 1 : 0
}

/** One condition of a PostgREST `or(...)` group. */
interface OrCondition {
  column: string
  satisfies: (value: unknown) => boolean
}

/**
 * Splits a PostgREST list on the commas outside parentheses: an `or(...)`
 * filter into its conditions, not inside an `in.(…)` list, and a select
 * string into its columns, not inside an embed's own column list.
 */
function splitTopLevel(list: string): string[] {
  const items: string[] = []
  let depth = 0
  let current = ''
  for (const character of list) {
    if (character === '(')
      depth++
    if (character === ')')
      depth--
    if (character === ',' && depth === 0) {
      items.push(current)
      current = ''
    }
    else {
      current += character
    }
  }
  items.push(current)
  return items
}

/** How a select string joins one embed. */
type EmbedJoin = 'left' | 'inner'

/**
 * The embeds a select string names, keyed as their rows come back (the
 * alias when there is one), with the join each asks for. Only `!inner`
 * drops a parent whose filtered embed is empty: `!left` and an unhinted
 * embed both keep it — measured against the local PostgREST (#263), where
 * a filter that matched no embedded row answered every parent with an
 * empty list under both, and no row at all under `!inner`.
 */
function embedJoins(columns: string | undefined): Map<string, EmbedJoin> {
  const joins = new Map<string, EmbedJoin>()
  for (const item of splitTopLevel(columns ?? '')) {
    const open = item.indexOf('(')
    if (open === -1)
      continue
    // `alias:relation!hint!hint(columns)`: a hint is a foreign key's name
    // or the join, and the rows come back under the alias when there is one.
    const head = item.slice(0, open).trim()
    const colon = head.indexOf(':')
    const [relation = '', ...hints] = head.slice(colon + 1).split('!')
    joins.set(colon === -1 ? relation : head.slice(0, colon), hints.includes('inner') ? 'inner' : 'left')
  }
  return joins
}

/** One dotted `eq`: a column of the embed `relation` names, and its value. */
interface EmbedFilter {
  relation: string
  column: string
  value: unknown
}

/**
 * Applies the dotted `eq`s to one parent row, as PostgREST does: each
 * filters the rows of the embed it names, and the parent comes back
 * carrying only the embedded rows that match — a list for a to-many embed,
 * the row or `null` for a to-one — unless its embed is joined `!inner` and
 * none matched, which drops it. A parent with no embed seeded at all holds
 * no embedded rows. The parent comes back as a copy, so a read never
 * writes its filtered embed back into the table.
 */
function filterEmbeds(
  row: SupabaseRow,
  embedFilters: EmbedFilter[],
  joins: Map<string, EmbedJoin>,
): SupabaseRow | null {
  let answered = row
  for (const relation of new Set(embedFilters.map(filter => filter.relation))) {
    const join = joins.get(relation)
    if (join === undefined) {
      // PostgREST refuses this too (PGRST108, "not an embedded resource in
      // this request").
      throw new Error(`the stateful Supabase double cannot filter on \`${relation}\`: the select does not embed it`)
    }
    const conditions = embedFilters.filter(filter => filter.relation === relation)
    const keep = (embeddedRow: unknown) =>
      conditions.every(({ column, value }) => rowValue(embeddedRow as SupabaseRow, column) === value)
    const embedded = row[relation]
    let kept: unknown
    let none: boolean
    if (Array.isArray(embedded)) {
      kept = embedded.filter(keep)
      none = (kept as unknown[]).length === 0
    }
    else if (embedded === undefined || embedded === null) {
      kept = embedded
      none = true
    }
    else {
      kept = keep(embedded) ? embedded : null
      none = kept === null
    }
    if (none && join === 'inner')
      return null
    if (kept !== embedded)
      answered = { ...answered, [relation]: kept }
  }
  return answered
}

/** Reads one `column.operator.value` condition of a PostgREST `or(...)` group. */
function parseOrCondition(condition: string): OrCondition {
  const firstDot = condition.indexOf('.')
  const secondDot = condition.indexOf('.', firstDot + 1)
  if (firstDot === -1 || secondDot === -1) {
    throw new Error(`the stateful Supabase double cannot read the or-condition \`${condition}\``)
  }
  const column = condition.slice(0, firstDot)
  const operator = condition.slice(firstDot + 1, secondDot)
  const raw = condition.slice(secondDot + 1)

  // `not.is.null` negates the condition it names (#237: the batch page asks
  // `sync_requested_at.not.is.null`). The grammar reads `column.operator.value`
  // off the first two dots, so the `not` arrives as the operator and the
  // named one in the value's head. Only `not.is.null` is read; anything else
  // refuses by name, like a new table.
  if (operator === 'not') {
    const thirdDot = condition.indexOf('.', secondDot + 1)
    const negatedOperator = thirdDot === -1 ? '' : condition.slice(secondDot + 1, thirdDot)
    const negatedRaw = thirdDot === -1 ? '' : condition.slice(thirdDot + 1)
    if (negatedOperator !== 'is' || postgrestValue(negatedRaw) !== null) {
      throw new Error(`the stateful Supabase double cannot read the or-condition \`${condition}\``)
    }
    return { column, satisfies: value => value !== null && value !== undefined }
  }

  if (operator === 'in') {
    const list = raw.replace(/^\(/, '').replace(/\)$/, '').split(',')
    return { column, satisfies: value => list.includes(String(value)) }
  }

  const expected = postgrestValue(raw)
  switch (operator) {
    // Only what the batch page issues inside `or(...)`: `is_sync.eq.false`,
    // `sync_attempts.eq.0` (#311), `state.in.(…)`, `next_sync_at.is.null`,
    // `next_sync_at.lte.…`. A new operator refuses by name, like a new
    // table.
    case 'eq': {
      // A numeric literal matches a number column numerically, as Postgres
      // would; anything else must match as it is spelled.
      const numeric = /^\d+(?:\.\d+)?$/.test(raw) ? Number(raw) : undefined
      return { column, satisfies: value => value === expected || (numeric !== undefined && value === numeric) }
    }
    case 'is': return { column, satisfies: value => (expected === null ? value === null || value === undefined : value === expected) }
    case 'lte': {
      // A numeric literal compares numerically, as Postgres would; anything
      // else — an ISO timestamp — compares as a string.
      const bound = /^\d+(?:\.\d+)?$/.test(raw) ? Number(raw) : expected
      return { column, satisfies: value => value != null && compareValues(value, bound) <= 0 }
    }
    default:
      throw new Error(`the stateful Supabase double cannot read the or-condition \`${condition}\``)
  }
}

/**
 * A Supabase double that stores what it is given and answers from it.
 *
 * It answers by table and filter rather than by position, so a query added
 * anywhere in the path under test shifts no other answer (#108). Only what
 * the sync path asks of it: `eq` (a dotted column filters the rows of the
 * embed it names and keeps the parent, unless the select joins that embed
 * `!inner` and none matched — PostgREST's reading, #263), `neq`, `not`,
 * `lte` (the request clear's bound, #237), `gt` (the batch
 * page's keyset cursor, #239), PostgREST `or(...)`
 * groups (the `eq`, `in`, `is`, `lte` and `not.is.null` the batch page
 * issues), `order`, `limit`,
 * whole-row selects, serial ids on insert, and a merge on update —
 * `select()` projects nothing, since a caller reading a column it did not
 * ask for is not a failure worth modelling here.
 *
 * A table the double was not seeded with is refused rather than answered
 * with an empty result that reads as absent data — the trap !148 closed in
 * `analysis.test.ts`. `sync_locks` and `analysis_monitoring` need no seed:
 * the double holds them empty, since the lock and the monitoring outcome
 * are parts of every sync. Tables are keyed by name across schemas, so the
 * storage schema's `objects` is seeded as `objects`.
 *
 * `options.rpc` answers one `rpc` call per entry, in call order, and refuses
 * once the list runs out; without it every call is granted — the `locked_at`
 * the real `acquire_sync_lock` answers — so a sync the double runs takes its
 * lock. `options.failures` makes one query fail, keyed
 * `'<table>:<select | insert | update | delete>'` and consumed by the first
 * query that matches — keyed by table and action rather than by position,
 * for the same reason as the answers. A failed query answers `data: null`
 * beside its error, as supabase-js does, so a select a caller forgets to
 * check reads as no rows (!281, R6).
 */
export function createStatefulSupabase(
  tables: Record<string, SupabaseRow[]>,
  options?: {
    rpc?: Array<{ data: unknown, error: unknown }>
    failures?: Record<string, { message: string }>
  },
): StatefulSupabase {
  const store: Record<string, SupabaseRow[]> = { sync_locks: [], analysis_monitoring: [], ...tables }
  const calls: Record<string, unknown[][]> = {}
  const failures = { ...options?.failures }
  let nextId = 100
  let rpcIndex = 0

  const rowsOf = (table: string) => (store[table] ??= [])
  const recordCall = (method: string, ...args: unknown[]) => {
    (calls[method] ??= []).push(args)
  }

  const table = (name: string) => {
    if (!(name in store)) {
      throw new Error(`the stateful Supabase double holds no \`${name}\` table to answer from`)
    }

    const filters: Array<(row: SupabaseRow) => boolean> = []
    const embedFilters: EmbedFilter[] = []
    const orGroups: OrCondition[][] = []
    let action: StatefulAction = 'select'
    let selected: string | undefined
    let payload: SupabaseRow | SupabaseRow[] = {}
    let orderedBy: { column: string, ascending: boolean } | null = null
    let limitCount: number | null = null

    const matches = (row: SupabaseRow) =>
      filters.every(filter => filter(row))
      && orGroups.every(group => group.some(({ column, satisfies }) => satisfies(rowValue(row, column))))

    const run = (): { data: SupabaseRow[] | null, error: unknown } => {
      const failure = failures[`${name}:${action}`]
      if (failure) {
        delete failures[`${name}:${action}`]
        return { data: null, error: failure }
      }
      const allRows = rowsOf(name)
      switch (action) {
        case 'insert': {
          const values = (Array.isArray(payload) ? payload : [payload]).map(row => ({ id: nextId++, ...row }))
          allRows.push(...values)
          return { data: values, error: null }
        }
        case 'update': {
          for (const row of allRows.filter(matches)) Object.assign(row, payload)
          return { data: null, error: null }
        }
        case 'delete': {
          store[name] = allRows.filter(row => !matches(row))
          return { data: null, error: null }
        }
        case 'select': {
          let rows = allRows.filter(matches)
          if (embedFilters.length > 0) {
            const joins = embedJoins(selected)
            rows = rows.flatMap((row) => {
              const answered = filterEmbeds(row, embedFilters, joins)
              return answered === null ? [] : [answered]
            })
          }
          if (orderedBy) {
            const { column, ascending } = orderedBy
            rows = [...rows].sort((left, right) => {
              const a = rowValue(left, column)
              const b = rowValue(right, column)
              if (a === b)
                return 0
              // Nulls last under an ascending sort, first under a descending
              // one, as Postgres puts them by default
              if (a === null || a === undefined)
                return ascending ? 1 : -1
              if (b === null || b === undefined)
                return ascending ? -1 : 1
              const comparison = compareValues(a, b)
              return ascending ? comparison : -comparison
            })
          }
          if (limitCount !== null)
            rows = rows.slice(0, limitCount)
          return { data: rows, error: null }
        }
      }
    }

    const first = () => {
      const { data, error } = run()
      return { data: data?.[0] ?? null, error }
    }

    const chain: Record<string, unknown> = {
      select: (columns?: string) => {
        selected = columns
        recordCall('select', columns)
        return chain
      },
      insert: (values: SupabaseRow | SupabaseRow[]) => {
        action = 'insert'
        payload = values
        recordCall('insert', values)
        return chain
      },
      update: (values: SupabaseRow) => {
        action = 'update'
        payload = values
        recordCall('update', values)
        return chain
      },
      delete: () => {
        action = 'delete'
        recordCall('delete')
        return chain
      },
      eq: (column: string, value: unknown) => {
        // A dotted column names a column of an embed — a to-one row
        // (`datasets.galaxy_id`) or a to-many list
        // (`analysis_outputs.job_id`, a datasets row's outputs) — and
        // filters that embed's rows, not the parents: `filterEmbeds` reads
        // it when the select runs, since only the select string says how
        // the embed is joined. The output sync's lookup relies on it
        // (#263): its `!left` embed answers an orphaned dataset row with an
        // empty list, and a dataset row with several jobs' outputs with
        // only this job's.
        const [relation = '', ...path] = column.split('.')
        if (path.length > 1) {
          throw new Error(`the stateful Supabase double cannot read \`eq(${column}, …)\`: it filters one embed deep`)
        }
        if (path.length === 1 && action !== 'select') {
          throw new Error(`the stateful Supabase double cannot read \`eq(${column}, …)\` in a write (\`${action}\`): a dotted column filters a select's embed`)
        }
        if (path.length === 1)
          embedFilters.push({ relation, column: path[0]!, value })
        else
          filters.push(row => rowValue(row, column) === value)
        recordCall('eq', column, value)
        return chain
      },
      lte: (column: string, value: unknown) => {
        // The request clear's guard (#237): `sync_requested_at` at most
        // the bound, compared as Postgres would — numerically for numbers,
        // as a string for an ISO timestamp.
        filters.push((row) => {
          const cell = rowValue(row, column)
          return cell != null && compareValues(cell, value) <= 0
        })
        recordCall('lte', column, value)
        return chain
      },
      gt: (column: string, value: unknown) => {
        // The batch page's keyset cursor (#239): `id` greater than the
        // last id a page returned, compared as Postgres would —
        // numerically for numbers.
        filters.push((row) => {
          const cell = rowValue(row, column)
          return cell != null && compareValues(cell, value) > 0
        })
        recordCall('gt', column, value)
        return chain
      },
      neq: (column: string, value: unknown) => {
        filters.push(row => rowValue(row, column) !== value)
        recordCall('neq', column, value)
        return chain
      },
      not: (column: string, operator: string, value: unknown) => {
        if (operator !== 'is') {
          throw new Error(`the stateful Supabase double cannot read \`not(${column}, ${operator}, …)\``)
        }
        filters.push(row => rowValue(row, column) !== value)
        recordCall('not', column, operator, value)
        return chain
      },
      or: (filter: string) => {
        orGroups.push(splitTopLevel(filter).map(parseOrCondition))
        recordCall('or', filter)
        return chain
      },
      order: (column: string, queryOptions?: { ascending?: boolean }) => {
        orderedBy = { column, ascending: queryOptions?.ascending ?? true }
        recordCall('order', column, queryOptions)
        return chain
      },
      limit: (count: number) => {
        limitCount = count
        recordCall('limit', count)
        return chain
      },
      single: () => Promise.resolve(first()),
      maybeSingle: () => Promise.resolve(first()),
      then: (resolve: (value: unknown) => unknown) => Promise.resolve(resolve(run())),
    }
    return chain
  }

  const client = {
    schema: () => client,
    from: (name: string) => {
      recordCall('from', name)
      return table(name)
    },
    rpc: (name: string, params?: unknown) => {
      recordCall('rpc', name, params)
      // The default answer is what `acquire_sync_lock` answers now: the
      // lock's `locked_at` as an ISO string, the database's clock's word for
      // "acquired".
      const response = options?.rpc ? options.rpc[rpcIndex++] : { data: new Date().toISOString(), error: null }
      if (!response) {
        throw new Error(`the stateful Supabase double has no rpc answer left for \`${name}\``)
      }
      return Promise.resolve(response)
    },
  }

  return {
    rows: (name: string) => store[name] ?? [],
    calls,
    supabase: client as unknown as SupabaseClient<Database>,
  }
}

/**
 * Creates a mock ServerSupabaseClient layer.
 */
export function createMockServerSupabaseClientLayer(clientOverrides?: Parameters<typeof createMockSupabaseClient>[0]) {
  const mockClient = createMockSupabaseClient(clientOverrides)
  return {
    mockClient,
    layer: Layer.succeed(
      ServerSupabaseClient,
      (_event: H3Event<EventHandlerRequest>) => Effect.succeed(mockClient as any),
    ),
  }
}

/**
 * Creates a mock ServerSupabaseClaims layer.
 */
export function createMockServerSupabaseClaimsLayer(user: typeof mockSupabaseUser | null = mockSupabaseUser) {
  return Layer.succeed(
    ServerSupabaseClaims,
    (_event: H3Event<EventHandlerRequest>) => Effect.succeed(user as any),
  )
}

// ============================================================================
// H3 Event Mock
// ============================================================================

/**
 * Creates a minimal mock H3 event for testing server handlers.
 */
export function createMockEvent(overrides?: {
  params?: Record<string, string>
  body?: unknown
  method?: string
}): H3Event<EventHandlerRequest> {
  return {
    node: {
      req: { method: overrides?.method || 'GET', url: '/test', headers: {} },
      res: { statusCode: 200, setHeader: vi.fn(), end: vi.fn() },
    },
    context: {
      params: overrides?.params || {},
    },
    _body: overrides?.body,
  } as unknown as H3Event<EventHandlerRequest>
}

// ============================================================================
// Effect Test Utilities
// ============================================================================

/**
 * Asserts that an Effect exits with a failure.
 */
export function expectFailure<E, A>(
  exit: Exit.Exit<A, E>,
  assertionFn: (error: E) => void,
): void {
  if (Exit.isSuccess(exit)) {
    throw new Error('Expected failure but got success')
  }
  // One reason, as v3's lone `Fail` or `Die` node: a cause that holds
  // more than one is not what these tests expect.
  const reason = exit.cause.reasons.length === 1 ? exit.cause.reasons[0] : undefined
  if (reason && Cause.isFailReason(reason)) {
    assertionFn(reason.error)
  }
  else if (reason && Cause.isDieReason(reason)) {
    throw new Error(`Effect died with defect: ${reason.defect}`)
  }
  else {
    throw new Error(`Unexpected cause: ${Cause.pretty(exit.cause)}`)
  }
}

/**
 * A captured line's level in capitals (`INFO`, `WARN`), as the tests have
 * always written it: v3 named a level by such a label, v4 by `'Info'`.
 */
const LOG_LEVEL_LABELS: Record<LogLevel.LogLevel, Uppercase<LogLevel.LogLevel>> = {
  All: 'ALL',
  Fatal: 'FATAL',
  Error: 'ERROR',
  Warn: 'WARN',
  Info: 'INFO',
  Debug: 'DEBUG',
  Trace: 'TRACE',
  None: 'NONE',
}

/**
 * Every log line a run wrote, at debug level and above, captured in place of
 * the default logger as `[LEVEL] message key=value …`.
 */
export function createLogCaptureLayer(messages: string[]): Layer.Layer<never> {
  const logger = Logger.make(({ logLevel, message, fiber }) => {
    const messageString = (Array.isArray(message) ? message : [message])
      .map(part => typeof part === 'string' ? part : JSON.stringify(part))
      .join(' ')
    const annotationString = Object.entries(fiber.getRef(References.CurrentLogAnnotations))
      .map(([key, value]) => `${key}=${JSON.stringify(value)}`)
      .join(' ')
    messages.push(annotationString.length > 0
      ? `[${LOG_LEVEL_LABELS[logLevel]}] ${messageString} ${annotationString}`
      : `[${LOG_LEVEL_LABELS[logLevel]}] ${messageString}`)
  })

  return Layer.merge(
    Logger.layer([logger]),
    Layer.succeed(References.MinimumLogLevel, 'Debug'),
  )
}

/**
 * The context {@link createLogCaptureLayer} builds, for code that runs an
 * effect from a plain callback with `Effect.runSyncWith`.
 */
export function createLogCaptureContext(messages: string[]) {
  return Effect.runSync(Effect.context<never>().pipe(Effect.provide(createLogCaptureLayer(messages))))
}

/**
 * Asserts the failure is an instance of `errorType`, then hands it to
 * `assertionFn` narrowed to that class so its own fields can be read.
 */
export function expectFailureOf<A, E, T>(
  exit: Exit.Exit<A, E>,
  errorType: abstract new (...args: never[]) => T,
  assertionFn: (error: E & T) => void,
): void {
  expectFailure(exit, (error) => {
    expect(error).toBeInstanceOf(errorType)
    // `toBeInstanceOf` has already thrown if it is not one; this narrows.
    if (error instanceof errorType)
      assertionFn(error)
  })
}

/**
 * Asserts that an Effect exits with success.
 */
export function expectSuccess<E, A>(
  exit: Exit.Exit<A, E>,
  assertionFn: (value: A) => void,
): void {
  if (Exit.isFailure(exit)) {
    throw new Error(`Expected success but got failure: ${JSON.stringify(exit.cause)}`)
  }
  assertionFn(exit.value)
}
