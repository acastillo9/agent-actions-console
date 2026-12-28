---
title: Secure GitHub PR Publication (Plan 2)
description: Implemented candidate-bound approval, fixed Publisher App, encrypted bundle handoff, recoverable push/PR verification, tests, residual risks, and the historical live acceptance runbook (production acceptance is tracked in production-readiness verification).
outline: deep
---

# Secure GitHub PR publication — Plan 2 verification

**Date:** 2026-12-21  
**Scope:** Implemented Plan 2 on top of the accepted Plan 1 factory bootstrap/completion policy
(commit `aab9472`). Uses fake Pi, disposable Git/bare repositories, local fake GitHub APIs, and
temporary PostgreSQL databases only. No real publication, paid model calls, or live acceptance was
run in this session. Post-plan production acceptance is recorded in
[Production Readiness Phase 3](production-readiness-phase-3-hosted-publication.md) and
[Phase 4](production-readiness-phase-4-jira-rollout.md).

## Implemented contracts

### Protocol (`packages/protocol/src/publication.ts`)

- **Candidate:** `PublicationCandidate` (schema version 1, run/repository identity, normalized
  `refs/heads/<branch>` base ref and base SHA, feature branch, head SHA, clean-tree flag, protected
  paths, bounded diff manifest with file status/additions/deletions and redacted preview,
  capture timestamp). Canonical candidate hash excludes preview text/timestamp and covers run,
  repository, base/head/branch, clean tree, protected paths, and diff manifest.
- **States:** `requested → candidate_pending → awaiting_approval → approved → uploading →
  publishing → pushed → pr_created → verified`, plus terminal `failed` and `cancelled`
  (`isActivePublicationState` / terminal sets). Publication state lives in durable publication
  tables orthogonal to transport status; no sequence-0 runner events are fabricated.
- **Approval binding:** `PublicationApprovalBinding` binds request ID, candidate hash, repository,
  base ref/SHA, branch, head SHA, durable approval record ID, actor type/id/login/role, approved
  timestamp, and one-shot consumption timestamp. `dialog_response` adds optional
  `publicationRequestId` + `candidateHash` UI binding fields (server revalidates).
- **Receipt:** `VerifiedPublicationReceipt` persists receipt/request/run IDs, repository, base
  ref/SHA, branch, head SHA, candidate hash, idempotency key, GitHub PR number/HTTPS URL, `open`
  state, `github_api` verification source, and verification timestamp.
- **Failures:** typed bounded `PublicationFailure { code, message, retryable }` with failure codes
  covering disabled config, invalid/dirty/changed/oversized/protected candidates, approval
  mismatch/consumption, bundle corrupt/missing/conflict, base/ancestry, remote conflict, push/PR
  create/verification failures, cancellation, checkpoint resume, and lease/timeout/internal errors.
- **Runner policy/update frames:** `PublicationPolicy` (`hosted`, `publishAvailable`,
  `completionRequiresPublication`, reason) in `runner_registered`/`runner_policy`;
  `runner_publication` update (`requestId`, `candidateHash`, state, `upload_bundle|none`, failure,
  receipt). Finish `run_finalized`/`RunResult` pull request refs remain additive with
  `verified`/`source`/`receiptId`; `run_finalized` adds optional `publicationReceipt`.
- **Helpers:** protected `.github/workflows/**` path check, branch/base-ref normalization and
  protected-branch checks, and the fixed bounded PR template (run/request/candidate/base/head and
  optional future Jira link; no agent text, tokens, merge or auto-merge instructions).

### PostgreSQL migration 4 (`secure_publication_candidates_receipts`)

- `publication_requests` stores run/repository binding, tool call ID, candidate JSON/hash, base/branch/
  head columns, idempotency key, publishable flag, bounded issues/protected paths, state,
  failure code/message/retryable, approval actor/record/choice/timestamps, optional future
  external ref, PR number/URL, publisher lease owner/expiry, attempt count, timestamps.
