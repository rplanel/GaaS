/**
 * What `GalaxyWorkflowInput` lets a dataset input carry (#293), and that it
 * takes a workflow parameter's value bare (#324).
 *
 * It used to declare `dbid?: number`, a key of GaaS's own. Galaxy 22.05
 * ignores it; from 25.0 `DataRequestHda` is a strict model holding `src` and
 * `id` only, and 26.1 refuses an invocation whose dataset input carries
 * anything else. The type describes only what Galaxy takes, and this file
 * pins its exact keys, so a key Galaxy refuses does not come back unnoticed.
 *
 * `pnpm typecheck` checks this file. Vitest does not run it.
 */

import type { GalaxyWorkflowDatasetInput, GalaxyWorkflowInput } from '../src/types/workflow'

/** Structural equality, so the key set is exact and not a superset. */
type Equals<X, Y> = (<T>() => T extends X ? 1 : 2) extends (<T>() => T extends Y ? 1 : 2) ? true : false

const _inputKeysAreExactlyIdSrcUuid: Equals<keyof GalaxyWorkflowDatasetInput, 'id' | 'src' | 'uuid'> = true

/**
 * A `parameter_input` step's value goes under `inputs` as the value itself:
 * Galaxy 26.1 refuses a dict there ("workflow parameter inputs cannot be
 * dictionaries", `lib/galaxy/workflow/run_request.py`), and 22.05 reads the
 * bare value too.
 */
const _bareValues: GalaxyWorkflowInput = { 1: 5, 2: 'hg38', 3: true, 4: 0.5 }

const _datasetAndValueSideBySide: GalaxyWorkflowInput = { 0: { id: 'f2db41e1fa331b3e', src: 'hda' }, 1: 5 }
