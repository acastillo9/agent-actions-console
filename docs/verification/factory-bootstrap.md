---
title: Factory Bootstrap and Supervision (Plan 1)
description: Implemented contracts, migrations, tests, limitations, and follow-up interfaces for automatic factory bootstrap and factory_v1 completion policy.
outline: deep
---

# Factory bootstrap and supervision — Plan 1 verification

**Date:** 2026-12-21  
**Scope:** Plan 1 automatic bootstrap and durable supervision only (no Jira integration or
publication/push implementation). Node 22.23.1, pnpm 11.5.3, PostgreSQL 18.7, fake Pi/local
fixtures only; no paid model calls or external changes.

## Implemented contracts

### Protocol (`packages/protocol`)

- `src/factory.ts` adds strict shared contracts and pure policy:
  - `START_MODES = ["manual", "automatic"]`, `SUPERVISION_POLICIES = ["legacy", "factory_v1"]`,
    `FACTORY_POLICY_VERSION = 1`.
  - `BOOTSTRAP_STATES` (`not_required`, `skipped_resume`, `pending`, `start_sent`,
    `start_accepted`, `prompt_pending`, `prompt_sent`, `prompt_accepted`, `failed`) and
    `FACTORY_STATES` (`not_applicable`, `bootstrapping`, `active`, `waiting_for_human_input`,
    `waiting_for_approval`, `ready_for_finish`, `completed`, `failed`, `cancelled`,
    `checkpointed`).
  - `RunOrchestrationSnapshotSchema` (bounded policy/version, bootstrap command ids/objective hash/
    error, factory state/reason, gate state including publication extension point and finish
    option, bounded `verificationFailures`, durable approval records, authorized verification
    exception, timestamps), `FactoryApprovalRecordSchema`,
    `FactoryVerificationExceptionSchema`, `FactoryGateStateSchema`.
  - `deriveFactoryPolicyEvidence`, `deriveFactoryPolicyEvidenceFromProjection`,
    `evaluateFactoryPolicy`, `evaluateFactoryCompletion`, and `inferFinishOptionIdFromChoice`.
- `src/relay.ts`: registration accepts optional validated `startMode`/`supervisionPolicy`;
  control-to-runner adds strict `runner_policy` frame (`supervisionPolicy`, `policyVersion`,
  nullable bounded `verificationException`).
- `src/finalized.ts`: `run_finalized.payload` adds optional `finishOption` (`push_pr`,
  `keep_branch`, `merge_local`, null) retaining explicit finish outcomes for downstream mapping.
- Protocol version remains 1; no new browser command types or event types; sequence rules unchanged.

### Database migration (`apps/control-plane/src/db/migrations.ts`)

Migration `3` (`factory_bootstrap_and_supervision_policy`):

- `run_orchestration` (one-to-one with `runs`): start mode, supervision policy/version, bootstrap
  state/start+prompt command ids/objective hash/error, factory state/reason, gate columns
  (bootstrap, design/plan approvals, execution/review, verification, finish+option, publication),
  bounded `verification_failures` list, timestamps; existing runs backfilled manual/legacy.
- `run_approval_records`: durable decision outcome/approved/selected choice, structured approval
  id, dialog request id, tool call id, summary, artifact path, candidate revision, actor type/id/
  login/role, timeout flag, timestamp; indexes by run/kind and partial unique correlations.
- `run_verification_exceptions`: durable authorized exception id/run/reason/actor/revision/time.
- `commands` adds nullable `sender_type`, `sender_id`, `sender_role` for audit-grade decision actor
  attribution. All new tables cascade-delete with retained run cleanup.

### Control plane (`apps/control-plane`)

