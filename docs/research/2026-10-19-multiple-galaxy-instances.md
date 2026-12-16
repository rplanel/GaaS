# Several Galaxy instances in GaaS: running analyses and reproducibility

Research note, 2026-10-19. A read-only investigation for a later design session, so nothing here is decided.

**A postscript of 2026-12-16 revises what the note's conclusions rest on:** Pasteur's Galaxy was upgraded to 26.1.2 on 2026-12-10. Read it, at the end of the note, before acting on anything that leans on the upgrade: section 1, section 3.4's case against I4, section 4.3's case against W3, section 6, and questions 1 and 13 of section 7.

Citation conventions:

- GaaS code is cited as `path:line` from the repository root, at `a0e911c71a`. Files under `packages/nuxt-galaxy/src/runtime/server/` are cited relative to that directory, so `utils/health.ts` is `packages/nuxt-galaxy/src/runtime/server/utils/health.ts`.
- Galaxy code is cited as `lib/galaxy/...:line @ release_X`. It was read from the local checkout `~/projects/galaxy/galaxy.org` with `git show origin/release_X:path`.
- Web sources are linked where they are used and listed again in section 8.
- **Unverified** marks a claim that no primary source confirmed.
- **Inferred** marks a conclusion drawn from source that was read but never run against a live instance.

## 1. The question, and a short answer

> "I would like to evaluate a way for GaaS to define multiple Galaxy instances that can be set by an admin. How will it work to run analysis (workflow)? What about the reproducibility?"

**Defining instances.**
- The database is already shaped for it. `galaxy.instances` exists, and `galaxy.user` ties each Galaxy account to one instance. A version and an analysis can already reach their instance through that account.
- What assumes one instance is the configuration and the code around it: one URL, one key and one email; one Galaxy client; health, the release reading, the upload mode and the sync, each made once for the whole application; and a few identifiers stored without their instance (section 2).
- Letting an administrator add an instance means storing a service account's API key somewhere other than the environment. That key is full access to every GaaS user's data on that instance, so where it lives is the main decision (section 3).

**Running an analysis.**
- The inputs are the easy part: GaaS already copies a user's datasets from Supabase storage into a fresh Galaxy history for every analysis, so nothing ties them to one Galaxy.
- The hard part is the workflow. A version today is one revision of one stored workflow on one instance (ADR 0004). Running the same version on two instances means either two versions, or a version with one *placement* per instance, which reopens that ADR (section 4.3).
- Tools must be checked on each instance. On both 22.05 and 26.1, Galaxy refuses a Tool Shed tool that is missing at its pinned version, but it silently runs another version of a **built-in** tool, contrary to what GaaS's comments say (section 4.4).
- Every release difference that GaaS handles once today becomes a decision for each analysis, on the release of the instance it runs on. Examples are the revision pin, a no-op before 24.1, and the 24.2 refusal of required inputs left unconnected (section 4.7).

**Reproducibility.**
- Galaxy records what ran per job, but not all of it is readable by an ordinary account. The tool version is in job show only from 24.0, and the container metric only from 24.2. Container builds and the content behind reference data are not readable at all.
- Its RO-Crate export (23.0 and later) records the shape of an invocation, not its environment.
- So "the same result on another instance" cannot be guaranteed. GaaS can promise, and compute, a **documented difference**: the same definition, inputs and parameters, on a recorded instance and release, with every detectable difference listed.

**A simpler route may fit.** If the need is more compute rather than another server, one Galaxy with Pulsar or TPV does it with no change to GaaS and less divergence (section 6). The one near-term need that only several instances meet is running 22.05 and 26.x side by side during the upgrade.

Sixteen open questions for Rémi end the note (section 7).

## 2. What GaaS assumes today

### 2.1 What is already shaped for several instances

ADR 0004 left the door open on purpose (`docs/adr/0004-versions-are-labels-gaas-publishes-for-one-revision.md:24`), and the schema shows it:

- **An instances table already exists.** `galaxy.instances` has a unique `url` and a `name` (`packages/nuxt-galaxy/src/runtime/server/db/schema/galaxy/instances.ts:11-25`).
- **So does a per-instance account table.** `galaxy.user` holds an `email` and an `instance_id`, unique together (`packages/nuxt-galaxy/src/runtime/server/db/schema/galaxy/users.ts:11-26`).
- **The seed already takes lists.** It accepts any number of instances and users and links them by URL (`packages/nuxt-galaxy/src/runtime/server/lib/seed.ts:20-33`, `:79-112`).
- **A version names its account, and so its instance.** It is unique on `(user_id, galaxy_id, revision)`, and the comment says `user_id` "names the Galaxy service user, hence the instance" (`packages/nuxt-galaxy/src/runtime/server/db/schema/galaxy/workflows.ts:45-48`; the same reasoning in `packages/nuxt-galaxy/src/runtime/server/utils/grizzle/workflows.ts:385-387`).
- **An analysis's instance can already be derived.** An analysis has one history (`db/schema/galaxy/analyses.ts:31`), the history has a `user_id` pointing at `galaxy.user` (`db/schema/galaxy/histories.ts:15`), and that row has the instance. The path is analysis → history → account → instance. The schema files are under `packages/nuxt-galaxy/src/runtime/server/db/schema/galaxy/`.
- **The tool-definition cache is already keyed by Galaxy URL.** See `packages/nuxt-galaxy/src/module.ts:90-93` and `packages/nuxt-galaxy/src/runtime/server/utils/grizzle/workflowTools.ts:233`, `:245`.
- **The permission enum already names `instances.*`.** It holds `instances.insert`, `instances.delete`, `instances.update` and `instances.select` (`packages/nuxt-galaxy/src/runtime/types/nuxt-galaxy.ts:279-291`), but no policy checks them. The latest migration dropped the "Admin can insert instances" policy (`packages/nuxt-galaxy/src/runtime/server/db/migrations/20261019120528_api_role_grants/migration.sql:15`).

### 2.2 What assumes exactly one instance

| # | Assumption | Where | What several instances need |
|---|---|---|---|
| 1 | The configuration holds one Galaxy URL, one API key and one account email. The URL is also published to the browser | `packages/nuxt-galaxy/src/module.ts:31-49`, `:193-195`, `:267-283`; `AGENTS.md:234` | A list of instances, or rows in a table (section 3) |
| 2 | There is one Galaxy client, built once and reused for every request | `packages/nuxt-galaxy/src/runtime/server/utils/galaxy.ts:4-17` | One client per instance, chosen by the row being acted on |
| 3 | Every request is refused if that one URL or key is missing | `packages/nuxt-galaxy/src/runtime/server/plugins/galaxy.server.ts:4-13` | A check per instance, not per request |
| 4 | "The current Galaxy user" is resolved from the configured URL and email | `packages/nuxt-galaxy/src/runtime/server/utils/grizzle/user.ts:53-72`, called by `getWorkflowEffect` (`utils/grizzle/workflows.ts:146-149`), `publishVersion` (`:300-331`), `addHistoryEffect` (`utils/grizzle/histories.ts:87-91`), `workflowDescriptionEffect` (`utils/grizzle/workflowDescription.ts:123-136`) and `api/db/workflows.post.ts:30` | Resolve the account from the version or analysis row instead |
| 5 | A version's name and label are unique across the whole application | `db/schema/galaxy/workflows.ts:44` | Decide whether one version can run on several instances (section 4.3) |
| 6 | Every `/api/galaxy/*` route reaches "the" Galaxy. `/api/galaxy/workflows` lists the account's whole stored-workflow list, hidden ones included | `packages/nuxt-galaxy/src/module.ts:385-430`; `utils/galaxyAccess.ts:71-79`; `api/galaxy/workflows.get.ts:18` | An instance in the path or the query, and a new access level for each route (the `endpoint-blast-radius` skill applies) |
| 7 | Health is one status, and maintenance windows have no instance. Starting an analysis is refused when "Galaxy" is down | `utils/health.ts:23-55`; `api/galaxy/health.get.ts:9-25`; `db/schema/galaxy/maintenanceWindows.ts:11-28`; `api/db/analyses.post.ts:39-46` | Health and maintenance per instance |
| 8 | The Galaxy release is read once for the whole application. The query key has no instance, and the Start form judges the 24.2 rule by it | `api/galaxy/instance.get.ts:10-25`; `packages/nuxt-galaxy/src/runtime/app/queries/galaxy/instance.ts:4-19`; `packages/ui/app/components/galaxy/workflow/InvokeForm.vue:366`, `:397` | The release of the instance the analysis will run on |
| 9 | The upload mode (Galaxy fetches a signed URL, or the server pushes the bytes) is one global switch | `packages/nuxt-galaxy/src/module.ts:73-81`; `utils/grizzle/datasets.ts:173-179` | A setting per instance, because whether Galaxy can reach Supabase storage depends on where it runs |
| 10 | One scheduled sync every 30 s, with one Galaxy client, works through the analyses one after another | `packages/nuxt-galaxy/src/module.ts:369`; `tasks/galaxy/sync-analyses.ts:35`, `:94-109` | A client per analysis, and a slow instance must not hold up the others (section 4.8) |
| 11 | `jobs.galaxy_id` is unique across the whole table | `db/schema/galaxy/jobs.ts:25` | Encoded ids are only unique per instance (section 3.5) |
| 12 | Monitoring records keep the invocation id and the stored workflow id, but not the instance, and they outlive both the analysis and the version | `db/schema/galaxy/analysisMonitoring.ts:36`, `:43`; `CONTEXT.md:113-115` | A snapshot of the instance on the monitoring record |
| 13 | The admin workflows page finds the instance row from the runtime URL. The Galaxy page shows one instance, and the Galaxy workflows page reads "All workflows available on the galaxy instance" | `packages/ui/app/pages/admin/workflows.vue:71-76`, `:229-234`; `packages/ui/app/pages/galaxy/index.vue:23`; `packages/ui/app/pages/galaxy/workflows/index.vue:31` | Pages that name an instance |
| 14 | The glossary says an analysis is "executed on the Galaxy instance", and a Galaxy release is "the release the Galaxy instance runs" | `CONTEXT.md:8`, `:39-41` | Glossary changes (section 3.6) |
| 15 | (added by the postscript, 2026-12-16) The Galaxy event stream is one connection to the one Galaxy, held by nuxt-galaxy's server. It wakes the sync but never replaces it (ADR 0012) | `plugins/galaxyEvents.server.ts:50`; `docs/adr/0012-the-sync-wakes-on-galaxy-events-and-keeps-polling.md:18`, read at `7ca354db68`, not at `a0e911c71a` | A connection per instance |

A leftover in passing: `playground/.env.example:27-30` carries a commented-out `GALAXY_URL_2`, `GALAXY_API_KEY_2` and `GALAXY_EMAIL_2` for usegalaxy.eu, but no code reads them.

### 2.3 Identity today: one Galaxy account per instance acts for everyone

GaaS users have no Galaxy account:

- **Each analysis gets a new history in the service account.** `addHistoryEffect` creates it there (`packages/nuxt-galaxy/src/runtime/server/utils/grizzle/histories.ts:87-115`).
- **The inputs are copied into that history from Supabase storage** (`utils/grizzle/datasets.ts:80-160`), and the outputs are copied back into storage by the sync (`utils/grizzle/sync/output.ts:121-170`).
- **Who sees what is enforced by GaaS, not Galaxy.** Row-level security on `owner_id` is the boundary (`db/schema/galaxy/analyses.ts:53-63`, `db/schema/galaxy/histories.ts:25-29`). The Galaxy API key is the boundary on the Galaxy side, which is why every `/api/galaxy/*` route is gated (`utils/galaxyAccess.ts:4-9`).

The model has one consequence for several instances: whatever Galaxy limits per user, it limits per service account, so all GaaS users share it. That covers quotas and concurrent jobs. Galaxy's sample job configuration limits a registered user to 2 active jobs (`lib/galaxy/config/sample/job_conf.sample.yml:1239-1244 @ release_26.1`; `job_conf.xml.sample_advanced:1182 @ release_22.05`). This is a sample value; Pasteur's real limit was not read.

### 2.4 What GaaS records about an analysis today

**The version row** holds:
- the revision index and its uuid;
- `definition`, the export taken at publish (`db/schema/galaxy/workflows.ts:21-32`).

The recorded fixtures show what that export carries on both releases:
- the workflow `uuid` and `version`;
- per step, `tool_id`, `tool_version`, `uuid`, and `tool_shed_repository` with `changeset_revision`, owner and Tool Shed.

The fixtures are `packages/ui/test/fixtures/galaxy-workflow/ccqtl-today/` (galaxy.pasteur.fr, 22.05.1) and three from usegalaxy.eu at 26.1.2.dev0.

**The analysis row** holds:
- the version and the revision index sent;
- the invocation id;
- the parameters and the datamap;
- Galaxy's invocation JSON, refreshed on each sync (`db/schema/galaxy/analyses.ts:26-46`; `utils/grizzle/sync/analysis.ts:338`).

**A job row** holds `tool_id`, the state, the exit code, stdout, stderr and `update_time` (`utils/grizzle/sync/job.ts:173-187`; `db/schema/galaxy/jobs.ts:9-29`).

