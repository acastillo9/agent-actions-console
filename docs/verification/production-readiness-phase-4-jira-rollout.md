---
title: Production Readiness Phase 4 — Jira Staged Rollout and Production Cutover
description: Jira intake/lifecycle sync staged rollout (dry-run, intake-only, simulated sync, disposable vertical path, failure/recovery) and controlled production LM-1 cutover with cancellation finalization fix.
outline: deep
---

# Production Readiness Phase 4 — Jira staged rollout and production cutover

**Date:** 2026-12-27  
**Scope:** Production-readiness Phase 4 (`04-jira-staged-rollout.md`) on release
`4e6c4231fd37f0d29fd19192da496cc50e051931` on the Hostinger VPC. Includes cancellation
finalization fix, Jira Stages A–E, separately approved production cutover (`LM-1`), and disposable
cleanup. No secrets, private keys, or `.env.production` contents are recorded here.

## Release and cancellation finalization fix

- **Release deployed:** `4e6c4231fd37f0d29fd19192da496cc50e051931`; running/tagged image
  `sha256:31d01478cd220b265682fba6482dcff50c524544377f5610b63e9671189f4aa0`.
- **Fix:** offline finalization now preserves operator cancellation: when `cancel_requested_at` is
  set, finalize emits `cancelled/cancelled` (null error) instead of `failed/runner_unreachable`;
  without a cancellation request it stays `failed/runner_unreachable`. Covered by PostgreSQL DB
  tests and documented in `docs/operations.md`.
- **Redeploy/backup:** rollback tag `pre-cancel-fix-rollback` (`sha256:e9d017a2…`); pre-cutover
  backup `backups/agent-actions-console/20261227T140555Z`.
- **Gate:** `pnpm lint`, `pnpm typecheck`, `pnpm build` passed; **72 files / 351 passed + 1
  skipped**, **11 integration files / 47 passed**, **docs 7 preview + 1 dev**, **5 e2e**, and
  `pnpm audit --prod` clean.

## Staged rollout evidence

- **Stage A — validation-only (`JIRA_DRY_RUN=true`, `JIRA_SYNC_MODE=disabled`, publishing
  disabled):** production config validation and visible dry-run state passed; an authorized human
  moved one disposable issue to Ready; signed acceptance, authenticated current-state fetch, and
  `dry_run_validated` receipt succeeded; no work item, dispatch, paid model call, publication, Jira
  write, or live outbox side effect occurred. Wrong signature/missing identifier/stale or wrong
  project/type/unauthorized actor cases failed closed.
- **Stage B — live intake, no Jira writes:** a fresh disposable issue produced exactly one work
  item, pending run, fixed central workflow dispatch, runner correlation, automatic `start`, and
  one objective prompt. Outbox metadata existed with zero Jira transitions/comments. Explicit admin
  cancellation stopped model spend; cancellation stayed distinct and failure did not auto-requeue.
  Duplicate webhook replay created no duplicate work/run/dispatch/prompt.
- **Stage C — simulated sync (`JIRA_SYNC_MODE=dry_run`):** simulated operations showed target
  plans and UI rollout state; no Jira HTTP writes occurred; active/cancelled runs and durable
  metadata were preserved.
- **Stage D — disposable vertical acceptance:** disposable issue `ACAST4-4` reached In Review only
  after human design/plan/finish/candidate-bound `push_pr` approvals and matching verified receipt
  `b95880ad-2c69-4a8e-907a-2d040b2bdea7` for disposable PR #1. One work item/run/branch/PR, exact
  verified PR URL + console link in Jira, no auto-merge, no Jira Done/resolution, no duplicate side
  effects, no agent-side push, and no secret/raw-objective leakage.
- **Stage E — failure/recovery/conflict:** duplicate/different-delivery replay and restart created
  no duplicates; bounded Jira 429/5xx retries and visible dead letters; only per-repository admins
  could retry latest dead letters; service-account transitions/comments never created/withdrew
  work; Ready withdrawal before dispatch cancelled queued work and after dispatch recorded conflict
  without auto-cancel; `keep_branch` mapped to Completed (never In Review); failed publication and
  reported PR URLs never produced In Review; checkpointed mapped to Agent Paused and never
  auto-resumed; disabling sync/intake preserved active runs/outbox metadata and re-enabling
  recovered without duplicates. Additional disposable issues reused existing fake/automated
  coverage where allowed by the plan.

