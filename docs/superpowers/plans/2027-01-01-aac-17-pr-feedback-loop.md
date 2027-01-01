# AAC-17 Verified PR Iteration Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let authorized feedback start a fresh supervised fix and safely advance only the same verified pull request.

**Architecture:** PostgreSQL ties idempotent feedback to immutable receipt revisions and child runs. The existing workflow transports an ordinary factory dispatch; the host binds the effective policy, pinned checkout and incremental candidate. Only the fixed publisher may update the PR.

**Tech Stack:** Node 22.23.1, pnpm 11.5.3, strict TypeScript, Zod, Fastify, PostgreSQL, Git, React, Vitest, Playwright. No new dependencies.

**Spec:** `docs/superpowers/specs/2027-01-01-aac-17-pr-feedback-loop-design.md`

## Global Constraints

- Use the hosted target on `feature/aac-pr-feedback-loop`. No workflow, credentials, setup, model, base or live GitHub/Jira changes. Use only local fixtures and inherited test database settings.
- Default off, exact repository IDs, protocol version 1, bounded and redacted data, no payload URLs. `MAX_CI_REPAIR_ROUNDS = 2` per PR across revisions.
- Preserve ordinary dispatch, initial publication, legacy gates, read-only agent and existing audit/retention boundaries. Never force, merge or self-approve. A fresh update approval is mandatory.
- Each task: write the named tests, run the indicated suite for red, implement, rerun for green, then commit only its paths with the indicated message. Focused suites below use `pnpm exec vitest run` unless specified. Report checks honestly. Paths under `cp/` mean `apps/control-plane/src/`.

## Review Focus

1. A changed delivery ID must not trigger a second run for the same comment (Task 5).
2. A delayed failure after a successful rerun consumes no repair round (Task 3).
3. A checkpoint or an expired prerequisite must never turn an update into first publication (Tasks 2, 6).
4. A ref deleted during Git negotiation cannot be recreated (Task 6).
5. Stale Jira closure cannot overwrite the child's active state (Task 5).

---

### Task 1: Separate the effective policy from dispatch inputs

- [ ] In `packages/protocol/test/{factory,publication,relay}.test.ts` add `follow-up gates and binding`: `expect(missingFactoryPrerequisites(gates, policy)).toEqual([])` only with bootstrap, execution, review and passed verification; exception fails, ordinary factory still misses design/plan, registration rejects internal policy. `expect(hashWithOtherReceipt).not.toBe(hash)`; old candidates remain byte-identical.
- [ ] Run `packages/protocol/test` and confirm the new assertions fail.
- [ ] In `packages/protocol/src/{factory,publication,relay,index}.ts` add internal `factory_pr_followup_v1`, separate public choices, policy-aware `missingFactoryPrerequisites(gates: FactoryGateState, policy?: SupervisionPolicy): FactoryGateName[]` and evaluation options. Export `PrFollowupTarget` with parentRunId, publicationReceiptId, prNumber, priorHeadSha, branch, baseRef, baseSha. Add optional validated `followup` to publication policy/candidate, hash it when present, and expose `publicationDiffBaseSha(candidate: PublicationCandidate): string`, revision linkage, `remote_head_advanced`, `PrFeedbackSnapshot` and the round constant.
- [ ] Rerun protocol tests; commit `feat(protocol): bind PR iterations and isolate follow-up gates`.

### Task 2: Persist revisions, lineage and admission limits

- [ ] In `apps/control-plane/test/{db,pr-feedback}.test.ts` test `serializes repair admission`: `expect(rounds).toBe(2)` across revisions/restart, duplicate head and third admission rejected, one concurrent child, checkpoint blocked, old receipts still queryable. Run those tests for red.
- [ ] In `cp/db/migrations.ts` add migration 11: allow the internal policy, replace PR uniqueness with unique numbered revisions and unique non-null predecessor, add a keyed per-PR counter/check cache, child links/trigger/initiator and durable delivery dedupe/leases. Update `cp/publication/repository.ts` to order by latest revision and insert linked receipts. Keep migration 1–10 data valid.
- [ ] In `cp/github/repository.ts` implement `FeedbackRepository` with `targetForRun(runId: string): Promise<PrFollowupTarget | null>` and transactional `reserve(client: PoolClient, input: FollowupReservation): Promise<void>` taking the run ID, receipt, trigger, source key and actor. Lock and revalidate the latest receipt, live/paused work and per-head and per-PR limits. Add bounded cleanup in `cp/retention.ts`, preserving counts while any revision is eligible. Rerun; commit `feat(db): retain receipt revisions and serialize PR repair rounds`.

