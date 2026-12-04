/**
 * What `GalaxyWorkflowInput` lets a dataset input carry (#293).
 *
 * It used to declare `dbid?: number`, a key of GaaS's own. Galaxy 22.05
 * ignores it; from 25.0 `DataRequestHda` is a strict model holding `src` and
 * `id` only, and 26.1 refuses an invocation whose dataset input carries
 * anything else. The type describes only what Galaxy takes, and this file
 * pins its exact keys, so a key Galaxy refuses does not come back unnoticed.
 *
 * `pnpm typecheck` checks this file. Vitest does not run it.
 */

import type { GalaxyWorkflowInput } from '../src/types/workflow'

/** Structural equality, so the key set is exact and not a superset. */
type Equals<X, Y> = (<T>() => T extends X ? 1 : 2) extends (<T>() => T extends Y ? 1 : 2) ? true : false

const _inputKeysAreExactlyIdSrcUuid: Equals<keyof GalaxyWorkflowInput[string], 'id' | 'src' | 'uuid'> = true
