---
title: Production Readiness Phase 3 — Hosted Publication Acceptance and Cleanup
description: Human-approved hosted GitHub publication acceptance with a separate Publisher App, verified PR receipt, deferred paid negative checks, and disposable-resource cleanup.
outline: deep
---

# Production Readiness Phase 3 — Hosted publication acceptance and cleanup

**Date:** 2026-12-26  
**Scope:** Production-readiness Phase 3 (`03-hosted-publication-acceptance.md`) on release
`2fe60996b8803b9896d779421ce6f1c718b43b4d` deployed on the Hostinger VPC. One explicitly approved
paid hosted-publication acceptance run was executed with human-only approvals; Jira remained
disabled and untouched.

## Acceptance boundary

- **Release/image:** `2fe6099`; control-plane image
  `sha256:e9d017a2476a91dfbe3e73ecfd9f6f8787ad711fa8264e5625371cb0ae188b34`.
- **Separate disposable Publisher App:** `aac-phase3-publisher` (App ID `6366879`), distinct from
  the dispatch App `aac-pdn` (`6330513`), installed only on disposable private repository
  `acastillo9/aac-phase3-20261223` (repository ID `1509095766`).
- **Human approvals:** operator `acastillo9` (role `admin`) performed GitHub login and all design,
  plan, finish, and `push_pr` approvals through the console. The agent did not self-approve.
- **Deferred live negative/recovery runs:** additional paid live negative/recovery runs were
  formally deferred to the existing automated/fake coverage by explicit owner acceptance; this is
  recorded as an accepted verification limit, not as completed live coverage.

## Verified publication result

- **Run:** `d68c631b-163e-4cdf-9a04-623870f1ead7` · GitHub Actions `51900634648`.
- **Outcome:** `completed` / `normal_completion` / `push_pr` at sequence `974`; run,
  orchestration, persisted final event, uploaded summary, and Actions conclusion agreed.
- **Candidate/PR:** approved candidate hash `91e6e5c2f31322e81e4843d462d8617f0577f9fabb2b1268ec742718c7e1d96d`;
  branch `feature/minimal-greet`; head `acd654084eaafba72975db8f900cd84556c278e5`; base
  `849729c0866bc25c15c7e0c06f8c16a61885cb08`; one open PR #1; `main` remained unchanged.
- **Bundle/receipt:** committed bundle 714 bytes (sha256 `7bc6eaab…`) uploaded through the
  runner-session endpoint into encrypted artifact storage; independent host/GitHub verification
  persisted receipt `227a603e-0b15-499a-bc80-c22add5f8346`.
- **Artifacts/secret scan:** `events.jsonl` 196,490 bytes (sha256 `818b1bb8…`), `run-summary.json`
  1,805 bytes (sha256 `f98d0eaf…`), Actions artifact `superpowers-agent-51900634648-1` 18,879
  bytes; DB/log/artifact secret-pattern scans returned 0 hits; Jira remained untouched.
- **No forbidden mutations:** no merge, auto-merge, PR approval, branch-protection change,
  direct-base push, force push, tag, or deletion; the agent job never ran `git push`/`gh pr create`
  or received Publisher credentials.

## Cleanup record

- Orphan run `98a45924-a0a3-4be4-95ab-c7be40d8a45c` was finalized as `cancelled` through
  control-plane repositories at sequence `1124` with audit event `run_finalize_cleanup`.
- Disposable repository `acastillo9/aac-phase3-20261223` was deleted (confirmed `404`).
- Publisher App installation `196668683` was uninstalled (HTTP `204`, lookup `404`,
  `installations_count: 0`).
- Disposable Publisher App credentials and allowlist entry were removed from host
  `.env.production`; allowlist was restored to the two production repositories; only
  `control-plane` was recreated and verified healthy. The local Publisher private key file was
  deleted.
- **GitHub App registration cleanup (owner-attested, 2026-12-27):** the owner reported deleting
  disposable registrations `aac-phase3-publisher` (`6366879`) and
  `aac-phase4-publisher-20261226` (`6417183`); production Apps `aac-production-publisher`
  (`6418365`) and `aac-pdn` (`6330513`) remain in use. This is an owner attestation; the agent did
  not independently API-reverify deletion after the session. See
  [Phase 5 owner cleanup attestation](phase-5.md#owner-cleanup-attestation-2026-12-27).
- Sanitized durable evidence remains host-side under
  `/opt/agent-actions-console/.local/phase3/` and `.local/console-ingress/README.md`; no secrets or
  raw transcripts are in the repository.

## Exit criteria

| Criterion | Status | Evidence |
|---|---|---|
| Separate least-privilege Publisher App and exact repository scope verified. | **PASS** | Disposable `aac-phase3-publisher` installed only on the disposable repo; tokens requested only `contents: write` + `pull_requests: write`. |
| One real human-approved candidate produced exactly one open PR and matching verified receipt. | **PASS** | Human `acastillo9/admin` approvals; PR #1 open, `main` unchanged; verified receipt `227a603e…`. |
| Runner, Actions, control plane, database, and artifacts report the same successful outcome. | **PASS** | Run/Actions/event/summary/artifact/receipt evidence agreed; secret scans clean. |
| Agent-side write path remained absent; no merge or unauthorized GitHub mutation occurred. | **PASS** | Workflow stayed `contents: read`; no agent push/PR; no merge/protection/direct-base mutation. |
| Required negative/recovery checks passed or are explicitly listed `BLOCKED` with owner acceptance. | **PASS (owner-accepted scope)** | Additional paid live negative/recovery runs deferred to existing automated/fake coverage by explicit owner acceptance; no unresolved functional blocker. |
| Sanitized evidence is recorded and Jira has not yet been enabled. | **PASS** | This report and host-side sanitized evidence; Jira stayed disabled during Phase 3 (later enabled in Phase 4). |

## Post-phase updates

Phase 4 later enabled Jira intake/lifecycle sync and cut over production (`LM-1`); see
[Production Readiness Phase 4](production-readiness-phase-4-jira-rollout.md). Phase 5 added
scheduled operations/backups/monitoring and recorded the two owner-accepted BLOCKED interims; see
[Phase 5](phase-5.md).