### Task 3: Verify signed feedback against live GitHub state

- [ ] In `apps/control-plane/test/github-feedback.test.ts` cover disabled/misconfigured settings, raw signatures and each event, forged authors, forks, PR/head mismatches, stale/edited mentions, bounded redacted text and `expect(afterSuccessfulRerun.shouldRepair).toBe(false)`. Run for red.
- [ ] In `cp/{config,redaction}.ts` and `cp/github/webhook.ts` define `GITHUB_PR_FOLLOWUP_REPOSITORIES`, `GITHUB_PR_WEBHOOK_SECRET`, `GITHUB_PR_MENTION`, `GITHUB_PR_CI_REPOSITORIES`, `GITHUB_PR_CI_APP_ID`. Validate exact subsets and existing publishing/dispatch prerequisites. Implement `parseGitHubWebhook(body: Buffer, headers: IncomingHttpHeaders, config: GitHubFeedbackConfig): FeedbackEvent | null` with a 256 KiB limit, HMAC, bounded delivery ID, event/action and metadata-only parsing.
- [ ] In `cp/auth/github-api.ts`, `cp/github/client.ts` and `tests/fixtures/fake-github.ts` add target-scoped read tokens and fixed, timed, size-limited API reads. `FeedbackClient.inspect(receipt: VerifiedPublicationReceipt, event?: FeedbackEvent): Promise<FeedbackInspection>` checks open non-fork identity, live author/permission/mention or current trusted suite/run and latest checks. Use bounded output/annotation log excerpts and review threads in an untrusted, redacted objective under 16,000 characters. Rerun; commit `feat(github): authenticate feedback and inspect live verified PRs`.

### Task 4: Pin runner state and enforce the follow-up gates

- [ ] In `packages/runner-bridge/test/publication.test.ts`, `packages/pi-extension/test/context.test.ts` and `apps/control-plane/test/orchestration.test.ts` test wrong SHA/branch, `expect(delta.files).toHaveLength(1)` excluding parent changes, missing evidence, finish readiness and full initial policy. Run for red.
- [ ] In `cp/{relay/runner-socket,orchestration/repository,orchestration/service,publication/service,server}.ts` require matching correlated automatic factory transport and exact SHA before binding the internal child. Send the target at registration, enforce effective gates at readiness/finalization, deny follow-up exceptions, require exact candidate linkage. Reject external policy selection.
- [ ] In `packages/runner-bridge/src/{remote/runner,publication,run,lifecycle,sandbox/launch}.ts` attach the clean pinned branch before Pi via `prepareFollowupBranch(cwd: string, target: PrFollowupTarget): Promise<void>` without replacing any work. Capture and bundle using the prior head. Propagate effective policy through lifecycle, finish checks and `packages/pi-extension/src/{context,approvals}.ts`. Rerun; commit `feat(runner): bind pinned iteration checkout and enforce fresh evidence`.

### Task 5: Join ingress, dispatch and Jira

- [ ] In `apps/control-plane/test/pr-feedback.test.ts` and `tests/integration/jira-lifecycle.test.ts` test `expect(dispatches).toHaveLength(1)` for concurrent/changed-ID replay; operator-only iteration, invalid overrides, no feedback in Actions inputs, stale Jira closure, `expect(desiredState).toBe('in_progress')`. Run focused unit and `pnpm exec vitest run --config vitest.integration.config.ts tests/integration/jira-lifecycle.test.ts` for red.
- [ ] In `cp/{github/service,github/repository,server,auth/policy,audit,dispatch/service}.ts` connect the raw webhook and authenticated `POST /api/runs/:id/iterate`. `FeedbackService.iterate(runId: string, actor: AuditActor, key: string): Promise<string>` returns a child ID. A bounded leased `tick(): Promise<void>` processes signed triggers and periodically refreshes status without triggering. Defer pending publication briefly, coalesce busy attempts, retry transient reads only, persist outcomes and content-free audit.
- [ ] Add `DispatchService.dispatchFollowup(input: FollowupDispatchInput): Promise<DispatchResult>` sharing validation/limits and the pending transaction with ordinary dispatch, but deriving target SHA, parent settings, fixed workflow inputs and internal policy server-side. Reserve in that transaction; relink only the latest Jira item via `cp/jira/{repository,service}.ts`, protect prior evidence and guard closure by run ID. Reuse outbox triggers. Rerun; commit `feat(control-plane): dispatch verified feedback and advance Jira ownership`.

