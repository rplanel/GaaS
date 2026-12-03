import type { LogLevel } from 'effect'
import type { GalaxyDataset, GalaxyHistoryDetailed, GalaxyInvocation, GalaxyTool, GalaxyVersion, GalaxyWorkflow, GalaxyWorkflowsItem, HistoryStateDetails, HistoryStateIds, InvocationJobsSummary, ShowFullJobResponse } from '../src/types'
import { Cause, Effect, Exit, Layer, Logger, Option, References } from 'effect'
import { GalaxyFetch } from '../src/galaxy'

// ============================================================================
// Test Fixtures - Reusable Mock Data
// ============================================================================

export const mockGalaxyTool: GalaxyTool = {
  model_class: 'Tool',
  id: 'test-tool-id',
  name: 'Test Tool',
  version: '1.0.0',
  description: 'A test tool',
  edam_operations: [],
  edam_topics: [],
  tool_shed_repository: {
    name: 'test-repo',
    owner: 'test-owner',
    changeset_revision: 'abc123',
    tool_shed: 'toolshed.g2.bx.psu.edu',
  },
  inputs: [],
  outputs: [],
}

export const mockGalaxyDataset: GalaxyDataset = {
  dataset_id: 'test-dataset-id',
  type: 'txt',
  extension: 'txt',
  purged: false,
  deleted: false,
  name: 'Test Dataset',
  file_size: 1024,
  tags: [],
  resubmitted: false,
  create_time: '2024-01-01T00:00:00.000Z',
  state: 'ok',
  creating_job: 'test-job-id',
  visible: true,
  history_id: 'test-history-id',
  accessible: true,
  uuid: 'test-uuid',
  metadata_comment_lines: 0,
  metadata_data_lines: 100,
  misc_blurb: null,
  peek: null,
}

export const mockComplexTool: GalaxyTool = {
  ...mockGalaxyTool,
  id: 'complex-tool',
  name: 'Complex Analysis Tool',
  inputs: [
    {
      model_class: 'DataToolParameter',
      name: 'input_file',
      label: 'Input dataset',
      argument: '',
      help: 'Select an input file',
      refresh_on_change: false,
      optional: false,
      hidden: false,
      is_dynamic: false,
      type: 'data',
      value: { values: [] },
      extensions: ['fasta', 'fastq'],
      edam: { edam_formats: [], edam_data: [] },
      multiple: false,
      options: { hda: [], hdca: [] },
    },
  ],
  outputs: [
    {
      model_class: 'ToolOutput',
      name: 'output_file',
      format: 'tabular',
      label: 'Results',
      hidden: false,
      output_type: 'data',
      count: 1,
    },
  ],
}

const emptyStateIds: HistoryStateIds = {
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
}

const emptyStateDetails: HistoryStateDetails = {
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
}

export const mockGalaxyHistory: GalaxyHistoryDetailed = {
  model_class: 'History',
  id: 'test-history-id',
  name: 'Test History',
  deleted: false,
  purged: false,
  published: false,
  annotation: '',
  tags: [],
  contents_url: '/api/histories/test-history-id/contents',
  size: 0,
  user_id: 'user-1',
  create_time: '2024-01-01T00:00:00.000Z',
  update_time: '2024-01-01T00:00:00.000Z',
  importable: false,
  slug: null,
  username_and_slug: null,
  genome_build: null,
  state: 'ok',
  state_ids: { ...emptyStateIds },
  state_details: { ...emptyStateDetails },
  hid_counter: 1,
  empty: true,
}

export const mockGalaxyWorkflow: GalaxyWorkflow = {
  model_class: 'StoredWorkflow',
  id: 'test-workflow-id',
  name: 'Test Workflow',
  create_time: new Date('2024-01-01'),
  update_time: new Date('2024-01-01'),
  published: false,
  importable: false,
  deleted: false,
  hidden: false,
  tags: [],
  latest_workflow_uuid: 'uuid-123',
  url: '/api/workflows/test-workflow-id',
  owner: 'test-owner',
  inputs: {},
  annotation: null,
  license: null,
  creator: null,
  source_metadata: null,
  steps: {},
  version: 1,
}

export const mockGalaxyWorkflowsItem: GalaxyWorkflowsItem = {
  model_class: 'StoredWorkflow',
  id: 'test-workflow-id',
  name: 'Test Workflow',
  create_time: new Date('2024-01-01'),
  update_time: new Date('2024-01-01'),
  published: false,
  importable: false,
  deleted: false,
  hidden: false,
  tags: [],
  latest_workflow_uuid: 'uuid-123',
  annotation: null,
  url: '/api/workflows/test-workflow-id',
  owner: 'test-owner',
  source_metadata: null,
  number_of_steps: 3,
  show_in_tool_panel: false,
}

export const mockGalaxyInvocation: GalaxyInvocation = {
  model_class: 'WorkflowInvocation',
  id: 'test-invocation-id',
  state: 'scheduled',
  update_time: '2024-01-01T00:00:00.000Z',
  create_time: '2024-01-01T00:00:00.000Z',
  workflow_id: 'test-workflow-id',
  history_id: 'test-history-id',
  uuid: 'invocation-uuid-123',
  steps: [],
}

