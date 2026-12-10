# Landing Batch 02 — integrated branch + manifest

Prepared 2026-12-09 (local only — nothing pushed, no GitHub connector used).
Coordinator integration of the six round-2/round-3 workstream branches onto RC6.

## Integrated branch

- **Worktree:** `~/workspace/tugpt-batch02`
- **Branch:** `batch/landing-02-integration`
- **Base:** RC6 `505bab8` (verified remote RC6 HEAD before integration)
- **Final HEAD:** `29234bb`
- **Range:** 61 commits (6 merge commits + 5 integration-fix commits + workstream commits)
- **Total delta vs RC6:** 201 files, +16,533 / −298

### Scope note — branch tips moved during preparation (freeze applied)

The task spec named the branch tips as of round 2 (frontend `993ff90`, backend `febad6f`,
m365 `63e8099`, business `94325f2`, media `783e7dc`, broker `9ee200b`). All six branches had
advanced with paul-directed round-3 work by integration time. The batch integrates the
**frozen tips** below (round-3 work included — it is the same paul-directed workstreams:
frontend F-4/F-8 + picker third state; backend DEADLINE_EXCEEDED vocabulary + cancellation
propagation + pending-auth consume fix; M365 Graph client + read-first tools + scope
least-privilege; CRM foundation expansion; media moderation + cancellation; broker race
property tests). One post-freeze delta remains outside the batch (see §6).

| # | Merge commit | Workstream | Frozen tip merged |
|---|---|---|---|
| 1 | `18a17fb` | Frontend & Workspace | `feat/frontend-picker-wiring` @ `19be1a4` |
| 2 | `d4e5133` | Backend & AI runtime | `feat/backend-runtime-r2` @ `df0fa66` |
| 3 | `c98d0bd` | Microsoft 365 | `feat/m365-tasks` @ `6530f1c` |
| 4 | `3bfa60d` | Business products | `feat/business-products-r2` @ `dab154a` (rewritten lineage, see §3a) |
| 5 | `d1d3e81` | Media | `feat/media-executor-port` @ `d3f2e0c` |
| 6 | `b3b89b7` | QA/security — broker | `feat/broker-single-instance` @ `7c75dde` (rewritten lineage, see §3a) |

Integration-fix commits on top: `b1e33da` (docs inventory), `1e61e01` (connect-server
integration fixes), `6798473` (SSO guard re-pin), `695bb7e` (Teams fixture TLD),
`29234bb` (microsoft-graph inventories).

## 1. Contents per workstream

**Frontend & Workspace** (`505bab8..19be1a4` on the branch, incl. its pre-batch base commits
from `031c6de`): F-0 picker filter wiring, F-1 Connect link (already in RC6 via Batch 01;
content-identical), F-2 chat i18n sweep (EN+ES), F-3 shell org switcher in both shells,
F-5 catalogue empty state, F-6 proactive Connect entry, F-4 onboarding create-organization
flow, F-8 canonical account link, slug-conflict error code, picker "all attached" third state.

**Backend & AI runtime** (`06eaf7f..df0fa66`): connect-server's first test suite (49 tests),
tool-execution deadline coupling, verified-tool-models gate diagnostics, DEADLINE_EXCEEDED
audit vocabulary (migration `20261129000010` + pgTAP), cancellation propagation into the
FreeBusy fetch, pending-authorization consume proof fix, approved-write re-execution proof.

**Microsoft 365** (`7432f8a..6530f1c`): connection-identity wiring (Outlook UPN), OAuth scope
parameterization + granted-scope reconciliation + identity capture, capability seed migration
`20261129000001`, scope least-privilege correction `20261129000011`, new `@tugpt/microsoft-graph`
package, read-first Graph tools (mail/files/Excel/Teams/calendar events), per-capability
Connect/Reconnect buttons, registry expectation tests.

**Business products** (rewritten `a195e69..dab154a`): WhatsApp gate separation (migration
`20261129000003`, outbound provably independent of the DB flag), CRM thin slice (migration
`20261129000002`) + foundation expansion (migration `20261129000012`: companies, activity tags,
crm.* capability seed) + companies API, meeting-intelligence pipeline spike.

**Media** (`7139a51..d3f2e0c`): PR #6 ComfyUI executor port (21 verbatim files + merges),
shared-queue lane discipline + regression tests, quota guard (missing limits row fails
closed), media-e2e CI job, pre-submission prompt moderation, worker cancellation observation.