- Constraints/indexes: one active publication per run (partial unique), unique
  repository/idempotency identity, unique repository/branch/head for non-failed/non-cancelled
  requests, worker claim index.
- `publication_artifacts` stores only `candidate.bundle` metadata (bytes/SHA-256/encrypted storage
  key); raw bundle bytes live only in the encrypted artifact store.
- `publication_receipts` is unique per request and repository/PR number with open/HTTPS/API-source
  checks.
- `run_approval_records` gains nullable `publication_request_id`, `candidate_hash`, and
  `approval_consumed_at` binding/consumption columns.

### Runner bridge and companion

- `src/publication.ts`: bounded read-only candidate capture from Git state (repository root/origin
  identity, normalized branch base ref, base ancestry, clean worktree via porcelain status,
  no-changes/dirty/limits/protected/symlink/submodule/unsafe-path checks, bounded `base...head`
  diff manifest/preview, head tree scan) and bounded committed bundle creation
  (`refs/heads/<branch> ^<base>` only; no session JSONL/untracked files).
- `RemoteRunner` captures/submits a host-observed candidate when Pi begins a finish approval
  request; on an approved control-plane publication update it recaptures Git state, rejects
  candidate changes, creates/uploads the bundle through runner-session-authenticated endpoints,
  reports candidate failures, and feeds publication state/receipt into `LifecycleController`.
- `LifecycleController` waits for a verified publication receipt for `factory_v1` `push_pr` finish
  before normal completion (bounded publication wait timeout); failed/cancelled/unverified
  publication finalizes `failed/publication_failed`. `keep_branch` remains non-publishing.
- `LocalRun` adapts Pi extension environment (`RUN_FINISH_PUBLISH_POLICY=hosted|local_enabled|
  local_disabled`, `RUN_FINISH_PUBLISH_ENABLED`) from the host policy. `factory_v1` runs receive
  hosted policy from the control plane; legacy/manual runs receive `hosted: false` and preserve the
  existing runner-configured `--allow-finish-publish` opt-in (still requiring push/PR finish
  selection). Local loopback opt-in behavior is likewise preserved only when explicitly enabled.
- Companion extension guard now aligns UI/host policy with approval results: hosted mode always
  blocks agent `git push`/`gh pr create` even after approval (the fixed publisher performs side
  effects); disabled mode blocks them and converts push/PR approval to non-approval; local enabled
  mode allows only an explicit approved push/PR finish selection (generic confirm, keep, and
  non-push choices grant nothing) and blocks force/tags/deletion pushes and auto-merge.
- Control-plane operator socket validates `dialog_response` publication binding before forwarding;
  durable orchestration records approval from the observed operator command ack; non-approval,
  design/plan, generic confirm, cancellation, decline, expiry, later non-approval, run cancellation
  and candidate supersession cancel/block the request.

### Control-plane publisher and service

- **Configuration:** `PUBLISHING_ENABLED` (default false), separate
  `GITHUB_PUBLISHER_APP_ID`/`GITHUB_PUBLISHER_APP_PRIVATE_KEY` (and optional
  `GITHUB_PUBLISHER_API_BASE_URL`), `PUBLISHER_CONCURRENCY` (1–4),
  `PUBLISHER_LEASE_MS`/`PUBLISHER_TIMEOUT_MS`/`PUBLISHER_MAX_ATTEMPTS`, optional
  `PUBLISHER_TEMP_DIR`. Production fails closed when publishing is enabled without a complete
  separate Publisher App, allowlist, artifact store/key, or when publisher app ID equals the
  dispatch app ID. `describeConfig` never prints keys/tokens.
- **Separate App:** `PublisherGitHubClient` signs its own App JWT, requests repository-scoped
  installation tokens with only `contents: write` + `pull_requests: write` permissions, validates
  repository identity/id/non-fork, lists/creates/gets only fixed PR endpoints, and never
  merges/auto-merges/approves/modifies protections. Dispatch App credentials remain separate.