export const mockGalaxyInvocationJobsSummary: InvocationJobsSummary = {
  model: 'WorkflowInvocation',
  id: 'test-invocation-id',
  states: { ok: 1 },
  populated_state: 'ok',
}

export const mockGalaxyJob: ShowFullJobResponse = {
  model_class: 'Job',
  id: 'test-job-id',
  state: 'ok',
  create_time: '2024-01-01T00:00:00.000Z',
  update_time: '2024-01-01T00:00:00.000Z',
  tool_id: 'test-tool-id',
  params: {} as Record<string, never>,
}

export const mockGalaxyVersion: GalaxyVersion = {
  version_major: '23',
  version_minor: '1',
}

// ============================================================================
// Layer Factories - Reusable Test Dependencies
// ============================================================================

/**
 * Type alias for the GalaxyFetch service
 */
type GalaxyFetchService = GalaxyFetch['Service']

/**
 * Creates a mock GalaxyFetch layer that returns a successful response.
 */
export function createSuccessLayer<T>(response: T): Layer.Layer<GalaxyFetch> {
  return Layer.effect(
    GalaxyFetch,
    Effect.sync(() =>
      (async () => response) as unknown as GalaxyFetchService,
    ),
  )
}

/**
 * Creates a mock GalaxyFetch layer that fails with an error.
 */
export function createFailureLayer(error: Error): Layer.Layer<GalaxyFetch> {
  return Layer.succeed(
    GalaxyFetch,
    (async () => {
      throw error
    }) as unknown as GalaxyFetchService,
  )
}

/**
 * A Galaxy that refuses an upload, and every other request too: `api/tools/fetch`
 * rejects with `refusal`, anything else with a 502. `paths` lists every
 * request sent, so a test sees a history removal the upload should not send,
 * and a removal sent anyway fails rather than succeeding unseen (#267).
 */
export function createUploadRefusingLayer(
  refusal: Error = Object.assign(new Error('Galaxy refused the upload'), { statusCode: 400 }),
): Layer.Layer<GalaxyFetch> & { paths: string[] } {
  const paths: string[] = []
  const layer = Layer.succeed(
    GalaxyFetch,
    (async (path: string) => {
      paths.push(path)
      if (path === 'api/tools/fetch')
        throw refusal
      throw Object.assign(new Error('Galaxy is down'), { statusCode: 502 })
    }) as unknown as GalaxyFetchService,
  )
  return Object.assign(layer, { paths })
}

/**
 * Creates a mock GalaxyFetch layer that fails with a HTTP 503 Service Unavailable error.
 * This triggers the toGalaxyServiceUnavailable mapping in Promise wrappers.
 */
export function createServiceUnavailableLayer(): Layer.Layer<GalaxyFetch> {
  return createFailureLayer(
    Object.assign(new Error('Service Unavailable'), { statusCode: 503 }),
  )
}

/**
 * Creates a mock GalaxyFetch layer that fails with a specific HTTP status code.
 */
export function createHttpErrorLayer(
  statusCode: number,
  statusText: string,
): Layer.Layer<GalaxyFetch> {
  const error = Object.assign(new Error(`${statusCode} ${statusText}`), {
    statusCode,
  })
  return createFailureLayer(error)
}

/**
 * A captured line's level in capitals (`INFO`, `WARN`), which is how the
 * tests have always written it: v3 named a level by such a label, v4 by
 * the string `'Info'`.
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
 * Creates a test layer that captures all log output at Debug level and above.
 * Pushes formatted strings `[LEVEL] message key=value ...` into the provided array.
 */
export function createLogCaptureLayer(messages: string[]): Layer.Layer<never> {
  const logger = Logger.make(({ logLevel, message, fiber }) => {
    const level = LOG_LEVEL_LABELS[logLevel]
    const annotationString = Object.entries(fiber.getRef(References.CurrentLogAnnotations))
      .map(([key, value]) => `${key}=${JSON.stringify(value)}`)
      .join(' ')
    const formatted = annotationString.length > 0
      ? `[${level}] ${String(message)} ${annotationString}`
      : `[${level}] ${String(message)}`
    messages.push(formatted)
  })

  return debugLoggerLayer(logger)
}

/** The logger as the only one, with debug entries let through. */
function debugLoggerLayer(logger: Logger.Logger<unknown, void>): Layer.Layer<never> {
  return Layer.merge(
    Logger.layer([logger]),
    Layer.succeed(References.MinimumLogLevel, 'Debug'),
  )
}

/** One entry captured by {@link createLogEntryCaptureLayer}. */
export interface CapturedLogEntry {
  level: Uppercase<LogLevel.LogLevel>
  message: string
  annotations: Record<string, unknown>
  /** The pretty cause, only when the line was logged with a non-empty one. */
  cause?: string
}