**QA/security — broker** (rewritten `543de1b..7c75dde`): broker bootstrap (content-identical
to Batch 01's landed `44ceed2`), fixture correction, single-instance advisory lock, C1-G2/G6
degradation marking + `last_error_code`, C1-G4 transient-error mapping, C1-G1 post-lock
backstop, distributed replay protection (Postgres nonce store, migration `20261129000004`),
staging Compose broker service (replicas=1, internal network) + fail-closed preflight check,
replay/revocation race property tests.

## 2. Collision resolutions

**(a) Three migrations numbered 20261129000001 — resolved by source-branch rewrite, NOT by
in-merge rename.** First attempt (rename inside the merge commits) was proven wrong
empirically: `migration-integrity verify --base HEAD --history` flagged both renames as
`HISTORY_DELETED_MIGRATION` + `HISTORY_MANIFEST_ENTRY_REMOVED` — the checker walks merged
second-parent histories, so an in-merge rename would poison every future PR's history gate
after landing. Resolution: the two affected **unpushed local** branches were rewritten so
the migrations are born under their final names (business: `a195e69` introduces
`20261129000003_whatsapp_inbound_flag.sql`; broker: `6d88052` introduces
`20261129000004_broker_request_nonces.sql`; checksum manifest keys renamed with hashes
preserved, via the repo's update script thereafter; pre-rewrite tips kept as local tags
`biz-prerename-backup` / `broker-prerename-backup`). Final 20261129 sequence:
`000001` microsoft365_capabilities, `000002` crm_thin_slice, `000003` whatsapp_inbound_flag,
`000004` broker_request_nonces, `000010` deadline_exceeded_outcome, `000011`
microsoft_scope_least_privilege, `000012` crm_foundation_expansion. **154 migrations,
154 manifest entries.** The M365 pgTAP suite header and the database-tests doc still cite
the microsoft migration as `20261129000001` (correct); the WhatsApp doc row was corrected
to `000003` in `b1e33da`.

**(b) Migrations-doc sample:** media and QA branches had refreshed it to their own states
(147 and 148). Resolved in the broker merge to the final true state — **154 migrations,
latest `20261129000012`** — and `server-migrations-doc` passes.

**(c) docker-compose.staging.yml:** only the QA branch touched it (broker service +57/−2).
No cross-branch conflict materialized; the preflight test suite passes all cases including
the two new broker-single-instance negatives.

**(d) pnpm-lock.yaml:** backend/M365 hand-edits merged automatically;
`pnpm install --frozen-lockfile` succeeds on the integrated tree and the full turbo build
passes 16/16 — the merged lockfile is valid.

**checksums.json** conflicted at the m365, business and broker merges (each branch appended
entries): resolved each time by taking the integrated side and re-adding the incoming
migrations with the repo's own `update-migration-checksums.cjs`; final manifest verified
consistent after every merge.

## 3. Integration fixes found by the combined run (all fixed on the batch branch)

1. `1e61e01` — **MCP connection record shape:** backend's mcp-execution test expected the
   pre-M365 record; the directory now carries `externalAccountId: null` for MCP endpoints
   (M365 identity wiring). Expectation updated with the reason recorded.
2. `1e61e01` — **Microsoft start side effect:** M365's start inserted the pending connection
   BEFORE loading the OAuth client, so an unprovisioned start left an orphan
   `requires_authorization` row — contradicting the Google flow's fail-closed-no-side-effects
   contract that the ported backend negative case pins. Start now resolves client + state
   secret before any insert (pure reads reordered; no behavior change on the happy path).
   The same commit set merges the backend suite's 7 negative cases (tampered/malformed/
   expired state, no-refresh-token, transport failure, broker failure, unprovisioned start)
   into the canonical `microsoft-oauth.test.ts` (17 tests total for the module).
3. `6798473` — **SSO guard-integrity freeze:** the business workstream's intentional
   `proxy.ts` changes (CRM prefix + gate-separation comment) broke the byte-exact pin from
   the SSO boundary work — the single failure in the full web run. Pin re-issued for the
   integrated file with the reason in the test; no SSO logic changed; proxy-route-coverage
   stays green. **Reviewer attention:** this is a deliberate re-pin of a security-boundary
   freeze; the PR description must call it out.
4. `695bb7e` — **Fixture TLD:** the M365 tools test's realistic Teams channel id
   (`19:chan@thread.tacv2`) tripped the RFC 2606 fixture guard (T7). Fixture now uses
   `thread.example`; the id is opaque to the tool.
5. `29234bb` — **Package inventories:** the new `@tugpt/microsoft-graph` package was missing
   from the README monorepo tree and from the ADR-006 cut-provider scan roots. Both updated;
   the scan covers the package and passes.
6. `b1e33da` — **pgTAP inventory doc:** count corrected to the integrated 103 suites; rows
   added for the microsoft365 and deadline_exceeded suites; WhatsApp migration reference
   corrected after the renumber.

## 4. Integration + regression results (integrated tree @ `29234bb`)