- **Candidate/upload endpoints:** runner-session-authenticated `POST
  /api/runner/publication/candidates`, `PUT /api/runner/publication-requests/:id/bundle` (bounded
  base64/body limit/hash/size, same-manifest idempotent retry, conflict on different manifest),
  `POST /api/runner/publication-requests/:id/failure`; one active request per run, approval
  consumed once on upload, bundle stored encrypted under `publications/<requestId>/`.
- **Fixed publisher:** isolated temporary Git repo/home/config/empty hooks, `shell:false` fixed
  argv, disabled external diff/textconv/hooks/submodule recursion, base fetched from the derived/
  configured remote (never candidate-supplied remote), bundle verified (`git bundle verify`,
  exact single head ref, ancestry, commit/tree/limits, no symlinks/gitlinks, recomputed diff manifest
  and candidate hash), same-head remote branch accepted as retry success, conflicting head fails
  `remote_conflict`, exact feature ref push only with `--no-verify` and no force/tags/deletion/base
  push. Git auth for HTTPS remotes uses a temporary askpass script + child env token, never token
  in URLs/argv/logs.
- **PR create/verify recovery:** stable idempotency identity derived from run/publication/candidate;
  queries all matching head-branch PRs by exact repository/base/head identity, reuses only an exact
  open match, fails conflicting/closed/merged PRs `pr_conflict`, queries before retrying uncertain
  create, then independently GETs the PR and requires exact repository/base/head/number/open/HTTPS
  URL identity before inserting an immutable receipt. Worker claims durable states with leases/
  attempts, recovers expired leases across restarts/runner disconnect, and publishes independent of
  the runner once the bundle is stored.
- **Finalization:** `factory_v1` `push_pr` completion requires a persisted verified receipt; missing/
  pending/failed publication normalizes to `failed/workflow_incomplete` or
  `failed/publication_failed` with branch/commit/PR/receipt cleared, and a verified result uses the
  DB receipt as authoritative PR metadata. `runs.pull_request` stores the verified ref
  (`verified:true`, `source:"verified"`, `receiptId`); reported agent PR projections carry
  `verified:false`, `source:"reported"`. Run detail exposes bounded `publication` metadata (never
  bundle bytes/tokens/storage keys).
- **Dashboard:** `FinishCard` shows the host-observed candidate preview (base/branch/head/candidate
  hash, clean-tree, protected warnings, bounded file manifest/diff preview, verification evidence,
  receipt/failure), binds `push_pr` responses to exact request/candidate IDs, disables push/PR when
  no publishable candidate awaits approval, and renders text-only content. `RunResult` distinguishes
  reported PR links from host/GitHub-verified receipts and HTTPS-only receipt links.

## Verified receipt interface for Plans 3 and 4

Plans 3 (Jira ingress) and 4 (Jira status sync) must consume only the host/GitHub-verified receipt:

- Table `publication_receipts` and API `GET /api/runs/:id` → `run.publication.receipt`
  (`VerifiedPublicationReceipt`): `receiptId`, `requestId`, `runId`, `repository {owner,name,id}`,
  `baseRef`, `baseSha`, `branch`, `headSha`, `candidateHash`, `idempotencyKey`, `prNumber`, `prUrl`
  (HTTPS, PR `state=open`, `verificationSource=github_api`), `verifiedAt`.
- Durable linkage: `publication_requests.run_id` → `runs.id`, `publication_receipts.publication_request_id`
  → `publication_requests.id`, and `run_approval_records.publication_request_id`/`candidate_hash` for
  the exact candidate-bound approval. `run_finalized.publicationReceipt`/`runs.pull_request` carry
  the same verified evidence for terminal runs.
- Agent-reported `workflow_projection.finish.pullRequest` / phase reports are never proof of
  publication; Plan 4 In Review transitions must fail closed unless the verified receipt exists and
  matches the repository/run/candidate/PR identity.