- `src/orchestration/repository.ts` + `src/orchestration/service.ts`:
  - Automatic bootstrap only after pending-run/runner correlation and successful registration
    (`runnerConnectedAt`); deterministic `bootstrap:start:<runId>` then
    `bootstrap:prompt:<runId>` commands with request hashes persisted before delivery; no prompt
    until start acknowledgment/completion plus ready state; explicit `bootstrap_failed` on
    rejection with no automatic retry; reconnect/operator reconnect/restart reconcile from durable
    command state and redeliver only unfinished commands; manual/external runs default
    manual/legacy; checkpoint resumes record `skipped_resume` and never replay the objective.
  - Durable approval recording from operator `dialog_response` acknowledgements (actor type/id/
    login/role from command row), observed `dialog_resolved`, and structured approval reports;
    agent-reported approval without an observed operator decision is recorded non-approved;
    cancellation/decline/timeout/free text/acknowledgements remain non-approval.
  - Host factory state/gate derivation from durable policy/approvals/projection/exception/lifecycle;
    stopped/provisional transport completion is not terminal factory success.
  - Finalization normalization: factory `completed` with unmet durable gates is rewritten
    `failed/workflow_incomplete`; an authorized exception can only satisfy a gate that was
    otherwise met, with verification reported as `exception` rather than green.
- `src/dispatch/service.ts`: strict optional `startMode`/`supervisionPolicy` in dispatch input and
  request hash (future Jira/source fields rejected), persisted with the pending run before GitHub
  dispatch, and passed as fixed workflow inputs `start_mode`/`supervision_policy`.
- `src/relay/runner-socket.ts`: validates registration policy matches stored policy; sends
  `runner_policy`; prepares/redelivers bootstrap commands; records orchestration updates for
  relevant durable events; normalizes finalized payloads; refreshes offline/restart state.
- `src/relay/operator-socket.ts`: stores actor metadata on persisted commands and reconciles
  orchestration on operator connection without triggering pre-registration bootstrap.
- `src/server.ts`: run list/detail add additive orchestration metadata/full snapshot; new
  approver/admin `POST /api/runs/:id/verification-exception` records audited durable exception and
  pushes `runner_policy`; maintenance reconciles active automatic runs.
- `src/auth/policy.ts`: `verification_exception` action requires approver/admin.

### Runner bridge and companion

- `src/remote/registration.ts`: parses/validates `RUN_START_MODE`/`--start-mode` and
  `RUN_SUPERVISION_POLICY`/`--supervision-policy`; forwards registration metadata.
- `src/remote/client.ts`/`src/remote/runner.ts`: handle `runner_policy` updates and pass policy +
  verification exception to lifecycle; default remains manual/legacy.
- `src/lifecycle.ts`: on clean normal completion under `factory_v1`, evaluates the shared protocol
  policy against durable events; unmet gates finalize `failed/workflow_incomplete` with bounded
  missing-gate summary. Cancellation, checkpoint, provider/process errors, and timeouts keep their
  existing typed outcomes. `run_finalized` carries explicit `finishOption`.
- `packages/pi-extension/src/context.ts`: adds compaction-surviving `factory_v1` expectations
  (required structured reporting/approvals, no auto-approval or autonomous continuation prompts,
  `keep_branch` non-publishing semantics, workflow_incomplete waiting state).
- `.github/workflows/superpowers-agent.yml`: validates/passes `start_mode` and
  `supervision_policy` choice inputs and runner flags; still read-only `contents: read` +
  `id-token: write`, no publish.

### Dashboard (`apps/web`)

- `api/runs.ts` DTOs add additive start/policy/bootstrap/factory summary fields and full
  `orchestration`; dispatch input adds strict optional policy fields; account for exception API.
- `OrchestrationCard` renders host orchestration separately from `PhaseStepper`: start/policy,
  bootstrap state/error/command ids/objective hash, factory state/reason, gate states, finish
  option, publication gate, unresolved failed verification, authorized exception warning, durable
  decision records with actor role/revision; text-only React rendering.
- `RunList` shows additive start/policy/bootstrap/factory metadata/errors; `RunDetail`/`RunWorkspace`
  pass the orchestration snapshot; `NewRun` defaults to manual/legacy and exposes admin-selectable
  automatic/factory_v1 (omitted from request body when defaults, server validation authoritative).

## Follow-up durable interfaces for Plans 2–4

- **Plan 2 (publication):** use `FactoryPolicyOptions.requirePublicationForPushPr` and add
  `FactoryGateState.publication` / durable publication receipt records; keep `finishOption`
  (`push_pr` vs `keep_branch`/`merge_local`) and `run_finalized.finishOption` for receipt
  verification. Do not treat a reported PR URL as a verified publication receipt.
