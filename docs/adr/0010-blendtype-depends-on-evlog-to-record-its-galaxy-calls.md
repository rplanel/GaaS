---
status: accepted
date: 2026-11-11
---

# blendtype depends on evlog to record its Galaxy calls on the wide event

#41's logging plan has three steps. Step 1 moved blendtype onto plain `Effect.log*` (#245) and step 2 routed those lines onto the request's or the task's wide event through `EvlogLogger` (#250). What no step could do is say what blendtype *did*: how many Galaxy calls a request made, how long they took, which statuses came back, how many 429/503 retries `withRetry` made — retries that are silent today, so a call that succeeded after three looks like one that never retried — and, for a TUS upload, its session, size, retries and time to completion. Those totals live inside blendtype, where `GalaxyFetch`, `withRetry` and the TUS upload run: no consumer can rebuild them from the outside, because the consumer never sees the individual calls. Whoever wants the numbers would have to instrument every call again, once per consumer, and the second instrument to land would disagree with the first.

We decided two things:

- **blendtype depends on evlog**, and its Galaxy-call counters and TUS-upload fields go on the wide event from inside blendtype — option C of #41. The fields are written once, by the only place that sees the calls, for every consumer: under `nuxt-galaxy` they land on the request's or the sync task's wide event; standalone, evlog's `set()` is a no-op outside a unit of work, so blendtype behaves as before.
- **nuxt-galaxy keeps its own logger** (`evlogEffectLogger`, the bridge) over evlog's `loggerLayer()`. The spike that settled #250 measured why: `loggerLayer()` drops an error entry's message and writes no `requestLogs` line for it, and merges every error in one request into a single `error` field whose name, message and status can come from three different errors. It also writes neither the `effectCause` nor the `cause` field #45 settled, so a cause raised inside an effect would go unrecorded. Until evlog's adapter fixes those, the bridge stays.

## What the dependency takes

evlog goes into blendtype's `dependencies`, from the catalog, for `evlog/effect`'s `set()` and `EvlogLogger`. The import is static — every module reaches `galaxyCall.ts`, and `galaxyCall.ts` reaches `evlog/effect` — so it cannot be an optional peer, and a required peer would leave a pnpm consumer that installs blendtype alone with an unmet-peer warning and then `ERR_MODULE_NOT_FOUND` on the first import. A regular dependency installs it for everyone; the cost #41 named, that every standalone consumer installs evlog and a beta adapter, is accepted.

The catalog already holds one evlog version (`^2.35.1`, since #250), so every importer resolves the same one and the lockfile holds one evlog version — the criterion as #41 reworded it. At the snapshot level a host may still hold two physical copies, blendtype's beside nuxt-galaxy's, because pnpm keys a snapshot on the optional peers each importer resolves. The measurements behind this ADR (research note §4.3–§4.5) say that is safe:

- **The totals stay right.** `set()` cannot sum: a scalar set twice is replaced, arrays concatenate. The call wrapper keeps the totals instead — it reads the running values back through `EvlogLogger`'s `getContext()`, adds the call it just settled, and writes the whole object back in one synchronous step. Measured exact under parallel calls.
- **Copies interoperate.** evlog's config registry lives on `globalThis`, shared by every copy of one major, and `EvlogLogger` is looked up by its string key, so a logger provided by one copy is read and written by another. Two copies of effect 4.1.2 interoperate at runtime and in tsc.
- **Statuses stay bounded.** The wrapper counts statuses per code rather than keeping one entry per call, so a long Sync cannot grow the field without limit.

The coupling the beta brings stands: `evlog/effect` is marked beta, its exports and the fields it writes may change in a minor, and it imports `effect/http`, which Effect marks unstable — blendtype's evlog range and effect range have to move together. That is the stall condition #41 set for this step: if the adapter shifts, or the lockfile cannot hold one evlog version, blendtype falls back to plain `Effect.log*` (option B), which #245–#250 left standing and nothing would have to be undone.

## Considered options

- **Option A — every consumer instruments blendtype's calls itself.** Rejected: it is impossible without changing blendtype's surface, since `GalaxyFetch`, `withRetry` and the TUS upload run inside it, and it would multiply the same fields once per consumer.
- **Option B — plain `Effect.log*`, no evlog in blendtype.** The fallback if this step stalls, not the decision: the totals would then reach the event as per-call log annotations at best, with no place to keep a sum, and the retries and the upload's numbers would stay silent. Nothing of #245–#250 would have to be undone if we had to stop here.
- **Option D — evlog as a peer dependency of blendtype.** Rejected: it would buy one physical evlog copy in a real app, but at the cost of a mandatory install step for every standalone consumer and a poorer failure mode than a regular dependency gives — the version mismatch the peer would catch at install is one the registry tolerates across copies of the same major (measured), while a consumer pinned to another major loads two majors, which evlog itself warns against.
- **Replacing the bridge with `loggerLayer()` now that blendtype provides the fields.** Rejected on the measurements above: the field-writing this ADR adds does not change what an error entry does under `loggerLayer()`, and the bridge keeps the message, the per-error shape and the `effectCause`/`cause` fields the spec settled.

## Consequences

- **The rule "blendtype never imports evlog" is gone.** The root `AGENTS.md` and `packages/blendtype/AGENTS.md` carry the new rule: lines still go through `Effect.log*` with annotations, and the wide event's Galaxy fields go through `evlog/effect`'s `set()` and `EvlogLogger`.
- **`docs/LOGGING-SPEC.md` defines the fields**: `galaxy.calls` (`count`, `retries`, `totalMs`, `slowestMs`, `timeouts`, `statuses` per code) and `galaxy.upload` (`sessionId`, `bytes`, `retries`, `durationMs`), both under the `galaxy.*` namespace server routes already reserve.
- **Every blendtype consumer installs evlog** 2.35.x, and every app on `nuxt-galaxy` already has it.
- **Revisit trigger**: evlog 3.0, or an adapter change that fixes the error-entry shape #250 measured. Then the bridge may shrink to `loggerLayer()`, and this ADR's second decision is re-opened with it.