- Publication metadata reserves nullable server-owned `external_ref` (`{kind:"jira", key, url}`) and
  fixed PR template support; browser/agent input cannot set it (Plan 3 will populate server-side).

## Automated verification performed

Focused suites added/extended:

- `packages/protocol/test/publication.test.ts` — contracts, canonical hash, protected paths,
  branch/base policy, PR template, dialog binding, required publication gate.
- `packages/runner-bridge/test/publication.test.ts` — committed candidate capture, clean/dirty/
  untracked rejection, wrong repo/detached/direct-base/protected/symlink/no-change/oversize failures,
  bundle creation and candidate-change rejection.
- `packages/pi-extension/test/safety.test.ts` — hosted/disabled push/PR blocking, approval result
  alignment, generic confirm/non-push non-approval, forced/tag/deletion push blocking, preserved
  local opt-in behavior.
- `apps/control-plane/test/publication.test.ts` — approval binding/one-shot consumption, no
  token/publication before approval, non-approval design/plan/generic/decline/cancel/expiry/later
  non-approval/run-cancel revocation, dirty/protected/wrong-repo/direct-base/unsafe/fork/oversized/
  corrupt-artifact fail-closed, idempotent upload retry, fixed publisher push/PR/verify, uncertain
  PR-create recovery, same-head remote retry, remote/PR conflict failures, candidate-supplied
  scripts/hooks not executed and temp cleanup, durable recovery after control-plane restart/lease
  expiry across `publishing`/`pr_created`/`pushed` states, token/bundle-redaction checks, and
  factory_v1 finalization requiring verified receipt (reported/unverified PR rejected).
- `apps/control-plane/test/config.test.ts` + `test/security/config.test.ts` — publishing default
  disabled, separate Publisher App requirement, production fail-closed config/env, secret-free
  diagnostics.
- `apps/web/src/components/FinishCard.test.tsx` (including legacy non-hosted case) + `RunResult.test.tsx` —
  candidate preview/binding/warnings/text-only diff, unavailable candidate disabling, legacy
  detached-CI non-hosted preservation, verified vs reported PR receipt UI.
- `tests/integration/publication.test.ts` — real PostgreSQL control plane + RemoteRunner + fake Pi
  — candidate capture at finish request, UI binding validated by operator socket, upload/publisher/
  independent verification, one verified PR and verified `run_finalized` metadata, keep-branch
  non-publishing completion with no publisher token/PR/remote branch, changed-candidate failure +
  `publication_failed`, token/bundle non-leak checks.
- `tests/integration/resume.test.ts` — asserts checkpoint/resume creates no publication request/
  receipt and never replays publication; `tests/integration/phase3-workflow.test.ts` updated for
  explicit reported PR source metadata and verifies legacy/manual opt-in finish behavior is
  preserved; `apps/web/e2e/phase3.spec.ts` exercises the legacy detached-CI finish flow without
  hosted binding; `tests/static/workflow.test.ts` asserts read-only agent permissions and no
  publisher credentials/agent-side push/PR commands.
- `tests/fixtures/fake-github.ts` extended with separate publisher App key/JWT, permission-scoped
  installation token records, repository/branch ref resolution from disposable bare repos, PR
  list/create/get state, uncertain create/verify failures, and existing PR injection.

### Gate results

Run with Node 22.23.1 and pinned pnpm 11.5.3; no paid model calls, live checks, or real GitHub/Jira
calls. Final results:

- `pnpm lint`: **passed** (ESLint clean).
- `pnpm typecheck`: **passed** (`tsc -b` packages plus pi-extension/web/tests/docs no-emit checks).
- `pnpm test`: **passed** — 63 test files, 309 passed, 1 skipped (310 total), including
  `packages/protocol/test/publication.test.ts`, `packages/runner-bridge/test/publication.test.ts`,
  `apps/control-plane/test/publication.test.ts` (8 tests), Pi safety tests, web FinishCard/RunResult
  tests, config/security tests, DB migration tests, and static workflow tests.
