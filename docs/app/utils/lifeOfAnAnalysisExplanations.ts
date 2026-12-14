/**
 * What each node of the Life of an analysis chart opens when clicked: one or
 * two sentences in the glossary's words, and the docs page that covers the
 * step in depth. Links go to pages of this site, never to source files, which
 * move on every refactor. The chart takes its node ids from these keys, so a
 * node without an explanation does not typecheck.
 */
export interface StepExplanation {
  text: string
  // A route of this site, with a heading anchor where one section covers it
  to: string
  // The page, and its section, as the link reads
  linkText: string
}

const SERVER_START = { to: '/packages/nuxt-galaxy/server#starting-an-analysis', linkText: 'Server: Starting an Analysis' }
const SERVER_CHECKS = { to: '/packages/nuxt-galaxy/server#order-of-the-checks', linkText: 'Server: Order of the Checks' }
const SYNC_TERMINAL = { to: '/concepts/sync-contract#terminal-state-rules', linkText: 'Sync contract: Terminal-state rules' }
const SYNC_LOCK = { to: '/concepts/sync-contract#lock-semantics', linkText: 'Sync contract: Lock semantics' }
const SYNC = '/concepts/sync-contract'

export const lifeOfAnAnalysisExplanations = {
  // Browser
  'form': {
    text: 'The user picks a dataset for each input of the workflow, changes any parameter they want, and names the analysis. The start form refuses what the Galaxy release would refuse before it sends anything.',
    to: '/packages/nuxt-galaxy/replacing-the-ui-layer#starting-an-analysis',
    linkText: 'Replacing the UI layer: Starting an analysis'
  },
  'refused': {
    text: 'The start endpoint refused the request before anything outlived it, with the status on the arrow that led here. A history Galaxy created but GaaS could not record is removed from Galaxy again, and that answers 500.',
    ...SERVER_CHECKS
  },
  'discarded': {
    text: 'Uploading the input datasets, invoking or recording failed once the history existed, so the server removes the history from Galaxy and deletes its row before it answers with the error. A history an analysis row already references is kept.',
    ...SERVER_START
  },
  'page': {
    text: 'The analysis page opens on the id the start endpoint answered with. The user can ask it for a sync, and it listens to Realtime, so the analysis\'s state, jobs and outputs show without a reload.',
    to: '/packages/nuxt-galaxy/composables#usesupabaserealtime',
    linkText: 'Composables: useSupabaseRealtime'
  },
  'results': {
    text: 'The results view a developer wrote for the analysis\'s workflow, chosen by rung from the exact view down to the app-wide one. With none, the generic results view says the workflow has no dedicated results view yet.',
    to: '/packages/gaas-ui/results-views#which-view-applies-the-rungs',
    linkText: 'Results views: Which view applies'
  },

  // GaaS server
  'check-user': {
    text: 'The start endpoint reads the signed-in user from the session, and refuses a request with none with 401.',
    ...SERVER_CHECKS
  },
  'check-galaxy': {
    text: 'It asks Galaxy whether it is up, and refuses with 503 when Galaxy is down or under maintenance.',
    ...SERVER_CHECKS
  },
  'resolve-workflow': {
    text: 'It finds the workflow the request names. An id that names no workflow the caller may start is refused with 404.',
    ...SERVER_CHECKS
  },
  'refuse-retired': {
    text: 'No analysis can start on a retired version, so the endpoint refuses with 409. The version\'s earlier analyses and their results views are untouched.',
    to: '/packages/nuxt-galaxy/server#retiring-a-version',
    linkText: 'Server: Retiring a Version'
  },
  'check-datamap': {
    text: 'It compares the datamap with the inputs the workflow declares. A required input with no dataset, or a dataset for a step that takes none, is refused with 400 and a sentence naming the input. So is a Workflow parameter that is not optional and has no default, left with no value.',
    ...SERVER_CHECKS
  },
  'create-history': {
    text: 'The first thing created: a Galaxy history to hold the analysis\'s datasets, recorded as a history row in Supabase. Galaxy answering with no history is refused with 503.',
    to: '/packages/blendtype/histories-and-datasets#create-a-history',
    linkText: 'blendtype: Create a History'
  },
  'upload-inputs': {
    text: 'Each dataset the datamap names is copied from storage into the new history. The dataset on the user\'s Datasets page stays where it is.',
    to: '/packages/blendtype/histories-and-datasets#file-uploads',
    linkText: 'blendtype: File Uploads'
  },
  'invoke': {
    text: 'The server asks Galaxy to run the revision the version is pinned to, on the uploaded datasets and with the parameters the user changed. Galaxy answers with an invocation, which the server reads back. If Galaxy answers that read with something else, such as a maintenance page, the history is taken back out and the caller is answered with 503.',
    to: '/packages/blendtype/workflows#invoking-a-workflow',
    linkText: 'blendtype: Invoking a Workflow'
  },
  'record': {
    text: 'The analysis and its monitoring record are written together. Then, for each of its inputs, Galaxy\'s metadata of the dataset the input was given is written on that dataset\'s row, and a row for the input holds the dataset\'s state, both as Galaxy reports them then. The endpoint answers with the analysis id.',
    ...SERVER_START
  },

  // Supabase
  'history-row': {
    text: 'Supabase\'s record of the analysis\'s Galaxy history. The sync writes its state on it once the jobs and outputs are written: running, or ok once the analysis has ended. Only the analysis row\'s synced mark comes after it.',
    ...SYNC_TERMINAL
  },
  'input-datasets': {
    text: 'The datasets the user uploaded on their Datasets page, kept in Supabase storage. The start form offers them to the workflow\'s inputs.',
    to: '/packages/nuxt-galaxy/composables#useuploadfiletostorage',
    linkText: 'Composables: useUploadFileToStorage'
  },
  'analysis-row': {
    text: 'The analysis row holds the analysis\'s state, its datamap and its owner, and — while a sync the page asked for is not yet delivered — the stored sync request. A row for each of its inputs holds the state of the dataset the input was given, and that dataset\'s row Galaxy\'s metadata, which the start records and the sync brings up to date. Its monitoring record holds when it started, when it finished and its outcome, and outlives the analysis for usage statistics.',
    to: '/packages/nuxt-galaxy/server#usage-statistics-endpoints',
    linkText: 'Server: Usage Statistics Endpoints'
  },
  'output-datasets': {
    text: 'The sync\'s copies of the workflow outputs the analysis produced, in Supabase storage, so that a results view reads them from GaaS and never from Galaxy.',
    to: '/packages/gaas-ui/results-views#reading-the-files-themselves',
    linkText: 'Results views: Reading the files themselves'
  },
  'realtime': {
    text: 'Supabase Realtime tells the analysis page when the analysis\'s row, one of its jobs or one of its outputs changes, and the page reads them again. It only refreshes what is shown: every change is the sync task\'s.',
    to: `${SYNC}#realtime-display-only-contract`,
    linkText: 'Sync contract: Realtime display-only contract'
  },

  // Galaxy
  'galaxy-history': {
    text: 'The Galaxy history that holds the analysis\'s input datasets and everything its jobs produce.',
    to: '/packages/blendtype/histories-and-datasets#history-operations',
    linkText: 'blendtype: History Operations'
  },
  'galaxy-datasets': {
    text: 'The copies of the input datasets inside the history, which the invocation runs on.',
    to: '/packages/blendtype/histories-and-datasets#dataset-operations',
    linkText: 'blendtype: Dataset Operations'
  },
  'galaxy-invocation': {
    text: 'Galaxy\'s record of running the pinned revision for the analysis. It schedules the jobs of the workflow\'s steps.',
    to: '/packages/blendtype/monitoring#invocation-tracking',
    linkText: 'blendtype: Invocation Tracking'
  },
  'galaxy-jobs': {
    text: 'One job for each step that runs a tool, or one per element for a mapped step, each with its own state.',
    to: '/packages/blendtype/monitoring#job-monitoring',
    linkText: 'blendtype: Job Monitoring'
  },
  'galaxy-outputs': {
    text: 'The datasets the jobs produced, in the analysis\'s history, where the sync downloads them from.',
    to: '/packages/blendtype/histories-and-datasets#download-dataset',
    linkText: 'blendtype: Download Dataset'
  },

  // Sync task
  'sync-request': {
    text: 'The user asks for a sync on the analysis page. The endpoint checks that they own the analysis, stores the request on its row, then queues the same task the schedule runs, for that analysis alone. The stored request is what survives a dropped wake-up: a run already in flight cannot carry it, so the next run takes the analysis up and spends the request when its attempt finishes. When Galaxy offers its events, a Galaxy event about the analysis\'s history stores the same request and wakes the task, at most once a second and once any run in flight has ended, but only for an analysis whose last sync succeeded: a failing one keeps waiting out its retry delay. Each time the server connects to Galaxy\'s events, again after a drop included, it stores one on every unfinished analysis whose last sync succeeded, since Galaxy resends nothing it sent while disconnected.',
    to: `${SYNC}#on-demand-sync-path`,
    linkText: 'Sync contract: On-demand sync path'
  },
  'schedule': {
    text: 'Every 30 s, the sync task takes up, a page at a time, every analysis that is not yet synced or has not ended, unless a failed sync left it waiting out a retry delay — and every analysis with an unspent sync request, whatever its row says. While the server is connected to Galaxy\'s events, an unfinished analysis whose sync succeeded is taken up again only 5 min later by default (the safety net), since an event brings it in sooner; once the connection drops, every such analysis is taken up again at the next 30 s tick. A sync that found every job finished while Galaxy was still scheduling the invocation wakes the task again about 5 s later, for that analysis and every analysis with an unspent sync request.',
    to: `${SYNC}#paging-rules`,
    linkText: 'Sync contract: Paging rules'
  },
  'check-again': {
    text: 'Galaxy 26.1 does not announce an invocation finishing. So when a sync finds every job of an analysis finished while Galaxy is still scheduling its invocation, the task wakes itself about 5 s later and syncs that analysis again, while it is still due, with every analysis whose sync request is unspent. An analysis with a job still running waits for the schedule.',
    to: `${SYNC}#checking-again-after-the-last-job-308`,
    linkText: 'Sync contract: Checking again after the last job'
  },
  'take-lock': {
    text: 'Only one sync works on an analysis at a time: a sync that finds the lock held skips the analysis. A lock its sync never released expires after 7 minutes.',
    ...SYNC_LOCK
  },
  'read-invocation': {
    text: 'The sync reads the invocation from Galaxy, with every step\'s jobs and their states.',
    to: `${SYNC}#call-chain-and-injected-dependencies`,
    linkText: 'Sync contract: Call chain'
  },
  'set-outcome': {
    text: 'It writes the analysis\'s state on its row. Once the analysis has ended, it sets the outcome on the monitoring record. The row is not marked synced yet: that comes last.',
    ...SYNC_TERMINAL
  },
  'update-inputs': {
    text: 'It reads from Galaxy each dataset the analysis\'s inputs were given whose recorded state has not yet ended, and writes that state and Galaxy\'s metadata for it: line count, column types and names, blurb and peek. A dataset whose state had ended, at the start or at an earlier sync, already holds what Galaxy reported and is not read again. It writes no file: the file stays the one on the Datasets page.',
    to: `${SYNC}#effect-inputs-and-outputs`,
    linkText: 'Sync contract: Effect inputs and outputs'
  },
  'update-jobs': {
    text: 'For each step, it fetches from Galaxy only the jobs whose state or update time changed since the last sync, or that have no row yet, and writes their rows.',
    to: `${SYNC}#unchanged-jobs-are-not-fetched`,
    linkText: 'Sync contract: Unchanged jobs are not fetched'
  },
  'copy-outputs': {
    text: 'Still within the step, it downloads from Galaxy the workflow outputs the step produced and copies them into storage, as outputs of the analysis. A step that ran more than one job, such as a mapped step, has none copied.',
    to: `${SYNC}#effect-inputs-and-outputs`,
    linkText: 'Sync contract: Effect inputs and outputs'
  },
  'write-history': {
    text: 'It writes the history row: running, or ok and synced once the analysis has ended. Last, once the analysis has ended, it marks the analysis row synced, so a sync stopped before that point, by a failure or by the server shutting down, leaves the row for a later sync to take up again.',
    ...SYNC_TERMINAL
  },
  'release-lock': {
    text: 'It releases the lock, whether the sync succeeded or not. The attempt\'s finish has spent the request it was holding, if the page had asked for this sync: cleared from the analysis row when it is no later than the moment the attempt took the lock. The schedule takes the analysis up again until its row is synced and its state has ended — and sooner whenever a new request is stored, or about 5 s later when this attempt found every job finished and the invocation not.',
    ...SYNC_LOCK
  }
} satisfies Record<string, StepExplanation>

export type LifeOfAnAnalysisStepId = keyof typeof lifeOfAnAnalysisExplanations