/**
 * Creates a test layer that records every entry Effect's logger receives at
 * Debug level and above, structured rather than formatted. Use it to assert on
 * the level and the annotations a log carries; use `createLogCaptureLayer`
 * when you want the rendered line instead.
 */
export function createLogEntryCaptureLayer(entries: CapturedLogEntry[]): Layer.Layer<never> {
  const logger = Logger.make(({ logLevel, message, fiber, cause }) => {
    entries.push({
      level: LOG_LEVEL_LABELS[logLevel],
      message: Array.isArray(message) ? message.map(String).join(' ') : String(message),
      annotations: { ...fiber.getRef(References.CurrentLogAnnotations) },
      ...(cause.reasons.length === 0 ? {} : { cause: Cause.pretty(cause) }),
    })
  })

  return debugLoggerLayer(logger)
}

/** The options an effect handed to `$fetch`, as far as tests read them. */
export interface TrackedFetchOptions {
  method?: string
  query?: Record<string, unknown>
  body?: Record<string, unknown>
}

/**
 * Creates a mock GalaxyFetch layer that tracks the last request URL and the
 * options it was made with. Useful for verifying correct API calls: the URL
 * says which resource, the options say how (method, query, body).
 */
export function createUrlTrackingLayer<T>(
  response: T,
): Layer.Layer<GalaxyFetch> & { getLastUrl: () => string, getLastOptions: () => TrackedFetchOptions | undefined } {
  let lastUrl = ''
  let lastOptions: TrackedFetchOptions | undefined

  const fetchMock = async (url: string, options?: TrackedFetchOptions) => {
    lastUrl = url
    lastOptions = options
    return response
  }

  const layer = Layer.succeed(
    GalaxyFetch,
    fetchMock as unknown as GalaxyFetchService,
  )

  return Object.assign(layer, {
    getLastUrl: () => lastUrl,
    getLastOptions: () => lastOptions,
  })
}

// ============================================================================
// Test Utilities
// ============================================================================

/**
 * One request a {@link createRequestHoldingLayer} stand-in saw: the URL,
 * the `AbortSignal` it was handed, whether that signal was already aborted
 * when the request was sent, and whether the stand-in held the request open
 * or answered it.
 */
export interface SeenRequest {
  readonly url: string
  readonly signal: AbortSignal | undefined
  readonly abortedWhenSent: boolean
  readonly held: boolean
}

/**
 * Creates a mock GalaxyFetch layer that holds requests open: it answers any
 * request whose URL is in `answers` with that URL's value, and holds every
 * other request open until its signal aborts, as a request in flight does.
 * Use it to assert that an interrupted call aborts its HTTP request (#246):
 * a request the interruption aborted was handed a live signal first, so a
 * wrapper that hands out a dead one does not pass for an aborting one.
 */
export function createRequestHoldingLayer(answers: Record<string, unknown> = {}): Layer.Layer<GalaxyFetch> & { requests: SeenRequest[] } {
  const requests: SeenRequest[] = []

  const fetchMock = async (url: string, options?: { signal?: AbortSignal }) => {
    requests.push({
      url,
      signal: options?.signal,
      abortedWhenSent: options?.signal?.aborted ?? false,
      held: !(url in answers),
    })
    if (url in answers) {
      return answers[url]
    }
    return await new Promise<never>((_resolve, reject) => {
      options?.signal?.addEventListener('abort', () => reject(new Error('aborted')))
    })
  }

  const layer = Layer.succeed(
    GalaxyFetch,
    fetchMock as unknown as GalaxyFetchService,
  )

  return Object.assign(layer, { requests })
}

/**
 * Asserts that an Effect exits with a failure containing the expected error.
 * More idiomatic than Effect.runPromiseExit + manual Exit.isFailure check.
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
 * Asserts that an Effect exits with success containing the expected value.
 */
export function expectSuccess<E, A>(
  exit: Exit.Exit<A, E>,
  assertionFn: (value: A) => void,
): void {
  if (Exit.isFailure(exit)) {
    const error = Exit.match(exit, {
      onFailure: cause => Option.getOrElse(
        Cause.findErrorOption(cause),
        () => new Error(`Unexpected cause: ${Cause.pretty(cause)}`),
      ),
      onSuccess: () => undefined,
    })
    throw new Error(`Expected success but got failure: ${error}`)
  }
  assertionFn(exit.value)
}

// ============================================================================
// Constants for Common Error Messages
// ============================================================================

export const ERROR_MESSAGES = {
  NETWORK_REFUSED: 'Network error: Connection refused',
  TIMEOUT: 'Request timeout after 5000ms',
  NOT_FOUND: '404 Not Found',
  FORBIDDEN: '403 Forbidden',
  SERVER_ERROR: '500 Internal Server Error',
  SERVICE_UNAVAILABLE: '503 Service Unavailable',
} as const

export const HTTP_STATUS_CODES = {
  OK: 200,
  NOT_FOUND: 404,
  FORBIDDEN: 403,
  SERVER_ERROR: 500,
  SERVICE_UNAVAILABLE: 503,
} as const