- `pnpm build`: **passed** (all workspace packages and web production build).
- `pnpm docs:test`: **passed** — VitePress preview browser smoke suite (7 passed) and dev-server
  Mermaid/no-console-error regression (1 passed).
- `pnpm test:integration`: **passed** — 7 files, 24 passed, including both end-to-end secure
  publication tests, Phase 3 legacy workflow preservation, factory bootstrap, security, and resume.
- `pnpm --filter @agent-actions-console/web test:e2e`: **passed** — 3 browser tests (local bridge,
  control-plane, and legacy detached-CI Phase 3 finish flow).
- `pnpm --filter control-plane test:security`: **passed** — 3 files, 14 tests.
- `pnpm --filter runner-bridge test:security`: **passed** — 6 files, 29 tests.
- `pnpm --filter runner-bridge test:remote`: **passed** — 5 files, 24 tests.
- `pnpm --filter runner-bridge test:superpowers`: **passed** — 6 files, 33 tests.
- `pnpm --filter pi-extension test`: **passed** — 5 files, 23 passed, 1 skipped.
- `pnpm test:integration -- security`: **passed** — 7 files, 24 tests (the script runs the full
  integration suite in this pnpm/Vitest invocation).
- `pnpm test:integration -- resume`: **passed** — 7 files, 24 tests.

## Threat-boundary evidence

- **Agent job remains read-only:** workflow static tests prove `contents: read` + `id-token: write`
  only, no `contents: write`, `pull-requests: write`, `GH_TOKEN`, publisher App credentials, or
  agent-side `git push`/`gh pr create`; companion hosted guard blocks agent push/PR even after
  approval. The separate Publisher App is configured only in the control plane.
- **Approval is exact and one-shot:** host captures candidate from Git (never trusts agent branch/head
  text), UI response carries request/candidate binding, server validates binding/role/publishable/
  awaiting state, approval record is bound and consumed on upload, candidate changes after approval
  fail and require fresh agreement, non-approval/design/plan/generic/decline/cancel/expiry/later
  non-approval/run cancel revoke or block the active request.
- **Private bundle boundary:** runner upload uses short-lived runner-session auth; server enforces
  size/SHA-256/manifest/approved candidate/idempotent same-manifest retry; only encrypted artifact
  store holds bundle bytes; browser/API/events/audit/artifact metadata expose metadata only; tests
  scan DB/audit/commands/events/API/operator events for tokens/private keys/plaintext bundle content.
- **Publisher least privilege/no code execution:** separate App ID/key, installation token request
  only `contents: write` + `pull_requests: write`, fixed GitHub endpoints, repository id/non-fork
  check; isolated temp Git repo/config/home/empty hooks, fixed argv `shell:false`, no checkout/
  package install/build/test, `--no-verify`, no force/tags/deletion/base push, base fetched from
  operator-configured/derived remote; malicious candidate script/postinstall/.gitattributes test
  proves no candidate code executes.
- **Recovery/idempotency:** deterministic request/candidate idempotency, exact remote-head check
  before/after uncertain push, exact PR query before/after uncertain create, independent GET verify
  before receipt insertion, durable state/lease/attempt recovery across restarts, worker completes
  independently of runner after bundle handoff, resume never replays publication.
- **Failure visibility:** typed retryable/non-retryable failures persisted/audited and displayed in
  run detail/UI; conflicting remote branch/PR, protected workflows, forks, corrupt/oversized
  artifacts, and unverified push_pr finalization fail visibly rather than silently succeeding.

## Residual risks and limits

- The fixed publisher executes trusted Git/GitHub API operations but is not a sandbox for the
  control-plane host; control-plane/Publisher App credential compromise remains a critical incident
  requiring rotation/revocation and audit review.
- Publication requires a branch-like `baseRef` (`refs/heads/<branch>`); tag/raw-SHA target refs fail
  closed for hosted PR publication because a GitHub PR base branch is required.