- **Plan 3 (Jira request):** dispatch with validated `startMode: "automatic"`,
  `supervisionPolicy: "factory_v1"`, and keep future Jira source identity server-owned/separate
  from trusted browser input (do not add it to `POST /api/runs`). Consume orchestration
  `factoryState`, `bootstrapState`, gates, durable approvals, exception, and `finishOption`.
- **Plan 4 (Jira mapping):** read `run_finalized` status/reason/`finishOption`, orchestration
  terminal state, durable `run_approval_records` (kind/outcome/choice/actor role/correlation/
  candidate revision), and `run_verification_exceptions`; distinguish `failed/workflow_incomplete`
  from cancellation/checkpoint/provider/process/timeout failures.

## Focused and full automated verification

Commands were run with Node 22.23.1 and pinned pnpm 11.5.3; PostgreSQL tests used local disposable
databases and fake Pi/local fixtures only. Results are recorded after the full gate below.

- Focused protocol/policy: `pnpm exec vitest run packages/protocol/test/factory.test.ts packages/protocol/test/relay.test.ts`
- Focused runner lifecycle/pi extension/web: `pnpm exec vitest run packages/runner-bridge/test/remote/lifecycle.test.ts packages/pi-extension/test/context.test.ts apps/web/src/components/NewRun.test.tsx apps/web/src/components/OrchestrationCard.test.tsx`
- Focused control plane: `pnpm exec vitest run apps/control-plane/test/orchestration.test.ts apps/control-plane/test/db.test.ts`
- Focused integration: `pnpm exec vitest run --config vitest.integration.config.ts tests/integration/factory-bootstrap.test.ts tests/integration/resume.test.ts`
- Full gate: `pnpm lint`, `pnpm typecheck`, `pnpm test`, `pnpm build`, `pnpm docs:test`,
  `pnpm test:integration`, `pnpm --filter @agent-actions-console/web test:e2e`.

### Results

- Focused protocol/policy/relay + runner lifecycle + pi-extension context + web component tests: **passed**
  (all focused files; 31 tests in the combined focused sweep).
- Focused control-plane orchestration/bootstrap/restart/failure/exception + DB migration tests +
  integration factory-bootstrap/resume/security suites: **passed** (`pnpm test:integration`: 6 files,
  22 tests).
- `pnpm lint`: **passed**
- `pnpm typecheck`: **passed** (protocol/runner-bridge/control-plane build + pi-extension/web/tests/docs
  no-emit checks).
- `pnpm test`: **passed** — 60 files, 285 passed, 1 skipped (286 total).
- `pnpm build`: **passed** (packages + Vite dashboard build).
- `pnpm docs:test`: **passed** — VitePress build, 7 preview browser tests, 1 dev-server regression test.
- `pnpm --filter @agent-actions-console/web test:e2e`: **passed** — 3 Playwright specs (local bridge,
  control-plane/runner, Phase 3 workflow; orchestration card manual/legacy assertion added).
- No paid model calls, live smoke, real Jira/GitHub external calls, or repository commits were made.

## Known limitations and residual risks

- No Jira client/mapping, publication/push verification, or auto-merge in Plan 1; `push_pr`
  success is still approved-gated only and publication receipt verification is an extension point.
- `factory_v1` gates are host-enforced policy over durable events/records, not a sandbox: Pi,
  Superpowers, and the companion extension execute with the trusted job's OS permissions; the
  companion pattern guard remains defense-in-depth only.
- Structured design/plan approval currently uses the existing operator authorization action
  (`dialog_response`); finish/publish remains approver/admin and verification exceptions are
  approver/admin, matching the existing authorization matrix.
- An approver/admin can explicitly record an authorized verification exception; it is durable,
  audited, and visibly distinct (`verification.exception`) but intentionally allows a human override.
- Execution/review completion evidence requires explicit reported/observed phase completion reports;
  agent `complete` reports and artifact existence alone are never treated as full completion.
- Operations/reconnect tests use local process restart and fake WebSocket/fake Pi flows; no paid
  model or real GitHub/Jira external calls were made.