### Task 6: Publish a guarded fast-forward to the same PR

- [ ] In `apps/control-plane/test/publication.test.ts` and `tests/integration/publication.test.ts` exercise independent approval, changed candidate, lost receipt, divergence, deletion between checks, human push, recovery and `expect(updated.prNumber).toBe(prior.prNumber)` with no second create. Run focused unit and `pnpm exec vitest run --config vitest.integration.config.ts tests/integration/publication.test.ts` for red.
- [ ] In `cp/{relay/operator-socket,publication/service,publication/publisher,publication/repository,publication/github}.ts` enforce separate initiator/approver at binding and consumption; check latest prior receipt and exact open PR, incremental bundle ancestry and manifest. Use a normal single-ref push with an executable trusted `apps/control-plane/scripts/publisher-hooks/pre-push` copied by `Dockerfile`; validate exactly one advertised old/new SHA/ref pair. Never enable checkout hooks. Missing/changed head fails `remote_head_advanced`; exact approved in-flight recovery is idempotent.
- [ ] Skip create for every child. GET and verify the exact PR at the new head before appending the next revision transactionally. Exercise the guard and fake GitHub GET against bare Git. Rerun; commit `feat(publication): guard same-PR fast-forwards and append verified receipts`.

### Task 7: Show checks and iterate safely

- [ ] In `apps/web/src/pages/{RunList,RunDetail}.test.tsx` and component tests assert `expect(screen.queryByText('Iterate on PR')).toBeNull()` for viewers and stale revisions; test eligible action, active child, unknown status, failure, polling and incremental approval labels. Run `apps/web/src` for red.
- [ ] In `cp/{github/repository,runs/repository,server}.ts` batch enrich authorized list/detail/snapshot with `prFeedback?: PrFeedbackSnapshot` (identity, revision, check state/time, CI count/opt-in, eligibility, lineage and active child). In `apps/web/src/api/runs.ts` add `iteratePr(id: string, key: string): Promise<string>`. Share `components/PrFeedback.tsx` between both pages, use repository roles, navigate to returned child and refresh visible terminal PRs. Update `components/{RunWorkspace,OrchestrationCard,FinishCard,DialogHost}.tsx` as needed for skipped gates and exact update approval. Rerun; commit `feat(web): surface verified PR feedback and iteration controls`.

### Task 8: End-to-end evidence and release boundaries

- [ ] Extend `tests/integration/{publication,jira-lifecycle}.test.ts`, `tests/fixtures/{fake-pi,fake-github}.ts` for `expect(states).toEqual(['in_review','in_progress','in_review'])` across real child registration, independent approval and verified update. Exercise all triggers, negative identities, redaction, cap and no duplicate PR. Run both integration files, confirm missing coverage fails where applicable, fix gaps and rerun.
- [ ] Update `docs/{architecture,operations,threat-model}.md` and `deploy/env.production.example` for disabled defaults, read scopes, opt-in, recovery, retention, and rollback. Verify no protected workflow or unrelated changes.
- [ ] Run `pnpm lint`, `pnpm typecheck`, `pnpm test`, `pnpm build`, `pnpm docs:test`, `pnpm test:integration`, `pnpm --filter @agent-actions-console/web test:e2e` in order. Require exit 0 for a pass; report environmental blockers separately. Commit `test: verify and document closed-loop PR iteration` by path. Complete execution, obtain independent review of the branch, resolve and rerun affected checks, then request the structured finish decision on the exact clean commit. No agent push.