- Default-deny protected paths currently covers `.github/workflows/**` (candidate capture and
  publisher both reject). Other sensitive repository paths (e.g., infrastructure/IAM/package
  registries) are not automatically denied; operators should extend policy or handle manually.
- Approval/candidate validation is bound to the host-observed Git candidate and bundle contents; the
  publisher validates ancestry/diff/tree but does not execute repository tests/builds, so
  verification evidence remains reported/observed from the run workflow (or authorized exception).
- `PUBLISHER_TEMP_DIR`/OS temp storage holds only bounded encrypted/decrypted bundle workdirs that
  are removed after each attempt; a process crash can leave an orphan temp directory containing the
  decrypted bundle until operator cleanup (contained by host filesystem permissions). Artifact store
  blobs remain encrypted until run/artifact retention cleanup.
- Single-node in-process worker + PostgreSQL lease coordination; no multi-instance HA/queue. Lease
  expiry bounds recovery after process crash/restart; extreme clock skew between instances is not a
  supported topology.
- Fake GitHub/RSA/local bare repository fixtures verify API protocol/permission/identity/recovery
  behavior, not live GitHub service behavior, branch protections, or GitHub App installation UX.
- Existing local/legacy `--allow-finish-publish` opt-in behavior remains available for the
  loopback bridge and legacy/manual runs and stays disabled by default; the trusted workflow never
  enables it, and hosted `factory_v1` publication never allows agent-side push/PR.

## Post-plan production acceptance status

The Plan 2 session below did not execute live acceptance. Production readiness Phase 3
(`docs/verification/production-readiness-phase-3-hosted-publication.md`) subsequently accepted
hosted publication with a separate disposable Publisher App and human-only approvals, producing
exactly one open PR and verified receipt `227a603e-0b15-499a-bc80-c22add5f8346`; production
cutover in Phase 4 later produced verified receipt `a0776f88-abe5-41a4-876b-9bb835547aad` and PR
#1 on `acastillo9/lora-marketplace`. Additional paid live negative/recovery runs were deferred to
automated/fake coverage by explicit owner acceptance in Phase 3.

## Opt-in live acceptance runbook (historical; not executed in the Plan 2 session)

Do not run in the automated gate; it publishes to a real repository and may require paid model calls.

1. Use a disposable private test repository with a protected `main`, a separate Publisher App
   installed only on that repository with `contents: write` + `pull-requests: write` (no Actions
   write), and the existing dispatch App configured separately. Set exact
   `ALLOWED_REPOSITORIES=owner/name=<immutable_id>`, `PUBLISHING_ENABLED=true`,
   `GITHUB_PUBLISHER_APP_ID`, `GITHUB_PUBLISHER_APP_PRIVATE_KEY`, artifact store/key, OIDC/OAuth
   URLs, and a non-production or staging control plane behind TLS.
2. Prepare a disposable target checkout on a feature branch with one clean committed change; verify
   `.github/workflows/**` is not modified and worktree is clean.
3. Dispatch a `factory_v1` run, approve design/plan/finish with the explicit push/PR choice bound to
   the displayed candidate, and confirm one encrypted bundle upload + one Publisher App token/
   permission request, one feature branch at the exact head, one open PR, independent GET
   verification, and `run_finalized`/API publication receipt matching the PR.
4. Repeat negative checks: keep-branch produces no branch/PR; changed HEAD after approval fails and
   requires fresh approval; protected workflow change fails; conflicting remote branch/existing PR
   fails; no token appears in logs/audit/DB/browser/Pi env/argv/URLs; agent job logs show it never
   ran `git push`/`gh pr create`.
5. Simulate control-plane restart after bundle upload and after PR creation (kill/restart single
   node) and verify recovery completes/verifies without duplicate branch/PR. Clean up the disposable
   repository, App installation, branch/PR, and credentials afterward.