## Production preparation and cutover

- **Production Jira:** existing Jira Cloud site, project `LM` (`Lora Marketplace`), dedicated
  `Jira Bot` service account with mapped-project browse/transition/comment rights, separate signed
  webhook scoped to `project = LM`, and configured per-category statuses/transition targets and
  acceptance field. Production webhook stayed private host-side.
- **Production mapping/publisher:** target `acastillo9/lora-marketplace` (immutable repository ID
  `1508104982`, base `refs/heads/main`, model `deepseek-v4.1-flash`, `inline`,
  `automatic + factory_v1`); separate Publisher App `aac-production-publisher` (`6418365`)
  installed only on that repository, distinct from dispatch App `aac-pdn` (`6330513`).
- **Stage F — production `LM-1`:**
  - Run `d62f9ab6-e883-49ef-ae4b-d6675bf39bfe` · GitHub Actions `52120567673` (success).
  - Outcome `completed` / `normal_completion` / `push_pr`.
  - Branch `feature/api-version`, head `fe956501bfa358cb3d3fe9bf4aa92ab83f8f6265`, base `main`
    `0c527d2dee2b70e0b343033fc4146011bf8a22a4`; open PR
    `https://github.com/acastillo9/lora-marketplace/pull/1`; `main` unmerged.
  - Verified receipt `a0776f88-abe5-41a4-876b-9bb835547aad`; Jira `LM-1` moved to In Review
    (`10017`, resolution `null`, 7 bounded comments with exact verified PR URL + console link).
  - Design, plan, finish, and `push_pr` approvals performed by human `acastillo9/admin`; no
    auto-merge and no Jira Done/resolution.
- **Live rollout flags after cutover:** `jiraEnabled=true`, `jiraSyncMode=enabled`,
  `publishingEnabled=true`; 0 active runs/work items. Application-level rollback controls remain
  `JIRA_SYNC_MODE=disabled`, `JIRA_ENABLED=false`, and `PUBLISHING_ENABLED=false` (no data deletion
  or active-run cancellation).

## Disposable cleanup

- Disposable Jira project `ACAST4` (confirmed `404`) and disposable signed webhook deleted.
- Disposable repository `acastillo9/aac-phase4-disposable-20261226` deleted (confirmed `404`);
  disposable Publisher App installation `198083834` uninstalled; `ALLOWED_REPOSITORIES` restored
  to the two production repositories.
- Disposable env backups/keys removed; production `LM-1`, PR #1, receipt, and Jira In Review were
  unaffected.
- **GitHub UI cleanup (owner-attested, 2026-12-27):** owner reported deleting disposable App
  registrations `aac-phase4-publisher-20261226` (`6417183`) and older `aac-phase3-publisher`
  (`6366879`). Production `aac-production-publisher` (`6418365`) and `aac-pdn` (`6330513`) remain
  in use. Not independently API-reverified by the agent; see
  [Phase 5 owner cleanup attestation](phase-5.md#owner-cleanup-attestation-2026-12-27).

## Exit criteria

| Criterion | Status | Evidence |
|---|---|---|
| Dry-run, intake-only, and simulated-sync stages each prove their no-side-effect boundaries. | **PASS** | Stages A–C evidence above; no unauthorized work items/dispatch/Jira writes. |
| One disposable Jira issue reaches In Review only through a matching verified GitHub PR receipt. | **PASS** | `ACAST4-4` → In Review via verified receipt `b95880ad…` for exact disposable PR URL. |
| Exactly one run/branch/PR and no duplicate Jira writes occur across replay/restart. | **PASS** | Stage D/E replay/restart checks; one work item/run/branch/PR. |
| Negative, withdrawal, failure, checkpoint, authorization, and dead-letter behaviors satisfy policy. | **PASS** | Stage E checks (additional disposable issues reused fake/automated coverage where allowed). |
| No auto-merge, Done/resolution, auto-requeue, auto-resume, or agent-side publication occurs. | **PASS** | Verified receipt-only In Review; no Done/merge; human approvals; agent workflow read-only. |
| First production cutover is separately approved and sanitized evidence is recorded. | **PASS** | Separately approved `LM-1` cutover above; sanitized evidence only; no secrets recorded. |

## Post-phase state

Phase 5 completed production operations on 2026-12-27 (4 PASS / 2 owner-deferred BLOCKED) with the
production application image unchanged from `4e6c423`; see [Phase 5](phase-5.md).
