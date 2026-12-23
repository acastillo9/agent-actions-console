---
title: Terminal Outcome Consistency — Production Readiness Phase 1
description: Reproduced runner/control-plane final-outcome mismatch, authoritative accepted-outcome acknowledgment, duplicate/reconnect behavior, negative-policy proofs, and no-paid-model release evidence.
outline: deep
---

# Terminal outcome consistency — Phase 1 verification

**Date:** 2026-12-23  
**Scope:** Local source/tests/docs only for the Phase 1 production-readiness plan. No deployment, no
publishing/Jira enablement, no real GitHub/Jira mutation, and no paid model calls.

## Baseline reproduction (fixed)

Baseline commit: `5ba77e932450b9c522b828b5fd86e4d22117d302`.

The reported production mismatch was reproduced deterministically before the fix: the runner's
local `factory_v1` lifecycle attempted `failed/workflow_incomplete` (or
`failed/publication_failed` when a verified publication update was not observed), while the
control plane normalized the persisted final event/run row from durable host-owned evidence to
`completed/normal_completion` with `keep_branch` (or a verified `push_pr` receipt). The runner then
logged the local failed status, read the plain durable acknowledgment, and exited `1` while durable
history said `completed` — a deterministic failing assertion (`expected 1 to be 0`) in
`tests/integration/terminal-outcome.test.ts`.

Regression coverage now proves:

- **`keep_branch` durable recovery:** fake Pi factory run with missing verification; an authorized
  host-recorded durable verification exception permits completion without sending a runner policy
  refresh. Runner exits `0`; persisted event, run row, broadcast, uploaded summary, and log use the
  accepted `completed/normal_completion/keep_branch` outcome. A linked Jira work item's desired
  state maps from the accepted durable outcome to `completed/keep_branch`, with no failed desired
  sync operation, and no publication request/receipt row.
- **Verified `push_pr` recovery:** fake Pi/fake GitHub/real PostgreSQL publisher flow with the
  verified runner update suppressed (simulating a lost update/timing divergence). Durable control
  plane verifies the PR receipt while the runner locally times out as
  `failed/publication_failed`; the accepted outcome is the verified
  `completed/normal_completion/push_pr` with the exact receipt/branch/commit. Runner exits `0`;
  summary and durable final event use the accepted verified outcome.
- **Negative policy classes stay fail-closed:** normalization recovers only the existing
  recoverable `failed/workflow_incomplete` and `failed/publication_failed` factory classes.
  Missing design/plan/finish approvals, missing execution/review/verification evidence (without an
  authorized exception), and `push_pr` without a persisted verified receipt remain failed.
  Provider errors, unexpected Pi exit, settle/inactivity/awaiting-human/deadline/checkpoint
  failures, cancellation, and checkpointed outcomes remain unchanged and are never normalized to
  success.

## Implemented contract

- **Protocol (`packages/protocol`):** `RunFinalizedOutcomeSchema`/`AcceptedFinalOutcomeSchema`
  add a strictly validated, bounded `acceptedOutcome` (`runId`, status, reason, summary, branch,
  commit, pull request, error, finishOption, publicationReceipt, optional messageCount/sessionId)
  to `runner_event_ack`; ordinary event acknowledgments remain unchanged. `finalizedOutcomeFromPayload`
  builds the canonical outcome.
- **Control plane:** `runner-socket.ts` normalizes final payloads before persistence (no raw
  fallback on normalization failure), returns the canonical persisted accepted outcome for initial
  and duplicate/retry acknowledgments, treats duplicate finals idempotently without re-applying
  terminal orchestration/broadcast/audit side effects, and permits only a narrow final-event
  replay reconnect: same run identity, latest persisted event is `run_finalized`, registration
  `lastAckedSequence` is exactly one below that sequence, and the connection may send only the
  duplicate final event to obtain the canonical outcome (no commands/new events/state mutations).
  Late registrations without that pending final binding remain `RUN_ALREADY_FINISHED`.
- **Runner:** waits for the acknowledgment's matching accepted outcome (bounded by
  `--final-ack-timeout-ms`), exits from the accepted status rather than its stale local payload
  (`0` for non-`failed`, `1` for accepted `failed`, missing/malformed/mismatched/timeout/fatal
  cases), rewrites `run-summary.json` from the accepted outcome with `attemptedOutcome` and
  `acceptedOutcome` metadata when they differ (keeping `events.jsonl` as the attempted final
  event), and logs the accepted status/reason/finish option. The outbox preserves a pending
  `run_finalized` event across resync until explicitly acknowledged, and the client refreshes
  auth on 401 during final replay (fresh OIDC or static dev/test token fallback).
- **Coordination:** control plane and runner releases carrying this contract must be upgraded
  together; an updated runner fails closed on an old plain final ack and an older strict-schema
  runner rejects the additive field on a final acknowledgment.

## Safety evidence retained

- `keep_branch` completion without a publication request/receipt is verified for the default
  non-publishing path; hosted candidate requests remain cancelled/unpublished with no verified
  receipt, Publisher App token, push, or pull request.
- `push_pr` without a matching independently verified receipt still fails.
- Factory/publication negative policies are covered by protocol, control-plane orchestration,
  runner lifecycle, and integration tests.
- Duplicate/replayed final events return the same canonical accepted outcome with exactly one
  persisted terminal event; reconnect after a dropped final acknowledgment replays the pending
  final event without duplicate persisted terminal events or contradictory exit results.
- Jira desired-state mapping consumes the accepted durable run/event outcome, never the runner's
  stale local payload.
- No secrets appear in the expanded acknowledgment, summary/event artifacts, logs, events, audit,
  or database; redaction canaries cover the new acknowledgment and artifact metadata.

## Automated verification (Node 22.23.1, pnpm 11.5.3, PostgreSQL 18.7)

Commands run in the release gate order:

- `pnpm lint` — **passed**
- `pnpm typecheck` — **passed**
- `pnpm test` — **passed** (69 files, 345 passed, 1 skipped; 346 total)
- `pnpm build` — **passed**
- `pnpm docs:test` — **passed** (VitePress build; 7 documentation preview browser tests + 1 dev-server regression test)
- `pnpm test:integration` — **passed** (11 files, 47 tests)
- `pnpm --filter @agent-actions-console/web test:e2e` — **passed** (5 Playwright specs: local bridge, control plane, Phase 3 workflow, Jira sync UI/roles)
- `pnpm audit --prod` — **passed** (no known vulnerabilities found)

Focused additions include:
`packages/protocol/test/relay.test.ts`,
`packages/runner-bridge/test/remote/{runner-finalization,outbox,artifacts,client}.test.ts`,
`apps/control-plane/test/orchestration.test.ts`,
`tests/integration/{terminal-outcome,publication,security}.test.ts`.

No live smoke/phase3 paid commands, deployment, publishing/Jira enablement, or real external
mutations were run.

## Residual risks / limits

- **Coordinated upgrade:** old/new control-plane/runner mixes around final-event acknowledgment
  fail closed (exit `1`) rather than silently trusting a stale outcome; deploy both from the same
  release.
- **Post-ack summary rewrite:** when normalization changes the outcome, the persisted final-event
  artifact manifest still describes the pre-ack summary file while the uploaded `run-summary.json`
  is rewritten with the accepted outcome and attempted/accepted metadata and `events.jsonl`
  retains the attempted final event. Consumers should read the accepted outcome metadata/summary
  rather than expecting the pre-ack manifest hash to match the rewritten summary.
- **Jira/publishing remain disabled by default** and were not live-accepted in this phase; no
  production VPC or external resources were touched.
