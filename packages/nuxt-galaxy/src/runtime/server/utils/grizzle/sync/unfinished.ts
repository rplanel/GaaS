/**
 * The invocation states that leave an analysis unfinished whatever its
 * `is_sync` says. The schedule takes up those analyses, with every analysis
 * not yet synced (`tasks/galaxy/sync-analyses`), and so do the Sync
 * requests each Galaxy events connect makes (#310). It imports nothing, so
 * neither loads the other's code to read it.
 */
export const UNFINISHED_INVOCATION_STATES = ['new', 'requires_materialization', 'ready', 'scheduled', 'cancelling'] as const