Migration integrity (repo tool, run directly):
- `verify` — **OK** (154 migrations / 154 manifest entries)
- `verify --base 505bab8` — **OK** (immutability vs RC6)
- `verify --base HEAD --history` — **OK** (270 commits walked from the manifest anchor; no
  deleted/modified/re-hashed migration anywhere in the integrated history)

Packages:
- `@tugpt/credential-broker`: **165 passed / 21 skipped** (all skips PG-gated; owed live)
- `@tugpt/connect-server`: **56/56 passed**
- `@tugpt/connect-runtime`: **273/273 passed**
- `@tugpt/microsoft-graph`: **9/9 passed**
- `@tugpt/ai-providers` (media): **298/298 passed**

Web (`apps/web`): full suite **2351 passed / 59 skipped / 1 failed**, the one failure being
the guard-integrity pin (§3.3), fixed and re-verified (guard + proxy coverage 11/11).
Targeted subsets (chat, connect, shell, CRM, webhooks, integrations): 533 passed / 5
pre-existing skips. **Typecheck: clean.** Turbo build (all packages + apps): **16/16.**

Worker (`apps/worker`): every one of the 46 test files was run (in groups, sequentially —
parallel runs in this sandbox produce contention artifacts). All green **except** the three
documented baseline files, at exactly their baseline counts and failure modes:
- `egress-probe` — **2 failed** (environment: this sandbox's egress transits a proxy, so the
  direct-egress control connects; pre-existing)
- `migration-integrity` — **1 failed** (the history-walk test hits vitest's 5 s timeout in
  this environment; the identical check run directly via the repo tool passes — see above)
- `migration-integrity-ci` — **2 failed** (same 5 s timeout class on the clone-based tests)
- `staging-preflight.test.sh` — **all cases pass**, incl. broker-single-instance negatives
- **Classification: the full worker suite is NOT classified as passing.** The five failures
  above are the complete failure set observed across all 46 files; all are pre-existing
  environment-class failures, none touches a file or behavior in this batch. (The batch
  also eliminates the old server-migrations-doc baseline failures — that suite passes.)

pgTAP: **103 suites** now on disk (98 at Batch 01 + microsoft365, deadline_exceeded,
whatsapp_inbound, crm_thin_slice, crm_foundation_expansion). **None executed** — no Postgres
exists in this environment. The staging acceptance gate is therefore: **103 pgTAP suites +
the PG-gated broker contract tests (21 skipped in the broker package run), zero skipped in
the designated suites**, all owed live on the staging database.

## 5. Proposed GitHub sequence (after paul's consolidated approval)

1. `create_branch` via the GitHub connector: branch `batch/landing-02` **from
   `a5/rc6-candidate`** (explicit RC6 ancestry — the Batch 01 lesson; verify the created
   branch's parent is `505bab8` before pushing anything).
2. Push the integrated branch content (file-based `push-files` from
   `~/workspace/tugpt-batch02`, paths = the 201-file delta) in as few calls as the tool
   allows; verify the remote branch tree matches local `29234bb` content (diff of file
   lists + spot hashes).
3. Open a normal PR `batch/landing-02` → `a5/rc6-candidate` with this manifest as the PR
   body (the §3.3 re-pin called out explicitly).
4. Checks: connector/CI status on the PR; the local evidence in §4 stands as the regression
   record (CI in this repo is the same vitest + integrity tooling).
5. Merge (merge commit, no squash — the migration history model depends on commit-level
   provenance), then verify RC6 HEAD and re-run `migration-integrity verify --base
   <pre-batch RC6>` against the landed tree.

**The exact approval paul will be asked for:** one consolidated approval to (a) create
branch `batch/landing-02` from RC6 `505bab8`, (b) push the integrated content of
`batch/landing-02-integration` @ `29234bb` (201 files, +16,533/−298, 7 new migrations:
`20261129000001/2/3/4/10/11/12`), (c) open the PR into `a5/rc6-candidate`, and (d) merge it
when checks pass — with the §3.3 SSO proxy.ts re-pin and the §3a branch rewrites explicitly
noted. No main merge, no production, no other branches touched.

## 6. Post-freeze delta (NOT in this batch)

`feat/business-products-r2` advanced two commits after the freeze, at `b7a7305`:
`f82f264` (caller-intersection extraction) and `b7a7305` (CRM read-only agent tools,
registered not enabled). Both are round-3 business work; they are candidates for Batch 03
or a Batch 02 amendment at paul's direction. All other source branches still sit at their
frozen tips. The broker worktree also carries an uncommitted modification to
`packages/credential-broker/src/service.test.ts` and two untracked verifier probe files —
workstream WIP, untouched by this integration.