**Nothing records:**
- which instance ran the analysis, except indirectly (section 2.1);
- the Galaxy release at invoke time;
- which revision actually ran. The stored invocation JSON carries it, but nothing compares it (#85);
- the tool version a job ran, and its dependency or container resolution;
- a checksum of the inputs.

## 3. Defining instances

### 3.1 Where an instance definition lives

| Option | Can an admin add one without a deploy? | Where the secret lives | Cost | Main risk |
|---|---|---|---|---|
| **A. Deploy configuration**: a list of `{ url, name, apiKey, email }` in `nuxt.config` or the environment, mirrored into `galaxy.instances` by the seed | No. Each instance is a configuration change and a restart | The environment, as today | Small: generalise items 1 to 4 of 2.2, keep the seed | Fails the requirement as stated ("set by an admin") |
| **B. A database table an administrator edits in GaaS**, with the key stored in an encrypted secret store (3.2) | Yes | The database, encrypted | Largest: an admin page and routes, secret storage, a connection test, per-instance clients built at runtime and dropped when a row changes | A secret in the database. Anyone who can read the decrypted view, or owns the database, holds every instance's key |
| **C. Hybrid**: an administrator edits the rows, and each row names an environment variable that holds its key | For everything except the secret | The environment | Medium | Half the requirement. Adding an instance still needs whoever holds the deploy secrets |

**Leaning: B, reached through C.**
- B is the only option that meets "set by an admin".
- C builds everything B needs except secret storage. It can ship first, then become B by moving where the key is read from.
- Against A: the seed already does A's job for bootstrapping (`packages/nuxt-galaxy/src/runtime/server/lib/seed.ts:72-112`), so A adds nothing except a restart for every instance.
- Against going straight to B: the secret store is the one irreversible risk, and it deserves its own decision.

### 3.2 How an instance's secret would be stored

**What the key is worth.** A service account's API key is full access to that Galaxy account, and so to every GaaS user's histories on that instance. If the account may also use `run_as` (3.4), the key acts as any user of that Galaxy. Galaxy accepts only the newest API key a user has: `newest_key = provided_key.user.api_keys[0]` (`lib/galaxy/managers/users.py:273-275 @ release_22.05`, `:362-364 @ release_26.1`). So creating a new key in Galaxy's UI breaks GaaS at once; it does not keep two valid keys.

**The plain column is ruled out.** It would sit in `galaxy.instances`, and every signed-in user can read every row of that table:
- the policy is `USING (true)` for `authenticated` (`db/schema/galaxy/instances.ts:19-23`);
- the latest migration grants `SELECT` on every `galaxy` table to `anon` and `authenticated` (`db/migrations/20261019120528_api_role_grants/migration.sql:33-34`).

**Two places it could go instead:**
- **Supabase Vault.** "anyone that has access to the view has access to decrypted secrets", and the key is "never stored in the database alongside the encrypted data" ([Supabase Vault](https://supabase.com/docs/guides/database/vault)).
  - The `vault` schema is not among the schemas GaaS exposes to the API (`packages/nuxt-galaxy/supabase/config.toml:13-19`).
  - The local config has `[db.vault]` commented out (`config.toml:56-57`).
  - **Unverified:** whether Vault is enabled on a self-hosted Supabase the way it is on Supabase's cloud.
- **A separate `galaxy` table with row-level security and no policy**, like `sync_locks` (`db/schema/galaxy/syncLocks.ts:5-8`), read only by the server.
  - The latest migration makes a new `galaxy` table service-role-only until a migration grants otherwise (the same migration, `:52-54`), so the safe default already holds.
  - The key would then sit unencrypted in the database and in its backups.

### 3.3 Admin-only editing under GaaS's roles

The pieces exist, and nothing connects them:
- The role comes from the JWT's `user_role` claim and is checked by `galaxy_rbac.authorize()` (`db/migrations/20260206115702_rbac_seed_and_functions/migration.sql:93-120`).
- The `instances.*` permissions are in the enum (2.1).
- Publishing a version is the existing pattern: the server writes through the administrator's own session, so a policy decides who may (`utils/grizzle/workflows.ts:417-437`, `db/schema/galaxy/workflows.ts:54-58`).
- An instance would be two halves:
  - The non-secret columns follow the publish pattern, under `instances.insert` and `instances.update` policies.
  - The secret goes through a server route that writes it with the service role and never returns it.
- New routes must be registered in `module.ts` and given a level in `galaxyAccess.ts`; `routes.test.ts` checks both directions (`utils/galaxyAccess.ts:27-35`).

**A connection test when the row is saved** is cheap, and works on both releases:
- `GET /api/version` is open and returns `version_major` (`lib/galaxy/managers/configuration.py:46-61 @ release_22.05`, `:45-52 @ release_26.1`).
- `GET /api/whoami` with the key returns the account (`lib/galaxy/webapps/galaxy/api/configuration.py:47 @ release_22.05`, `:52 @ release_26.1`), so GaaS can check the key belongs to the email it was given.

**Removing an instance: the schema refuses a used one, by accident.**
- Deleting an instance cascades to its `galaxy.user` rows (`db/schema/galaxy/users.ts:16`), and from there to that account's versions (`db/schema/galaxy/workflows.ts:31`).
- But `analyses.workflow_id` has no `ON DELETE` (`db/schema/galaxy/analyses.ts:32`), and neither has `histories.user_id` (`db/schema/galaxy/histories.ts:15`). So the database refuses to delete an instance that ever ran an analysis.

What is missing is a state, not a delete: an instance an administrator can take out of service while its analyses keep their pages. That is the instance-level counterpart of *Retired* for a version.

### 3.4 Whose identity runs the analysis on each instance

| Option | How it works | Galaxy facts | Security consequence | Where it can work |
|---|---|---|---|---|
| **I1. One service account per instance** (today, generalised) | GaaS holds one key per instance and runs every user's analyses as that account | Any release | One key per instance holds every GaaS user's data there. Galaxy sees one user: one quota, one concurrent-job limit, one history list | Any instance that gives GaaS an account |
| **I2. Each user's own API key, per instance** | The user pastes their key; GaaS stores it and calls Galaxy as them | The user must be able to reach the stored workflow: owner, admin, `importable`, or shared with them (`lib/galaxy/managers/workflows.py:276-290 @ release_22.05`, `:357-372 @ release_26.1`). Only the newest key works (3.2) | GaaS stores one full-access secret per user per instance. Revoking happens on Galaxy's side, so GaaS learns of it only when a call fails | Any instance |
| **I3. Service account plus `run_as`** | GaaS holds one key per instance and sends `run_as` with the Galaxy user id of the person it acts for | Gated by `api_allow_run_as`, a list of emails in Galaxy's config: `user_in_run_as_users = user and user.email in run_as_users` (`lib/galaxy/managers/users.py:369-376 @ release_22.05`, `:451-458 @ release_26.1`). **Not** gated by `allow_user_impersonation`, which only covers the admin UI's "log in as" (`lib/galaxy/webapps/galaxy/controllers/admin.py:887-890 @ release_22.05`; `config_schema.yml:2506-2511 @ release_22.05`). `run_as` is an encoded user id (`lib/galaxy/webapps/galaxy/api/__init__.py:168-185 @ release_26.1`), so GaaS keeps a Galaxy user id per GaaS user per instance. Creating those users is admin-only in effect (`api/users.py:215-235 @ release_22.05`; `:588-623 @ release_26.1`). The setting `allow_user_creation` was renamed `allow_local_account_creation` at 25.1 (`config_schema.yml:2825 @ release_25.1`) | The key can act as **any** user of that Galaxy, so leaking it compromises the whole instance, not one account | Only an instance whose administrators agree to list GaaS's account in `api_allow_run_as`, perhaps Pasteur's. A public server is unlikely to. **Unverified** for usegalaxy.eu: nobody asked them |
| **I4. The user's OIDC access token** | GaaS forwards a token from an identity provider that both GaaS and Galaxy trust | No bearer tokens on 22.05 through 23.2. From 24.0 for Keycloak-type backends: `KEYCLOAK_BACKENDS = {"custos", "cilogon", "keycloak"}` (`lib/galaxy/authnz/custos_authnz.py:44 @ release_24.0`). From 26.0 for any OIDC backend (`lib/galaxy/authnz/psa_authnz.py:446 @ release_26.1`). The user "should log into Galaxy at least once with this OIDC provider", and the token needs the `https://galaxyproject.org/api` scope prefix (`lib/galaxy/authnz/managers.py:471`, `:493-497 @ release_26.1`) | No long-lived secret is stored. Each user has their own identity and quota on Galaxy | Only from 24.0 or 26.0, so not Pasteur at 22.05. GaaS signs in through Supabase Auth, and whether it can hand an upstream provider's access token to the server and refresh it is **unverified** |

**Leaning: I1 everywhere as the baseline**, because it is what the schema and every code path already do. Then I3 on instances GaaS operates, if per-user accounting on Galaxy is wanted. Then I4 once every instance runs 26.0 or later and shares an identity provider with GaaS.
- Against I2: it makes GaaS a store of every user's full-access keys, and Galaxy's newest-key-only rule turns a routine key rotation into a silent outage.
- Against I3 everywhere: no public server will grant it.
- Against I4 now: Pasteur runs 22.05.

**The cost of I1 on a public server.** usegalaxy.eu's terms bind quotas to an account, and say that "attempts to subvert these limits by creating multiple accounts" "may result in termination of all associated accounts" ([usegalaxy.eu terms, effective 2026-09-07](https://usegalaxy-eu.github.io/gdpr/tos.html)). They say nothing about one account running jobs for many people. Whether that is acceptable is a question for the usegalaxy.eu administrators, not something the terms answer.

### 3.5 Identifiers that would need an instance next to them

**Encoded ids are per instance.**
- Galaxy encodes database ids with Blowfish keyed by the instance's `id_secret`: `IdEncodingHelper(id_secret=self.config.id_secret)` (`lib/galaxy/app.py:350 @ release_22.05`, `lib/galaxy/app/__init__.py:527 @ release_26.1`), and `Blowfish.new(smart_str(self.id_secret), mode=Blowfish.MODE_ECB)` (`lib/galaxy/security/idencoding.py:29-31 @ release_22.05`).
- The default secret is the same string on every instance: `default: USING THE DEFAULT IS NOT SECURE!` (`lib/galaxy/config/schemas/config_schema.yml:2379-2381 @ release_22.05`, `:2819-2821 @ release_26.1`).
- So two instances left on the default encode the same row number identically (inferred).
- Collisions are therefore expected, not theoretical, unless every instance sets its own secret. Development instances often do not.

| GaaS column | What it holds | Unique today | Instance reachable? | Change needed |
|---|---|---|---|---|
| `workflows.galaxy_id` | stored workflow id | with `user_id` and `revision` (`db/schema/galaxy/workflows.ts:48`) | yes, through `user_id` | none |
| `workflows.revision_uuid` | Galaxy `Workflow.uuid` | no | yes | none. Note that Galaxy keeps the uuid on import (4.3), so the same uuid on several instances is expected |
| `histories.galaxy_id` | history id | no | yes, through `user_id` | none |
| `analyses.galaxy_id` | invocation id | indexed only (`db/schema/galaxy/analyses.ts:52`) | yes, through the history | none |
| `jobs.galaxy_id` | job id | **yes, across the whole table** (`db/schema/galaxy/jobs.ts:25`) | yes, through the analysis | drop that unique; `unique(galaxy_id, analysis_id)` already exists (`db/schema/galaxy/jobs.ts:31`) |
| `datasets.galaxy_id` | dataset id | with `history_id` (`db/schema/galaxy/datasets.ts:56`) | yes | none |
| `datasets.uuid` | Galaxy `Dataset.uuid` | **yes** (`db/schema/galaxy/datasets.ts:50`) | yes | Low risk today. Galaxy keeps dataset uuids when it imports a history or invocation export (`lib/galaxy/model/store/__init__.py:455-457 @ release_22.05`), and makes them unique only from 24.1 (`lib/galaxy/model/__init__.py:4093 @ release_24.1`). So the same dataset could reach GaaS twice from two instances if GaaS ever moved histories between them |
| `analysis_monitoring.galaxy_invocation_id`, `galaxy_workflow_id` | ids | no | **no**, because the record outlives the analysis | snapshot the instance (name and URL) on the record |

The one identifier that does not depend on the instance is the Workflow revision's `uuid`. It is kept on import (4.3), but it is not unique in Galaxy: `uuid = Column(UUIDType, nullable=True)` with no constraint (`lib/galaxy/model/__init__.py:6845 @ release_22.05`, `:9015 @ release_26.1`). A lookup by uuid takes the first match with no user filter (`lib/galaxy/managers/workflows.py:239-245 @ release_22.05`). So a uuid labels content; it does not identify a stored workflow.

### 3.6 Glossary: proposed terms

These are **proposals**, not glossary entries, and `CONTEXT.md` is not edited here.

- **Instance** (proposed): *A Galaxy server an administrator has registered with GaaS. It has a name users read, a URL, and a service account GaaS acts as there. Every analysis runs on exactly one instance. Once an instance has analyses, it can be taken out of service but not deleted.* _Avoid_: Galaxy (alone, when one of several is meant), server, backend, endpoint. The word itself is not free: the glossary's *Repeat* uses *instance* for one bag of a repeated parameter group (`CONTEXT.md:103-105`), so accepting this term as written would leave the glossary with two meanings for one word. Q16 must rename one of the two, or qualify this one (as *Galaxy instance*).
- **Service account** (proposed): *The Galaxy account GaaS acts as on one instance, for every user. Its API key is the instance's secret.* The code already says "service account" (`utils/grizzle/user.ts:13-14`, `utils/galaxyAccess.ts:4`), and ADR 0004 says "Galaxy service user". The glossary has neither. _Avoid_: service user, bot, admin user.
- **Placement** (proposed, only if option W2 of 4.3 is chosen): *Where one version can run: one instance, and the stored workflow and revision that carry the version's definition there. A version has one placement per instance it can run on.* _Avoid_: copy (the glossary's *Publish* says "nothing is copied"), mirror, deployment, installation.
- **Entries that would change wording:**
  - *Analysis*: "executed on one instance".
  - *Galaxy release*: "the release an instance runs".
  - *State of a version*: a reading per placement.

## 4. Running a workflow across instances

### 4.1 The flow today

1. **An administrator publishes a version.**
   - The server exports the chosen revision as the service account (`utils/grizzle/workflows.ts:318`).
   - It checks that Galaxy holds every pinned tool at its version (`utils/grizzle/workflowTools.ts:93-104`).
   - It writes the row with the export as its snapshot (`utils/grizzle/workflows.ts:423-437`).
2. **A user starts an analysis** through `POST /api/db/analyses` (`api/db/analyses.post.ts`). The handler, in order:
   1. checks Galaxy's health (`:39-46`);
   2. resolves the version under the configured service account (`:52`, `utils/grizzle/workflows.ts:146-172`);
   3. checks the datamap (`:74`);
   4. creates a history (`:76`);
   5. uploads every input from Supabase storage into it (`:86-92`). Galaxy either fetches a signed URL through `/api/tools/fetch` with `src: 'url'`, or receives the bytes over TUS (`packages/blendtype/src/histories.ts:212`, `:263`, `:305-306`);
   6. invokes with the pinned revision as `version` (`utils/grizzle/analyses.ts:50-56`; `packages/blendtype/src/workflows.ts:196-221`);
   7. records the invocation (`utils/grizzle/analyses.ts:67-86`).
3. **Every 30 s the sync task updates the analysis.**
   - It reads the invocation with its step details, the jobs summary and each job (`utils/grizzle/sync/analysis.ts:298-306`; `utils/grizzle/sync/job.ts:173-187`).
   - It downloads every output into Supabase storage (`utils/grizzle/sync/output.ts:121-170`).

With several instances, each of these steps has to know which instance it is on. 4.2 to 4.8 take them in order.

### 4.2 Choosing the instance for an analysis

| Option | Who picks | Cost | Against |
|---|---|---|---|
| **C1. The administrator pins it.** Each version, or each placement, runs on one instance | Administrator, at publish | Least. The Start form stays as it is, and the release it reads is the pinned instance's | Users cannot move off an instance that is down |
| **C2. The user picks** from the instances where the version is runnable | User, in the Start form | A picker. The release gate (#105) and the tool reading must follow the choice | Users must understand instances, and "runnable" has to be read live for each one |
| **C3. GaaS picks**, from health, the tool reading, the release and the load | Server | Most. Needs a routing rule, and a recorded reason for every choice | The same version can run on different releases from one analysis to the next without anyone choosing it. For reproducibility this is the worst option (section 5) |

**Leaning: C1 first, C2 when there is a reason.** C3 hides the very thing reproducibility needs recorded.

### 4.3 Where the workflow lives, and how it gets onto an instance

**What Galaxy offers for import**, on `POST /api/workflows`, where exactly one way of creating is allowed per request. The table is from `lib/galaxy/webapps/galaxy/api/workflows.py:290-346 @ release_22.05` and `:199-275 @ release_26.1`.

| Way | 22.05 | 26.1 | Who may use it |
|---|---|---|---|
| `workflow`: a `.ga` dict, or gxformat2 (`class: GalaxyWorkflow` or `yaml_content`, converted by `python_to_workflow`) | yes | yes | any real user (`lib/galaxy/managers/workflows.py:559-565 @ release_22.05`, `:724-733 @ release_26.1`) |
| `archive_source` http(s) URL | yes | yes | any user. Local addresses are refused |
| `archive_source` `file://`, and `from_path` | yes | yes | administrators only (`lib/galaxy/managers/workflows.py:551-553 @ release_22.05`) |
| `archive_source: trs_tool` with a configured `trs_server` | yes | yes | any user. The server must be in `trs_servers_conf.yml`, and with no file only Dockstore is configured (`lib/galaxy/workflow/trs_proxy.py:18-26 @ release_22.05`) |
| `trs_tool` with any `trs_url` | no | yes, from 23.0 | any user |
| `shared_workflow_id` | yes | yes | any user, if the source is importable. A new uuid is minted (below) |

**What survives an import:**
- **The workflow uuid is kept:** `if "uuid" in data: workflow.uuid = data["uuid"]` (`lib/galaxy/managers/workflows.py:600-601 @ release_22.05`, `:769-770 @ release_26.1`).
- **The step uuids are kept** (`:1637-1638 @ release_22.05`, `:2057-2058 @ release_26.1`). From 25.0 they must be uuid4.
- **Some paths mint a fresh uuid:** an update by `PUT`, which appends a revision, and an import by `shared_workflow_id` (`lib/galaxy/model/__init__.py:6958-6963 @ release_22.05`).
- **A missing tool does not stop an import**: "we allow creating workflows with missing tools by default but not updating" (`lib/galaxy/managers/workflows.py:1864-1865 @ release_22.05`). The step is then marked "Tool is not installed". So a tool check has to follow every import.

**What an export carries** (`lib/galaxy/managers/workflows.py:1312-1357 @ release_22.05`, `:1668-1732 @ release_26.1`):
- the workflow `uuid` and the 0-based `version`;
- `license` and `creator`;
- per step: `uuid`, `tool_id`, `tool_version`, `tool_state`, and `tool_shed_repository` with `changeset_revision`.

The `changeset_revision` is the one *this* instance resolved. `release` is never written by Galaxy itself.

**Keys a newer release adds that an older one does not know:**
- `when`, from 23.0;
- `comments`, from 23.2;
- `readme`, `help`, `logo_url` and `doi`, from 25.0;
- `tool_uuid`, from 26.1.

**Unverified:** what 22.05 does with them on import. 22.05 has no `when` handling, so a conditional step imported there probably always runs (inferred). That is a behaviour difference hiding inside a successful import.

**How this meets ADR 0004.** ADR 0004 says a version is a label for **one revision of one stored workflow**, and that "nothing is copied in Galaxy" (`CONTEXT.md:23-25`). Three ways to carry that to several instances:

| Option | What a version is | Schema change | Against |
|---|---|---|---|
| **W1. One version per instance** (ADR 0004 unchanged) | Unchanged: one revision on one instance | None beyond 2.2. `unique(version_key, name_key)` (`db/schema/galaxy/workflows.ts:44`) means the same label cannot exist on two instances | The administrator labels "1.0" at Pasteur and "1.0-eu" at usegalaxy.eu. Users see two workflows, usage statistics split, and the results view of `1.0/` does not match `1.0-eu` (ADR 0003's rungs then need a name-level view) |
| **W2. One version, several placements** | A label for one **definition**, the snapshot GaaS already stores in `definition`, with one placement per instance. A placement holds the instance, the stored workflow, the revision index and the uuid. The first placement is the revision published today. Each further one is either (a) GaaS importing the stored `definition` into that instance as `workflow`, or (b) an administrator pointing at a stored workflow already there whose revision uuid matches | A placements table, and `analyses` records the placement it ran on | Contradicts ADR 0004, and reopening it is worth considering: route (a) writes to Galaxy, which the ADR rejected for tags ("GaaS writes no Galaxy metadata today"), and the glossary says nothing is copied. Route (b) writes nothing, but needs the administrator to import the workflow by hand. Either way the version stops being "one revision of one stored workflow" |
| **W3. The version lives in a registry (TRS)** | A label for one TRS tool version on WorkflowHub or Dockstore, imported into each instance by `trs_tool` | A TRS reference on the version | An outside service on the publish path. Pasteur's 22.05 can only use the TRS servers in its own config. It also moves the release act out of GaaS, which ADR 0004 put inside GaaS on purpose |

**Leaning: W2(b) first, W2(a) later.**
- GaaS already holds the definition, the results views key on name and version, and usage statistics count per version. All three want "one version, many places".
- Against W1: it splits users' history of a workflow by an infrastructure detail.
- Against W3: it hands the release act to an outside registry. W3 can still feed W2 later, as a TRS import being one more way to create a placement.

Whatever the choice, the version's state check (`utils/grizzle/versionState.ts:62-84`) becomes a reading per placement. Its uuid comparison (`:78`) still works per placement, because import keeps the uuid.

### 4.4 Tools on the target instance

**What Galaxy does at invoke when a tool is missing.**
- **A missing tool id is refused when the request arrives, on both releases** (`lib/galaxy/webapps/galaxy/api/workflows.py:813-830 @ release_22.05`; `lib/galaxy/webapps/galaxy/services/workflows.py:164-185 @ release_26.1`):
  - the message is "Workflow was not invoked; the following required tools are not installed: …" (400);
  - `require_exact_tool_versions` defaults to true on both: `util.string_as_bool(payload.get("require_exact_tool_versions", "true"))` (`api/workflows.py:813 @ release_22.05`).
- **"Exact" only applies to the id**: "Note that `exact` only refers to the `tool_id`, not the `tool_version`" (`lib/galaxy/tool_util/toolbox/base.py:638 @ release_22.05`, `:753 @ release_26.1`). The consequence depends on where the version lives:
  - **A Tool Shed tool carries its version inside its id** (`toolshed.g2.bx.psu.edu/repos/iuc/megahit/megahit/1.2.9+galaxy2`). Galaxy keys such tools by that guid (`lib/galaxy/tools/__init__.py:1323-1326 @ release_26.1`). So a missing version is a missing id, and the invocation **is refused**.
  - **A built-in tool's id carries no version** (`__BUILD_LIST__` at `1.2.0`, `__MERGE_COLLECTION__` at `1.0.0` in the usegalaxy.eu fixture `conditional-repeat-runtime`). The id matches, the version does not, and the lookup falls through to "No tool matches by version, simply return the newest matching tool" (`base.py:665-673`, `:709 @ release_22.05`; `:789-797`, `:832 @ release_26.1`). So the invocation **runs another version**.
- **The only trace of a substituted version** is a step message: "Using version '…' instead of version '…' specified in this workflow" (`lib/galaxy/workflow/modules.py:1541-1542 @ release_22.05`).
- **A Tool Shed swap leaves the same trace.** The same lookup can substitute a tool from another Tool Shed with the same owner, repository and version: "A derivation of this tool installed from … will be used instead" (`modules.py:1540 @ release_22.05`).
- **Stored parameters that no longer fit the tool installed are refused**: "Workflow step has upgrade messages", unless the request sends `allow_tool_state_corrections`, which GaaS does not (`modules.py:2226-2232 @ release_22.05`, `:3333-3339 @ release_26.1`).

**GaaS's comments overstate one point.** They say `require_exact_tool_versions` refuses any tool at the wrong version at analysis start (`utils/grizzle/workflowTools.ts:84-91`, `:106-112`; `utils/grizzle/workflows.ts:103-112`; `docs/adr/0004-versions-are-labels-gaas-publishes-for-one-revision.md:28`). That holds for Tool Shed tools and not for built-ins. GaaS's own publish check is stricter than Galaxy: it compares the version Galaxy answers with (`workflowTools.ts:97`), so a built-in at the wrong version is caught at publish. But the check reads one instance at a time — at publish, and again in the Start form before a start (5.4) — and an administrator can upgrade a built-in tool afterwards.

**How a tool gets installed.**
- Through the admin-only `POST /api/tool_shed_repositories` with the Tool Shed URL, name, owner and `changeset_revision` (`lib/galaxy/webapps/galaxy/api/tool_shed_repositories.py:112-114 @ release_22.05`, `:87-89 @ release_26.1`).
- Or with Ephemeris, in two steps:
  1. `workflow-to-tools -w <workflow.ga> -o tools.yml` turns a workflow into a tool list ([workflow-to-tools](https://ephemeris.readthedocs.io/en/latest/commands/workflow-to-tools.html)).
  2. `shed-tools install -t tools.yml` installs it ([shed-tools](https://ephemeris.readthedocs.io/en/latest/commands/shed-tools.html)).

  `shed-tools` itself has no workflow option.
- Or through workflow import, which takes `import_tools`. That is admin-only too, and it is checked only after the workflow has been created (`lib/galaxy/webapps/galaxy/api/workflows.py:1396-1404 @ release_22.05`).
- GaaS can install only on an instance where its account is a Galaxy administrator, so not on a public server. On usegalaxy.eu, tools arrive through that server's own tool list ([usegalaxy-eu-tools](https://github.com/usegalaxy-eu/usegalaxy-eu-tools)): "Only IUC tools are automatically updated with the latest version each week".

**How GaaS can check an instance before offering a version there.**
- The existing per-tool lookup works unchanged per instance: `GET /api/tools/{id}?tool_version=`, comparing the version answered (`workflowTools.ts:93-104`).
- Two more readings are open to non-admins on both releases:
  - The tool's `tool_shed_repository.changeset_revision` in `GET /api/tools/{id}` (`lib/galaxy/tools/__init__.py:2322-2328 @ release_22.05`, `:3043-3049 @ release_26.1`). This tells "same version, different Tool Shed revision" apart.
  - `GET /api/tool_shed_repositories`, which lists the installed revisions and has no admin check.
- What a non-admin **cannot** read: which dependencies or container a tool resolves to. `/api/dependency_resolvers`, `/api/container_resolvers` and `/api/tools/{id}/requirements` are admin-only on both releases (`lib/galaxy/webapps/galaxy/api/container_resolution.py:24-111 @ release_22.05`; `api/tools.py:338-347 @ release_22.05`, `:697-706 @ release_26.1`).

### 4.5 Whose credentials, per instance

This follows directly from 3.4.
- Under I1, each placement belongs to the service account of its instance, as each version belongs to `user_id` today.
- Under I2, I3 or I4, the person the analysis runs as must be able to reach the stored workflow. Galaxy allows the owner, an admin, an `importable` workflow, or one shared with the user (`lib/galaxy/managers/workflows.py:276-290 @ release_22.05`).
  - So GaaS would have to make each placement importable, or share it with every user, or import a copy into every account.
  - Making a placement importable on a public server publishes the workflow to anyone with the link (inferred from the `importable` check).

### 4.6 Inputs

**Inputs already move per analysis, and nothing ties them to one Galaxy.** A dataset lives on the Datasets page in Supabase storage. Every analysis copies the ones it needs into its own new history (`CONTEXT.md:79-81`; `utils/grizzle/datasets.ts:80-160`).
- Running on another instance moves the same bytes to a different place.
- The cost per analysis does not change with the number of instances: the size of its inputs, uploaded once.
- Re-running an analysis on another instance costs one more upload of those inputs, and nothing else.

**What changes per instance:**
- **Reachability.** Whether that Galaxy can reach a signed Supabase URL. Today one switch decides between URL fetch and server push (2.2, item 9). An internal Pasteur Galaxy and usegalaxy.eu will not answer the same way.
- **Upload limits and storage quota** on that instance. Each analysis's history counts against the service account until it is purged.
- **Data governance.** Sending a user's files to a public server outside the Institut is a policy question, not a technical one (section 7).

**What Galaxy offers beyond today's two methods:**
- **URL fetch** through `/api/tools/fetch` with `src: url`, on both releases (`lib/galaxy/schema/fetch_data.py:135-137 @ release_22.05`).
- **`deferred: true`**, from 22.05 (`fetch_data.py:112 @ release_22.05`). Galaxy stores only the URL, and the job fetches the data when it runs. That saves the instance's storage and the upload step, but the instance must still reach the URL when the job starts, and a signed URL expires.
- **Checksums on fetch.** Through 24.1 only MD5, and checking is opt-in. From 24.2, SHA-1, SHA-256 and SHA-512, and they are always verified (`lib/galaxy/schema/fetch_data.py:106-131 @ release_24.2`). Dataset show returns `hashes` and `uuid` on both releases (`lib/galaxy/managers/hdas.py:366`, `:378-379 @ release_22.05`). From 24.2, GaaS could send a SHA-256 with each input and have Galaxy refuse a corrupted copy, which also gives an input an identity that holds across instances (section 5).
- **Data libraries.** Creating one needs an administrator, so they do not fit a service account on a public server.

### 4.7 Invoking: what differs between 22.05 and 26.1

| Behaviour on invoke | 22.05 | 26.1 | First release | Source |
|---|---|---|---|---|
| `version` (pinned revision) | **Ignored**: `workflow = stored_workflow.latest_workflow` | Honoured | 24.1 | `lib/galaxy/webapps/galaxy/api/workflows.py:807 @ release_22.05`; `lib/galaxy/webapps/galaxy/services/workflows.py:154-158 @ release_26.1` |
| `instance=true` with a revision's own id runs that revision | No | Yes | 24.2 | `services/workflows.py:137 @ release_24.2` |
| A required dataset input with nothing connected | Accepted | Refused | 24.2 | `packages/nuxt-galaxy/src/runtime/app/utils/unconnectedDatasetInputs.ts:290-330` (GaaS's own bisection, #105) |
| A missing tool id | Refused (400) | Refused (400) | — | 4.4 |
| A missing version of a Tool Shed tool | Refused | Refused | — | 4.4 |
| A missing version of a built-in tool | Runs the installed version | Same | — | 4.4 |
| The request body | A dict, unknown keys ignored | Pydantic `InvokeWorkflowPayload`, unknown keys dropped silently | 24.0 | `lib/galaxy/schema/workflows.py:118 @ release_26.1` |
| `no_add_to_history` | Its **presence** switches the copy off, even when `false` | Same | — | `lib/galaxy/workflow/run_request.py:258 @ release_22.05`, `:330 @ release_26.1` |
| Object store preferences for outputs | Absent | `preferred_*_object_store_id`, `effective_outputs` | 23.1 | `run_request.py:450-453 @ release_23.1` |
| `on_complete` (notify, or export to a file source) | Absent | Present | 26.0 | `lib/galaxy/workflow/completion_hooks/export.py @ release_26.0` |
| Invocation states | `new`, `ready`, `scheduled`, `cancelled`, `failed` | Adds `cancelling` (23.2), `requires_materialization` (24.2), `completed` (26.0, after `scheduled`) | various | `lib/galaxy/model/__init__.py:7453-7458 @ release_22.05`; `lib/galaxy/schema/invocation.py:341 @ release_26.0` |
| Invocation `messages` (why it failed) | Absent | Present | 23.0 | `FailureReason` and the message models in `lib/galaxy/schema/invocation.py @ release_23.0`, absent at 22.05 |
| Conditional steps (`when`) | Absent, so an imported `when` is probably ignored (inferred) | Present | 23.0 | 4.3 |
| Bearer-token (OIDC) authentication | Absent | Present | 24.0 (Keycloak-type), 26.0 (any) | 3.4 |

GaaS already copes with several of these:
- `completed`, `requires_materialization` and `cancelling` are in its state list (`packages/blendtype/src/types/invocation.ts:3-16`), and the sync polls on them (`tasks/galaxy/sync-analyses.ts:79`).
- The 24.2 refusal is gated by release (`packages/nuxt-galaxy/src/runtime/app/utils/unconnectedDatasetInputs.ts:295`, `:322-330`).
- Its own records show release-dependent wire shapes. A boolean parameter's value differs (`packages/blendtype/src/tools.ts:74-106`), and a required text parameter with no default answers `""` at 22.05 and `null` at 26.1 (`packages/blendtype/src/types/tool.ts:226-242`).

The cost of several instances is that each of these becomes a decision made **per analysis**, on the release of the instance it runs on. The form's release reading has to name that instance (2.2, item 8).

### 4.8 Tracking an analysis on its instance

- **The sync needs the instance per analysis.**
  - The task reads the analyses that need syncing in one query and syncs them one after another with one client (`tasks/galaxy/sync-analyses.ts:73-111`).
  - Each sync retries transient errors with backoff, then records `next_sync_at` (`utils/grizzle/sync/analysis.ts:500-540`).
  - With several instances, every analysis needs its instance's client. A slow instance also holds up the others, because the loop is sequential and each call waits for its own timeout.
  - Grouping by instance, with a concurrency limit per instance, keeps one outage from becoming everyone's.
- **A partial outage** is already handled per analysis by the backoff. Health and maintenance must become per instance (2.2, item 7), or one instance's maintenance refuses analyses on all of them.
- **An instance that goes away:**
  - Outputs and job logs are already copied out (`utils/grizzle/sync/output.ts:121-170`; `utils/grizzle/sync/job.ts:173-187`). So a finished analysis keeps its results page without its Galaxy.
  - An analysis still running there stays Pending for ever, unless taking the instance out of service also closes its analyses (as Cancelled, or as a new reading). The glossary has no word for this. It would be a decision about *Outcome*, not a new outcome invented here.
- **Monitoring records outlive everything.** Each needs the instance's name and URL snapshotted at write time, the way it snapshots the workflow's name and version today (`db/schema/galaxy/analysisMonitoring.ts:38-44`).

### 4.9 Where the pieces would live (ADR 0009)

ADR 0009 draws the line at presentation. A file belongs in `nuxt-galaxy` if a plain-HTML UI would need it unchanged (`docs/adr/0009-nuxt-galaxy-holds-everything-but-presentation.md:16`).

- **`blendtype` needs almost nothing.** `makeGalaxyLayer` already takes a `{ url, apiKey }` and returns an independent layer, so several instances are several layers (`packages/blendtype/src/galaxy.ts:78-85`). What changes is who builds them.
- **`nuxt-galaxy`** would take the rest:
  - the instance and placement tables and their policies;
  - the secret store;
  - a client chosen per instance, in place of the singleton in `utils/galaxy.ts`;
  - the connection test;
  - health, maintenance and release per instance, with the routes and queries carrying an instance;
  - the sync grouped by instance;
  - the per-analysis reproducibility records of 5.4;
  - a query listing the instances and placements a version can run on.

  The second UI, which "runs sign-in and starting an analysis" (`docs/adr/0009-nuxt-galaxy-holds-everything-but-presentation.md:18`), would need an instance choice only under C2.
- **`@gaas/ui`** would take only what is drawn:
  - the admin page that registers instances;
  - an instance column and a placement state on the admin workflows page;
  - under C2, a picker in the Start form;
  - an instance name on the analysis pages.

## 5. Reproducibility

### 5.1 What Galaxy records about an invocation and its jobs, and who can read it

**The job row** (`lib/galaxy/model/__init__.py:975-995 @ release_22.05`, `:1628-1648 @ release_26.1`) stores:
- `tool_id`, `tool_version` and `galaxy_version`, which is set to the instance's `version_major` when the job is created (`lib/galaxy/tools/actions/__init__.py:807 @ release_22.05`, `:961 @ release_26.1`);
- `command_line`, `dependencies`, the tool's own stdout and stderr, `copied_from_job_id`, and the runner and destination.

**What the job owner can read, which under I1 means GaaS:**

| Field | Endpoint | 22.05 | 26.1 | Notes |
|---|---|---|---|---|
| `galaxy_version`, `command_version` | `GET /api/jobs/{id}` | yes | yes | in the element view (`Job.dict_element_visible_keys`, `lib/galaxy/model/__init__.py:1036-1044 @ release_22.05`). `command_version` is what the tool's version command printed, so it is the version of the underlying software, not of the wrapper |
| `tool_version` | `GET /api/jobs/{id}` | **no** (the column exists, the view leaves it out) | yes | from 24.0 (`lib/galaxy/model/__init__.py:1868 @ release_24.0`). On 22.05 GaaS can only infer it, from the step's "Using version …" message or from the definition |
| `dependencies` (name, version, type, conda environment or container description, resolver) | `GET /api/jobs/{id}?full=true` | yes | yes | `lib/galaxy/managers/jobs.py:583-604 @ release_22.05`. Inferred, not tested: the list is copied from the shared tool object before the lazy resolution runs (`lib/galaxy/jobs/__init__.py:1255 @ release_22.05`), so it may describe an earlier job, or be empty |
| `container_id`, `container_type` | `GET /api/jobs/{id}/metrics` | **no** | yes | a core metric from 24.2, at level `SAFE` (`lib/galaxy/job_metrics/instrumenters/core.py:27-28 @ release_24.2`; `lib/galaxy/jobs/command_factory.py:97 @ release_26.1`). Whether the id is a pinned digest rather than a name and tag is **unverified** |
| Cores, memory, start, end, runtime | `GET /api/jobs/{id}/metrics` | yes | yes | the core plugin, all `SAFE` (`core.py:20-24`, `:49 @ release_22.05`). The `job_metrics` key of job show is admin-only |
| `command_line`, `job_runner_name`, destination | job show with admin details | admin only | admin only | `lib/galaxy/managers/jobs.py:583-604 @ release_22.05` |
| The container actually used | none | no | no | stored in `job_container_association` (`lib/galaxy/model/__init__.py:2301 @ release_22.05`), which no API serialises |

**The invocation:**
- It points at the **revision** that ran, because its `workflow_id` is a foreign key to the revision table (`lib/galaxy/model/__init__.py:7419 @ release_22.05`, `:9839 @ release_26.1`; GaaS #85).
- It carries a `uuid` (version 1) that is the same wherever the record travels (`lib/galaxy/workflow/run_request.py:435 @ release_22.05`).
- Its steps name their jobs.
- `messages`, the failure reasons, arrive in 23.0.

### 5.2 What Galaxy exports

| Export | 22.05 | 26.1 | What it carries | Source |
|---|---|---|---|---|
| Invocation as a **Workflow Run RO-Crate** (`rocrate.zip`, through `prepare_store_download` or `write_store`, which need Celery) | no | yes, from 23.0 | See below the table | `lib/galaxy/schema/schema.py:1304-1305 @ release_23.0`; [23.0 release notes](https://docs.galaxyproject.org/en/master/releases/23.0.html) |
| Invocation as a **BioCompute Object** (`bco.json`) | through the old `/api/invocations/{id}/biocompute` | through the store export. `/biocompute` was removed in 24.1 | The parametric domain comes from the stored step definitions (`tool_inputs`), not from the job's runtime parameters. Prerequisites name the tool id and version with no containers, and subworkflows are skipped | `lib/galaxy/model/store/__init__.py @ release_26.1` and `_bco_convert_utils.py`; [22.05 release notes](https://docs.galaxyproject.org/en/master/releases/22.05.html) |
| History export (`tar.gz`, `rocrate.zip` from 23.0) | yes (tar.gz, bag) | yes | The native model store: datasets, jobs and their attributes | `lib/galaxy/webapps/galaxy/api/histories.py:195`, `:211`, `:327`, `:339 @ release_22.05` |
| Import of an invocation or history on another instance (`/api/invocations/from_store`, `/api/histories/from_store`) | yes | yes | Rebuilds the workflow, and keeps dataset uuids. An unfinished invocation comes back as `cancelled` | `lib/galaxy/model/store/__init__.py:455-457`, `:904-905 @ release_22.05`. A round trip between two live instances is **unverified** |
| Export when an invocation completes (`on_complete: export_to_file_source`, default `rocrate.zip`) | no | yes, from 26.0 | Galaxy pushes the crate to a file source | `lib/galaxy/workflow/completion_hooks/export.py @ release_26.0` |
| GA4GH WES (`/ga4gh/wes/v1/runs`) | no | yes, from 26.0 | A standard run API. `run_id` is the encoded invocation id, and authentication is `x-api-key` | `lib/galaxy/webapps/galaxy/api/wes.py:65-101 @ release_26.0`; absent at 25.1; [Galaxy GA4GH docs](https://docs.galaxyproject.org/en/latest/admin/ga4gh.html) |

**The Workflow Run RO-Crate, in more detail.** The profile requires a `ComputationalWorkflow` main entity, a `CreateAction` with the workflow as instrument, and `FormalParameter` entities. An action "MAY indicate that a container image was used … via the containerImage property" ([Workflow Run Crate 0.6](https://www.researchobject.org/workflow-run-crate/profiles/workflow_run_crate/), [Process Run Crate 0.6](https://www.researchobject.org/workflow-run-crate/profiles/process_run_crate/)). The profile's implementations table lists Galaxy "23.1.1" or later for the Workflow profile, and not for the Provenance profile ([Workflow Run RO-Crate](https://www.researchobject.org/workflow-run-crate/)).

Galaxy's crate is thinner than the profile it names:
- It declares profile version **0.1**: `PROFILES_VERSION = "0.1"` (`lib/galaxy/model/store/ro_crate_utils.py:28 @ release_26.1`).
- Its workflow-level action takes `startTime` and `endTime` from the **workflow's** creation and update times (`ro_crate_utils.py:417-418`), not the invocation's. Only the engine's action uses the invocation's times (`:433-434`). This looks like a Galaxy defect; **unverified** upstream.
- Each tool is a `SoftwareApplication` with a name and a version (`:391`).
- There is no `containerImage`, no action per job, and no per-tool parameter values.

So the crate records the invocation's *shape*, not its environment. GaaS's own record (5.4) would matter more than the crate.

### 5.3 Where two analyses of the same version can differ

| Source of divergence | Differs across instances, over time, or both | Can GaaS read it through the API, as a non-admin? | What GaaS could record or pin | Source |
|---|---|---|---|---|
| **Galaxy release** | both | Yes. `GET /api/version` is open, and every job carries `galaxy_version` | Record `version_major` and `version_minor` on the analysis at invoke. Refuse a placement whose release changed since publish, or only show it | `lib/galaxy/managers/configuration.py:46-61 @ release_22.05`; 5.1 |
| **The revision that ran** | over time | Yes. Read the invocation's `workflow_id`, then export that revision with `instance=true` and compare uuids. That export is exact only from 25.0 | Record the uuid that ran and compare it with the pinned one. On 22.05 the pin is ignored, so the check can only notice afterwards (#85) | `lib/galaxy/webapps/galaxy/api/workflows.py:807 @ release_22.05`; `:339 @ release_25.0` |
| **The tool version that ran** | both | 24.0+: job show `tool_version`. 22.05: only the step message | Record it per job; flag a mismatch with the definition | 4.4, 5.1 |
| **A built-in tool at another version** | both | Yes, from the tool lookup's answer | GaaS's own exact check. The Start form already runs it before a start (5.4); what is missing is the same check on the start route, which checks no tool, and a cache that can notice an upgrade | `lib/galaxy/tool_util/toolbox/base.py:709 @ release_22.05` |
| **Tool Shed changeset** (same version string, different repository revision) | both | Yes: `tool_shed_repository.changeset_revision` from `GET /api/tools/{id}` | Compare with the definition's per-step `changeset_revision`; record it | `lib/galaxy/tools/__init__.py:2322-2328 @ release_22.05` |
| **A tool taken from another Tool Shed** | across | Only through the step message | Compare `tool_shed` in the tool lookup | `lib/galaxy/workflow/modules.py:1540 @ release_22.05` |
| **The underlying software version** (`samtools --version` and the like) | both | Yes: `command_version` in job show, on both releases | Record it per job | 5.1 |
| **Conda versus container, and which build** | both | Partly. The job's `dependencies` (possibly stale, see 5.1). The container metric from 24.2. Resolver configuration is admin-only | Record `dependencies` and the container metric per job | `lib/galaxy/webapps/galaxy/api/container_resolution.py:24-111 @ release_22.05` |
| **The mulled image's build** | both | No. The image *name* is a hash of the requirements, "unique for a set of packages and versions" ([container resolvers](https://docs.galaxyproject.org/en/master/admin/container_resolvers.html)). But the resolver reads the tags from quay.io, sorted "so newest tags are first", and caches the result (`lib/galaxy/tool_util/deps/mulled/util.py:182-233 @ release_26.1`, `:119-124 @ release_22.05`). So the same requirements can resolve to different builds on two instances, or on one instance over time (inferred) | Nothing beyond the container metric (26.1) | as stated |
| **Reference data** (`.loc` files, data managers, CVMFS) | across, mostly | Barely. `/api/tool_data` is admin-only until 24.0, its index opens in 24.0 and table contents in 25.1, with paths stripped (`lib/galaxy/webapps/galaxy/api/tool_data.py:88-92 @ release_26.1`). A job's parameters carry the table *key* (a `dbkey`), never what is behind it | Record the keys (they are already in the parameters). The content behind a key cannot be verified. "Support for a synchronized set of core tools and reference genomes is not yet implemented" across the UseGalaxy servers ([UseGalaxy](https://galaxyproject.org/usegalaxy/)) | as stated |
| **Job resources** (cores, memory) | both | Yes, the core metrics through `/metrics` | Record them. They change runtime, and for some tools results (thread-dependent output order, for instance; **unverified** in general) | 5.1 |
| **Random seeds** | both | Only when a tool takes a seed as one of its own parameters. The invocation payload has no seed on either release (`lib/galaxy/schema/workflows.py:118 @ release_26.1`; `run_request.py @ release_22.05`) | Submit and record a value for every seed parameter rather than leave it absent. An absent value takes the tool's default, with nothing to say so (`CONTEXT.md:107-109`) | as stated |
| **Input data** | across | Yes. Galaxy keeps dataset hashes, and from 24.2 it verifies SHA-256 on fetch | Compute a SHA-256 at upload, record it, and send it to Galaxy from 24.2 | 4.6 |
| **The definition after import** | across | Yes, by exporting it again | Compare a normalised re-export with the stored `definition` when creating a placement | 4.3 |
| **The job cache** (`use_cached_job`) | — | `copied_from_job_id` from 23.1 | GaaS never sends it; keep it that way, or record it | `lib/galaxy/workflow/run_request.py:242-243 @ release_22.05` |

### 5.4 What GaaS would have to pin, and what to record, for "run this published version again"

**Pin, so that a mismatch refuses the start:**
- **The placement**: the instance, and the revision uuid published there.
  - From 24.1 Galaxy honours the revision.
  - On 22.05 it does not, and GaaS cannot pin it at all. It can only detect the mismatch afterwards.
  - That alone argues for not offering placements on a release older than 24.1, if reproducibility is the point.
- **Every tool at its version, read on the chosen instance at invoke.** Galaxy enforces this for Tool Shed tools. GaaS's own check covers built-ins, and it already runs before the start: the Start form reads the revision's tools and refuses to run on a mismatch — `utils/grizzle/workflowTools.ts:223-248` marks a tool `version_mismatch` when Galaxy serves another version, `packages/nuxt-galaxy/src/runtime/app/composables/galaxy/useGalaxyWorkflowDescription.ts:36` puts that reason in `BLOCKS_SUBMIT`, and `packages/ui/app/components/galaxy/workflow/InvokeForm.vue:415` disables Run. What the check does not cover: `POST /api/db/analyses` reads no tool (`api/db/analyses.post.ts:39-92`), so a client other than the Start form bypasses it; and the tool definitions come from a cache that never expires (`packages/nuxt-galaxy/src/module.ts:90-93`), so a built-in tool upgraded on the instance after its pinned version was cached still reads as present.
- **Optionally, the Tool Shed `changeset_revision` of every tool**, against the definition's. This is the strictest option, and it will refuse after a routine reinstall.

**Record on the analysis**, cheaply, from reads GaaS can already make:
- the instance: its name and URL, snapshotted;
- `version_major` and `version_minor`;
- the invocation `uuid`;
- the revision uuid that ran;
- per job: `tool_id`, `tool_version` (24.0+), `command_version`, `galaxy_version`, `dependencies`, the container metric (24.2+) and the core metrics;
- per input: a SHA-256.

**Record as an artefact, if the instance runs 23.0 or later with Celery:**
- the invocation's RO-Crate or BCO, stored next to the outputs in Supabase storage, as the sync already does for outputs (`utils/grizzle/sync/output.ts:121-170`);
- from 26.0, `on_complete` can push the crate by itself.

### 5.5 Same result elsewhere, or a documented difference?

**What can be promised: a documented difference.** "Same result on another instance" depends on rows of 5.3 that GaaS cannot read: which container build and which reference data. So GaaS can promise less: the same definition, the same inputs (by hash) and the same submitted parameters, run on a named instance and release, with everything that differed from the version's first placement listed. That list can be computed from the records above.

**The Galaxy community does not promise identical bytes either.**
- Planemo's workflow tests compare outputs with tolerances: `compare: diff` with `lines_diff`, `sim_size` with `delta`, `re_match`, `contains`, or a `checksum` ([Planemo test format](https://planemo.readthedocs.io/en/latest/test_format.html)).
- IWC workflows are "tested before publication and with every new Galaxy release" ([IWC README](https://github.com/galaxyproject/iwc)).

**The useful step beyond recording is a check per placement.** Planemo can "Run defined tests against existing workflow invocation" (`workflow_test_on_invocation`, with `--galaxy_url` and `--galaxy_user_key`; [Planemo](https://planemo.readthedocs.io/en/latest/commands/workflow_test_on_invocation.html)). Planemo also warns: "please careful and do not try this against production Galaxy instances" for `planemo test`, which installs tools by default ([planemo test](https://planemo.readthedocs.io/en/latest/commands/test.html)). So a version that ships an IWC-style `-tests.yml` could be run once on each new placement, and its invocation checked. That turns "documented difference" into "documented difference, and tested equivalent within the test's tolerance".

### 5.6 How the community handles it

- **IWC.** The guidelines require:
  - a `-tests.yml` next to every workflow, created with `planemo workflow_test_init`;
  - "a `license`, a `release` and one or more `creator`s" in the `.ga`;
  - a CHANGELOG.

  A bot runs `planemo autoupdate` "Once a week" and opens pull requests. Published workflows are registered in Dockstore and WorkflowHub, and "automatically installed onto usegalaxy.* servers" ([IWC workflow guidelines](https://github.com/galaxyproject/iwc/blob/main/workflows/README.md), [IWC README](https://github.com/galaxyproject/iwc)). The guidelines do not state exact tool pinning as a rule; tool versions are pinned in the `.ga` itself. GaaS's *Version* (a label that never moves) is closer to an IWC release than to an IWC workflow, which moves weekly.
- **TRS registries.**
  - TRS has a `GALAXY` descriptor type. A ToolVersion's `is_production` means "guaranteed to not change over time" and must carry a checksum ([TRS OpenAPI](https://raw.githubusercontent.com/ga4gh/tool-registry-service-schemas/develop/openapi/openapi.yaml)).
  - WorkflowHub serves TRS at `https://workflowhub.eu/ga4gh/trs/v2/`, mints DataCite DOIs for frozen versions, and calls versioning "supported, but is still experimental" ([WorkflowHub TRS](https://about.workflowhub.eu/developer/trs/), [citable](https://about.workflowhub.eu/docs/citable/), [maintaining](https://about.workflowhub.eu/docs/maintaining-your-workflow/)).
  - Dockstore snapshots are "mostly immutable" and back a Zenodo DOI ([Dockstore snapshots](https://docs.dockstore.org/en/latest/advanced-topics/snapshot-and-doi.html)).
  - Neither fills in TRS's `images` for Galaxy workflows. The research agent made one live call to each, and both answered with no `images`. That is a sample, not a rule.
- **The usegalaxy.\* servers do not share one tool set.**
  - The usegalaxy-tools repository "maintains the toolset for the https://usegalaxy.org Galaxy instance" ([usegalaxy-tools](https://github.com/galaxyproject/usegalaxy-tools)).
  - usegalaxy.eu keeps its own list ([usegalaxy-eu-tools](https://github.com/usegalaxy-eu/usegalaxy-eu-tools)).
  - The common ground is CVMFS reference data, the shared TPV database and the IWC auto-install ([UseGalaxy](https://galaxyproject.org/usegalaxy/)).

## 6. The alternative: one Galaxy, several compute backends

**What it is.** A single Galaxy can send jobs anywhere:
- Pulsar is "a Python server application that allows a Galaxy server to run jobs on remote systems", "eliminating the need for a shared file system" ([Pulsar](https://pulsar.readthedocs.io/en/latest/readme.html)), configured as job runners in Galaxy's job configuration ([Pulsar and Galaxy](https://pulsar.readthedocs.io/en/latest/galaxy_conf.html)).
- Total Perspective Vortex routes each job to a destination by rules on the tool, the user and the role, and the usegalaxy.\* servers share a TPV database ([TPV](https://total-perspective-vortex.readthedocs.io/en/latest/), [TPV by example](https://total-perspective-vortex.readthedocs.io/en/latest/topics/tpv_by_example.html), [shared database](https://github.com/galaxyproject/tpv-shared-database)).
- usegalaxy.eu runs exactly this: "Usegalaxy.eu and the remote Pulsar endpoints communicate through a RabbitMQ queue" ([Pulsar Network](https://pulsar-network.readthedocs.io/en/latest/introduction.html)).
- Galaxy's job configuration documents "any number of local or remote (cluster) resources" behind one server, with resubmission rules ([Galaxy jobs](https://docs.galaxyproject.org/en/master/admin/jobs.html)).

| | Several instances in GaaS | One Galaxy, several backends |
|---|---|---|
| GaaS changes | Everything in 2.2, plus sections 3 and 4 | **None**: GaaS still talks to one Galaxy |
| Releases, ids, tool set, reference data | One of each per instance, so every 4.7 difference arises per analysis | One of each |
| Identity | One service account (or one scheme) per instance | Unchanged |
| Reproducibility | A documented difference between instances (5.5) | Divergence narrows to which backend ran the job (recorded as the job's destination, admin-only) and to dependency resolution on the backend. Pulsar can resolve dependencies remotely (the `dependency_resolution` destination parameter, [Pulsar and Galaxy](https://pulsar.readthedocs.io/en/latest/galaxy_conf.html)), and that is a divergence of its own |
| Who has to do the work | GaaS developers | The team that runs Pasteur's Galaxy |
| Use somebody else's Galaxy (usegalaxy.eu's tools, data, compute) | **Yes** | No. A backend gives compute, not another server's tools or reference data |
| Keep 22.05 and 26.1 side by side during the upgrade | **Yes**: publish placements on 26.1 while 22.05 keeps running, and move versions one at a time | No. One Galaxy has one release |
| Survive one Galaxy being down | Yes, if a version has placements elsewhere (C2 or C3) | No for the server. Yes for a single compute backend |

**Leaning: name the need before choosing.**
- If the need is **more or different compute** for Pasteur's users, the alternative is cheaper, and better for reproducibility. It costs GaaS nothing. Against several instances in that case: GaaS would pay for all of section 4 to get what TPV gives inside one Galaxy.
- If the need is **another server's tools or data, or running two releases side by side** during the 26.x upgrade, the alternative cannot deliver it.

The 22.05 → 26.x upgrade is the one near-term case that only several instances answer. It is also temporary, which argues for the cheapest options above: A or C for definitions, W1 or W2(b) for versions, and C1 for the choice.

## 7. Open questions for Rémi

1. **Which need is this?** Moving off 22.05 with both releases side by side; reaching usegalaxy.eu's tools, data or compute; several in-house Galaxies; or letting users choose. The answer decides section 6 before anything else.
2. **Must an administrator add an instance at runtime**, or is a deploy acceptable (A, B or C in 3.1)?
3. **If B: is Supabase Vault acceptable** for a service account's key? Does every deployment's Supabase have it (**unverified** for self-hosted)?
4. **Identity on each instance: is one service account acceptable** to each target instance's administrators, usegalaxy.eu's in particular, given terms that bind quotas to an account (3.4)? Does anyone need GaaS users to have their own Galaxy accounts, for quotas, accounting or data protection?
5. **May a user's data leave the Institut** for a public instance? Should an instance carry a rule about which data may go there?
6. **A version across instances: W1, W2 or W3** (4.3)? W2 reopens ADR 0004. If W2, may GaaS write workflows into Galaxy (route a), or must an administrator import by hand (route b)?
7. **Who chooses the instance** for an analysis: the administrator (C1), the user (C2) or GaaS (C3)?
8. **What should "run this version again" promise:** the same placement and release, or a documented difference on any placement (5.5)? Should a placement on a release older than 24.1 be allowed at all, given that the revision pin is a no-op there?
9. **Should the built-in tools' version check reach past the Start form?** The Start form already refuses to run on a version mismatch (5.4); the gaps are `POST /api/db/analyses`, which checks no tool, and the tool-definition cache, which never expires and so reads a built-in tool as present after it is upgraded. And should the comments that say `require_exact_tool_versions` refuses any wrong version be corrected? That is a small ticket of its own, whatever happens to multi-instance.
10. **Should GaaS record per-job reproducibility data** (5.4), and keep an RO-Crate per analysis where the instance can export one?
11. **Should a version carry IWC-style tests** that GaaS runs once per new placement (5.5)?
12. **An instance taken out of service**: what becomes of its running analyses? Is that a decision about *Outcome*?
13. **An in-place upgrade** (Pasteur 22.05 → 26.x): is that the same instance with a new release, or a new instance? Recording the release on every analysis makes either answer survivable.
14. **Do usage statistics split by instance?**
15. **Is Pulsar or TPV on Pasteur's Galaxy an option** the Galaxy team would take on (section 6)?
16. **Glossary**: accept, rename or refuse the three proposed terms of 3.6.

## 8. Sources

### GaaS (repository at `a0e911c71a`)

- `CONTEXT.md`, `AGENTS.md`, `docs/agents/domain.md`
- `docs/adr/0003-results-view-directory-convention.md`, `docs/adr/0004-versions-are-labels-gaas-publishes-for-one-revision.md`, `docs/adr/0009-nuxt-galaxy-holds-everything-but-presentation.md`
- `docs/workflow-graph-design.md` ("Does the revision pin actually bind?") and GitLab issue #85
- `packages/nuxt-galaxy/src/module.ts`
- `packages/nuxt-galaxy/src/runtime/server/`:
  - `db/schema/galaxy/{instances,users,workflows,analyses,histories,jobs,datasets,analysisMonitoring,maintenanceWindows,syncLocks}.ts`
  - `db/migrations/20261019120528_api_role_grants/migration.sql`, `db/migrations/20260206115702_rbac_seed_and_functions/migration.sql`
  - `lib/seed.ts`, `db/seed.example.json`
  - `utils/galaxy.ts`, `utils/health.ts`, `utils/galaxyAccess.ts`
  - `utils/grizzle/{user,workflows,workflowTools,histories,datasets,analyses,versionState}.ts`
  - `utils/grizzle/sync/{analysis,job,output}.ts`
  - `tasks/galaxy/sync-analyses.ts`, `plugins/galaxy.server.ts`
  - `api/galaxy/{instance,health,workflows}.get.ts`, `api/db/analyses.post.ts`, `api/db/workflows.post.ts`
- `packages/nuxt-galaxy/src/runtime/app/queries/galaxy/instance.ts`, `app/queries/supabase/instances.ts`, `app/utils/unconnectedDatasetInputs.ts`
- `packages/nuxt-galaxy/src/runtime/types/nuxt-galaxy.ts`
- `packages/nuxt-galaxy/supabase/config.toml`
- `packages/blendtype/src/{galaxy,workflows,tools,histories}.ts`, `packages/blendtype/src/types/{invocation,tool}.ts`
- `packages/ui/app/pages/admin/workflows.vue`, `packages/ui/app/pages/galaxy/index.vue`, `packages/ui/app/pages/galaxy/workflows/index.vue`, `packages/ui/app/components/galaxy/workflow/InvokeForm.vue`
- `packages/ui/test/fixtures/galaxy-workflow/*/{manifest,workflow.export}.json`
- `playground/.env.example`

### Galaxy source (`~/projects/galaxy/galaxy.org`, branches `origin/release_22.05` to `origin/release_26.1`)

- `lib/galaxy/webapps/galaxy/api/workflows.py` (22.05, 23.0, 24.0, 25.0, 26.1)
- `lib/galaxy/webapps/galaxy/services/workflows.py` (24.2, 26.1)
- `lib/galaxy/managers/workflows.py` (22.05, 26.1)
- `lib/galaxy/tool_util/toolbox/base.py` (22.05, 26.1)
- `lib/galaxy/tools/__init__.py` (22.05, 26.1)
- `lib/galaxy/workflow/modules.py`, `lib/galaxy/workflow/run_request.py` (22.05, 23.1, 26.1)
- `lib/galaxy/workflow/trs_proxy.py` (22.05, 24.1)
- `lib/galaxy/workflow/completion_hooks/export.py` (26.0)
- `lib/galaxy/schema/workflows.py`, `lib/galaxy/schema/invocation.py` (26.0, 26.1)
- `lib/galaxy/schema/schema.py` (23.0)
- `lib/galaxy/schema/fetch_data.py` (22.05, 24.2)
- `lib/galaxy/model/__init__.py` (22.05, 24.0, 24.1, 26.1)
- `lib/galaxy/model/store/__init__.py` (22.05, 26.1), `lib/galaxy/model/store/ro_crate_utils.py` (26.1)
- `lib/galaxy/managers/jobs.py`, `lib/galaxy/managers/users.py`, `lib/galaxy/managers/hdas.py`, `lib/galaxy/managers/configuration.py` (22.05, 26.1)
- `lib/galaxy/job_metrics/instrumenters/core.py` (22.05, 24.2, 26.1), `lib/galaxy/jobs/command_factory.py` (26.1)
- `lib/galaxy/tool_util/deps/mulled/util.py` (22.05, 26.1), `lib/galaxy/tool_util/deps/container_resolvers/mulled.py` (26.1)
- `lib/galaxy/security/idencoding.py`; `lib/galaxy/app.py` (22.05); `lib/galaxy/app/__init__.py` (26.1)
- `lib/galaxy/config/schemas/config_schema.yml` (22.05, 25.1, 26.1)
- `lib/galaxy/config/sample/job_conf.sample.yml` (26.1), `job_conf.xml.sample_advanced` (22.05)
- `lib/galaxy/webapps/galaxy/api/__init__.py`, `api/users.py`, `api/configuration.py`, `api/tool_shed_repositories.py`, `api/tools.py`, `api/container_resolution.py`, `api/tool_data.py`, `api/histories.py`, `api/wes.py` (22.05, 26.0, 26.1)
- `lib/galaxy/webapps/galaxy/controllers/admin.py` (22.05)
- `lib/galaxy/authnz/custos_authnz.py` (24.0), `lib/galaxy/authnz/psa_authnz.py`, `lib/galaxy/authnz/managers.py` (26.1)

### Web (read 2026-10-19)

- Galaxy release notes:
  - 20.09: https://docs.galaxyproject.org/en/master/releases/20.09.html
  - 22.05: https://docs.galaxyproject.org/en/master/releases/22.05.html and https://docs.galaxyproject.org/en/master/releases/22.05_announce.html
  - 23.0: https://docs.galaxyproject.org/en/master/releases/23.0.html and https://docs.galaxyproject.org/en/master/releases/23.0_announce_user.html
  - 24.0: https://docs.galaxyproject.org/en/master/releases/24.0.html
  - 24.1: https://docs.galaxyproject.org/en/master/releases/24.1.html
  - 24.2: https://docs.galaxyproject.org/en/master/releases/24.2.html
  - 25.0: https://docs.galaxyproject.org/en/master/releases/25.0.html
- Galaxy admin docs:
  - options: https://docs.galaxyproject.org/en/master/admin/galaxy_options.html
  - authentication: https://docs.galaxyproject.org/en/master/admin/authentication.html
  - jobs: https://docs.galaxyproject.org/en/master/admin/jobs.html
  - dependency resolvers: https://docs.galaxyproject.org/en/master/admin/dependency_resolvers.html
  - container resolvers: https://docs.galaxyproject.org/en/master/admin/container_resolvers.html
  - mulled containers: https://docs.galaxyproject.org/en/master/admin/special_topics/mulled_containers.html
  - data tables: https://docs.galaxyproject.org/en/master/admin/data_tables.html
  - data managers: https://docs.galaxyproject.org/en/master/dev/data_managers.html
  - GA4GH: https://docs.galaxyproject.org/en/latest/admin/ga4gh.html
- Reference data repository: https://galaxyproject.org/admin/reference-data-repo/; UseGalaxy servers: https://galaxyproject.org/usegalaxy/
- usegalaxy.eu terms of service (effective 2026-09-07): https://usegalaxy-eu.github.io/gdpr/tos.html
- Workflow Run RO-Crate:
  - overview: https://www.researchobject.org/workflow-run-crate/
  - profiles: https://www.researchobject.org/workflow-run-crate/profiles/
  - Process Run Crate: https://www.researchobject.org/workflow-run-crate/profiles/process_run_crate/
  - Workflow Run Crate: https://www.researchobject.org/workflow-run-crate/profiles/workflow_run_crate/
  - Provenance Run Crate: https://www.researchobject.org/workflow-run-crate/profiles/provenance_run_crate/
- GA4GH TRS: https://github.com/ga4gh/tool-registry-service-schemas/releases and https://raw.githubusercontent.com/ga4gh/tool-registry-service-schemas/develop/openapi/openapi.yaml
- WorkflowHub: https://about.workflowhub.eu/developer/trs/, https://about.workflowhub.eu/docs/citable/, https://about.workflowhub.eu/docs/maintaining-your-workflow/
- Dockstore: https://docs.dockstore.org/en/stable/getting-started/getting-started-with-galaxy.html, https://docs.dockstore.org/en/latest/advanced-topics/snapshot-and-doi.html
- IWC: https://github.com/galaxyproject/iwc and https://github.com/galaxyproject/iwc/blob/main/workflows/README.md
- Planemo:
  - `planemo test`: https://planemo.readthedocs.io/en/latest/commands/test.html
  - `workflow_test_init`: https://planemo.readthedocs.io/en/latest/commands/workflow_test_init.html
  - `workflow_test_on_invocation`: https://planemo.readthedocs.io/en/latest/commands/workflow_test_on_invocation.html
  - test format: https://planemo.readthedocs.io/en/latest/test_format.html
  - running workflows: https://planemo.readthedocs.io/en/latest/running.html
- Ephemeris: https://ephemeris.readthedocs.io/en/latest/commands/shed-tools.html and https://ephemeris.readthedocs.io/en/latest/commands/workflow-to-tools.html
- Pulsar: https://pulsar.readthedocs.io/en/latest/readme.html, https://pulsar.readthedocs.io/en/latest/galaxy_conf.html; Pulsar Network: https://pulsar-network.readthedocs.io/en/latest/introduction.html
- Total Perspective Vortex: https://total-perspective-vortex.readthedocs.io/en/latest/, https://total-perspective-vortex.readthedocs.io/en/latest/topics/tpv_by_example.html; shared database: https://github.com/galaxyproject/tpv-shared-database
- Tool lists: https://github.com/galaxyproject/usegalaxy-tools and https://github.com/usegalaxy-eu/usegalaxy-eu-tools
- BioCompute Object domains: https://docs.biocomputeobject.org/bco-domains/
- Supabase Vault: https://supabase.com/docs/guides/database/vault

## Postscript, 2026-12-16

This postscript revises the note without rewriting it: the sections above stay as they were written on 2026-10-19. Its own GaaS citations are at `7ca354db68`.

**Pasteur no longer runs 22.05.** Pasteur ran Galaxy 22.05.1, where the `ccqtl-today` fixtures of section 2.4 were recorded, until its upgrade to 26.1.2 (Rémi, 2026-12-10). Two documents on `main` record it, both after this note: the research note on Galaxy's events, "Pasteur has upgraded to 26.1.2 (Rémi, 2026-12-10)" (`docs/research/2026-12-10-galaxy-server-sent-events.md:176`), and ADR 0012, accepted the same day, "Pasteur runs 26.1.2" (`docs/adr/0012-the-sync-wakes-on-galaxy-events-and-keeps-polling.md:8`). The note above never mentions ADR 0012.

**What the upgrade revises.** The note uses 22.05 in two senses. As a release ("on 22.05 the pin is ignored"), it describes Galaxy, and those facts still hold for any instance on that release. As Pasteur's deployment ("Pasteur runs 22.05"), it is out of date, and each conclusion that rests on it is revised here:

- **Section 1, the short answer.** "The one near-term need that only several instances meet is running 22.05 and 26.x side by side during the upgrade" no longer holds: the upgrade is done. The rest of that paragraph stands: if the need is more compute, one Galaxy with Pulsar or TPV does it with no change to GaaS. What only several instances answer is now the lasting needs section 6 lists: another server's tools, data or compute, several in-house instances, or letting users choose. No near-term case for any of them is on record.
- **Section 3.4, the case against I4.** "Against I4 now: Pasteur runs 22.05" no longer applies. By the I4 row itself, Galaxy accepts bearer tokens from any OIDC backend from 26.0, and Pasteur runs 26.1.2, so the release gate is met there; the leaning's "once every instance runs 26.0 or later" now waits on other instances only. That removes the note's stated reason against I4. It does not make I4 viable, because the rest of the row still stands against it:
  - whether Supabase Auth can hand the upstream provider's access token to the server, and refresh it, is still **unverified**;
  - the instance must share an identity provider with GaaS, and each user "should log into Galaxy at least once with this OIDC provider". Which OIDC backends Pasteur's Galaxy has configured, if any, was not read.
- **Section 4.3, W3.** "Pasteur's 22.05 can only use the TRS servers in its own config" is a deployment fact of the same kind, in a place the review did not name. From 23.0 `trs_tool` takes any `trs_url` (the import table of 4.3), so that limit is gone at Pasteur. W3's other objections stand: an outside service on the publish path, and the release act moved out of GaaS.
- **Section 6, the comparison.** The row "Keep 22.05 and 26.1 side by side during the upgrade" describes a need that has passed, and the leaning's second bullet loses "running two releases side by side during the 26.x upgrade". The paragraph after the leaning loses its anchor: the upgrade was "the one near-term case that only several instances answer", and its being temporary was the argument for the cheapest options (A or C for definitions, W1 or W2(b) for versions, C1 for the choice). **The needs left are lasting, so that argument no longer carries.** The leanings of sections 3.1, 4.2 and 4.3 stand on their own reasons, and "name the need before choosing" stands as written.
- **Section 7, questions 1 and 13.** Question 1's first candidate, "Moving off 22.05 with both releases side by side", is gone; the other three stand. Question 13 asked whether an in-place upgrade is the same instance with a new release, or a new instance. The upgrade happened on 2026-12-10, but it does not answer that: the question is how GaaS models a release change, and it stays open as written, until the next time a registered instance changes release. Its last sentence now has a cost attached. Analyses still record no release (section 2.4; `packages/nuxt-galaxy/src/runtime/server/db/schema/galaxy/analyses.ts` has no release column), so GaaS's own rows cannot tell an analysis run on 22.05.1 from one run on 26.1.2. Each job's `galaxy_version` in Galaxy can (5.1).

**What else changed in GaaS since the note.** ADR 0012 (accepted 2026-12-10) added a single-instance assumption that the table of section 2.2, as written on 2026-10-19, did not list: the Galaxy event stream, one connection to the one Galaxy, held by nuxt-galaxy's server (`docs/adr/0012-the-sync-wakes-on-galaxy-events-and-keeps-polling.md:18`) and built with `useGalaxyLayer()` (`packages/nuxt-galaxy/src/runtime/server/plugins/galaxyEvents.server.ts:50`).

**Re-read before acting.** The note's GaaS citations are pinned to `a0e911c71a`, and the code has moved since: ADR 0012, for one, changes how often the sync of item 10 of 2.2 reads an analysis. A reader acting on the note should re-read, at the current commit, whatever file or line it relies on, rather than trust the citation.
