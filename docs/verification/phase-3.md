# Phase 3 Verification — Superpowers-Aware Visual Dashboard

**Date:** 2026-12-20 (automated gate) / 2026-12-21 UTC (live run)  
**Scope:** Phase 3 only (`Projects/side/pi-superpowers-actions-ui/phase-3-superpowers-dashboard.md`).
Preserves all Phase 1/2 behavior and shared browser command semantics; adds workflow projections and
explicit evidence sources, bounded safe artifact/diff views, the companion Pi extension, and explicit
execution-mode/finish decisions. Phase 4 (OIDC/OAuth/team auth, GitHub App browser dispatch,
multi-instance HA) is intentionally not implemented.

## Environment and pinned versions

| Item | Value used for automated/local acceptance |
|---|---|
| Platform | macOS arm64 (local developer machine) |
| Node.js | `v22.23.1` (`.nvmrc`; requires >= 22.19) |
| pnpm | `11.5.3` (via corepack; `pnpm-lock.yaml`) |
| PostgreSQL | `18.7` (local service; control-plane/integration tests create/drop temporary DBs) |
| Pi CLI | `1.10.0` (local pinned install; contract test skips when absent) |
| Superpowers | `7.1.0`, commit `522986dabe61efd8bee711a6ffe30df679cf6195` (unchanged, loaded alongside companion) |
| Test runtime | `tests/fixtures/fake-pi.ts` Phase 3 scenario + disposable target repo (no paid model calls) |
| Live runtime | real Pi `1.10.0` + pinned Superpowers `7.1.0` + `packages/pi-extension/src/index.ts`; provider `opencode-go` / `kimi-k3.1-pro` (`high`) from local Pi defaults; local Phase 1 loopback bridge with explicit `finishPublishEnabled` opt-in |
| TypeScript / React / Vite | `5.9.3` / `19.3.1` / `8.4.4` |
| Fastify / `@fastify/websocket` / `@fastify/static` | `5.12.10` / `11.3.8` / `11.0.0` |
| `ws` / Zod / `pg` | `8.23.4` / `4.6.7` / `8.16.3` |
| Vitest / Playwright / ESLint | `5.1.2` / `1.66.1` / `9.39.5` |

New workspace package `packages/pi-extension` (name `pi-extension`) has no runtime npm dependencies and
is typechecked with `tsc --noEmit`; Pi loads its TypeScript source via the pinned extension mechanism.
No dependency versions were added or changed.

## Automated verification gate

Run from the repository root with Node `v22.23.1` on 2026-12-20/21. No command made a paid model call.
PostgreSQL was reachable at `postgres://127.0.0.1:5432/postgres`; tests used temporary databases and
dropped them afterward. Playwright requires ports 4317, 4318, and 4319 free (the Phase 3 spec starts its
own fixture on 4319; existing Phase 1/2 e2e specs are unchanged).

| Command | Result | Summary |
|---|---|---|
| `pnpm lint` | PASS | ESLint flat config, 0 errors/warnings (includes `dangerouslySetInnerHTML`/`innerHTML` bans) |
| `pnpm typecheck` | PASS | protocol + runner-bridge + control-plane build; `packages/pi-extension` `--noEmit`; web/tests `--noEmit` |
| `pnpm test` | PASS | 48 files, **233 passed, 1 skipped** (skipped is the no-Pi fallback when pinned Pi 1.10.0 is present) |
| `pnpm build` | PASS | `tsc -b` packages; Vite build 145 modules |
| `pnpm test:integration` | PASS | 3 files, **9 passed** (Phase 1 bridge, Phase 2 control plane/runner, Phase 3 full workflow) |
| `pnpm --filter @agent-actions-console/web test:e2e` | PASS | rebuild + Playwright **3 passed** (Phase 1, Phase 2, Phase 3 dashboard specs) |
| `pnpm --filter control-plane test` | PASS | 4 files, **26 passed** (real PostgreSQL) |
| `pnpm --filter runner-bridge test:remote` | PASS | 5 files, **21 passed** |
| `pnpm --filter runner-bridge test:superpowers` | PASS | 6 files, **33 passed** |
| `pnpm --filter pi-extension test` | PASS | 5 files, **21 passed, 1 skipped** (pinned Pi contract test ran; fallback skipped) |

Additional focused checks: the pinned-Pi contract test booted real Pi `1.10.0` in RPC mode with the
companion extension (and pinned Superpowers checkout when present), verified `get_state`/`get_commands`
(`extension:superpowers-companion-status`, Superpowers `skill:*` commands), `rpc`/`hasUI` status, and
all three companion tools; no model call was made.

## Coverage against Phase 3 tasks and tests

### Task 1 — workflow projections and artifact contracts

- `packages/protocol/src/workflow.ts`, `artifacts.ts`: explicit `reported|observed|inferred|unknown`
  evidence sources; workflow phases kept distinct from run/transport statuses; bounded
  `workflow_report`, `workflow_artifact`, `workflow_projection` event schemas; safe repo-relative path
  validation; artifact metadata/revision/hash/size/truncation/binary/limit-reason contracts; optional
  `run_finalized.commit` and `run_state.costUsd`.
- `packages/runner-bridge/src/superpowers/projector.ts`: pure deterministic projection rebuild from
  durable events without rewriting history; conflicting phase/verification reports retain conflicts
  with latest-wins status; plan/spec artifact existence never becomes approval; cancellation/expiry
  are sticky non-approval; approval requires an explicit approved choice backed by an observed
  answered dialog; unknown/inferred evidence survives JSON round-trip; finish/execution capabilities.
- Tests: `packages/protocol/test/workflow.test.ts`, `projector.test.ts` (default unknown phases;
  reported/observed/inferred/unknown; plan creation not approval; conflicting reports + deterministic
  rebuild; cancellation/timeout/late-approved conflict; approval without dialog unapproved; dialog
  correlation for select/confirm/input/editor; verification separation and conflicts; ledger
  findings/tasks; missing subagent/task capabilities; local vs detached finish options; unavailable
  finish selection conflict; selected finish branch/commit/HTTPS PR/parked/deferred).
- Artifacts: `artifact-collector.test.ts` covers known-location-only discovery, absolute/traversal/
  backslash/NUL/symlink/symlink-parent rejection, count limits, oversized/binary/invalid-UTF-8,
  content caps, redaction, deterministic hashing/revisions.

### Task 2 — companion Pi extension

- `packages/pi-extension/src/{index,reporting,approvals,context,validation,types}.ts`: registers
  `report_superpowers_phase` (acknowledgement only), `request_superpowers_approval`
  (design/plan/finish/security-sensitive; select/confirm/input/editor; timeout/AbortSignal;
  cancellation/timeout never approved; no-UI/non-RPC/print/json modes return cancelled without UI),
  `report_verification` (agent-reported label), context instruction injection via `context` hook
  surviving compaction, and `/superpowers-companion-status` for contract diagnostics.
- `tool_call` guard blocks destructive Git (`clean/reset/checkout/restore/stash/merge/rebase`,
  destructive switch/branch delete/worktree remove), `gh pr merge`, and blocks `git push`/`gh pr
  create` until an explicit approved finish request; cancel/decline/timeout revokes publishing.
- Tests: `reporting.test.ts` (argument/path validation including absolute/traversal/backslash/symlink,
  details schema contracts); `approvals.test.ts` (all dialog types, approved only explicit approved
  choices, free text never approval, cancel/timeout, timeout signal, no-UI no-auto-approval, finish
  state revocation); `context.test.ts` (injection marker/no duplicates/compaction summaries preserve
  superpowers bootstrap); `safety.test.ts`; `contract.test.ts` (real pinned Pi + Superpowers boot).

### Task 3 — high-level dashboard

- `apps/web/src/components/`: `RunHeader`, `PhaseStepper`, `ApprovalCard`, `ExecutionModeCard`,
  `FinishCard`, plus preserved conversation/dialog/composer/tool/result console. Layout adds left
  workflow nav, center pending questions/approval/finish cards + conversation/tools, right tabbed
  artifacts/tasks/reviews/verification/diff, bottom composer; responsive states collapse to one
  column under 1000px and enlarge touch targets under 600px; native buttons/tabs with aria state.
- `ApprovalCard` offers only Pi-offered select options or confirm yes/no, shows waiting state when no
  correlated dialog, labels input/editor as feedback not approval, and sends exactly one response.
- `FinishCard` matches options to environment (detached CI disables local merge/push unless explicitly
  enabled), disables unavailable offered choices, requires explicit selection (dialog response or one
  fallback prompt), shows cancel as no action, and displays final branch/commit/HTTPS PR/parked/
  deferred. `FinishCard` links only `https://` PR URLs.
- Tests: all Phase 3 component suites (`PhaseStepper`, `RunHeader`, `ApprovalCard`, `FinishCard`,
  `MarkdownArtifact`, `ArtifactPanel`, `TaskBoard`, `VerificationPanel`, `ReviewAndDiff`,
  `ExecutionModeCard`, `RunWorkspace`) cover empty/malformed/waiting/resolved states, evidence
  badges/timestamps, all dialog types, keyboard-operable native buttons, XSS/javascript/data URLs,
  remote images rendered literally without requests, oversized caps/truncation, binary/oversized
  notices, count-limit omissions, and single-response guards.
- Reducer (`apps/web/src/state/run.ts`): `workflowProjection` + bounded `workflowArtifacts`; replay of
  duplicate/overlapping events is idempotent; replay gaps reset workflow state; tests in
  `apps/web/src/state/workflow.test.ts`.

### Task 4 — artifact, task, review, test, diff views

- `packages/runner-bridge/src/superpowers/{plan-parser,ledger-parser,artifact-collector}.ts` and
  `git/status.ts`: parse stable checkbox/SDD ledger lines only, preserve raw content, count malformed
  lines, cap entries/tasks; detect conventional design/plan paths without fixed dated filenames;
  refresh at tool completions and safe boundaries (`agent_settled`, finalization); Git diffs use
  explicit read-only commands with `shell:false`, timeouts, byte/output caps, and only when target is
  the repository root (never parent repo); never runs checkout/reset/clean/stash/restore/merge.
- Tests: `plan-parser.test.ts` (checked/unchecked/duplicate/malformed/truncation/star bullets),
  `ledger-parser.test.ts` (identity/resume duplicate lines/completions/rulings/parked/deferred/
  malformed/truncation), `git-status.test.ts` (empty/modified/renamed/untracked/binary/large diffs,
  non-git/non-root parent repo rejection, symlink root safety, HEAD unchanged), `workflow-runtime`
  and integration tests verify artifact revisions are not re-emitted unchanged and durable replay
  reconstructs tasks/findings/verifications; `VerificationPanel` keeps failed tests failed and
  separates reported vs observed vs inferred.

### Task 5 — execution-mode and finish decisions

- Protocol/workflow capabilities record execution mode, subagent/task availability, detached/local
  environment, publish-enabled flag and finish options. Bridge config adds
  `--execution-mode inline|subagent` and `--allow-finish-publish` (default off); remote config adds
  strict `RUN_FINISH_PUBLISH_ENABLED` (and remote `--allow-finish-publish` stripping). Trusted
  workflow remains `contents: read` and passes the companion extension; publishing stays disabled.
- Inline executing-plans is baseline; missing subagent/task capabilities are noted honestly; observed
  `subagent`/`tool` usage is the only way availability flips. Finish selection requires explicit
  operator action; cancel/timeout/disconnect sends nothing; no auto-merge/auto-approve/auto-push.
- Tests: projector execution/finish tests; `config.test.ts` and remote `registration.test.ts` flag/env
  validation; `FinishCard.test.tsx` (detached vs enabled options, unavailable selection blocked,
  exactly one response/prompt, cancel no push, unsafe PR URL not linked); companion safety tests;
  runtime/integration cancel/timeout tests assert no PR and no pullRequest metadata.

### Task 6 — supervised end-to-end runs

- Automated scenario: `tests/fixtures/fake-pi.ts` `phase3` scenario + `workflow-runtime.test.ts`,
  `tests/integration/phase3-workflow.test.ts` (real PostgreSQL control plane + outbound runner +
  fake Pi), and `apps/web/e2e/phase3.spec.ts` (Playwright dashboard). Covers brainstorming/design
  revision+approval -> plan approval -> execution mode inline -> tasks -> review findings ->
  verification -> finish push/PR; durable replay/pagination/restart; deterministic projection rebuild;
  XSS/remote image safety; keyboard decision; reload without duplicate prompts; final branch/commit/
  PR/artifacts; untracked file/HEAD/branch/remote preserved; no unintended push/PR/merge side effects.
- Live acceptance: executed on 2026-12-21 UTC against a private disposable GitHub repository using a
  local loopback bridge + real Pi 1.10.0 + pinned Superpowers 7.1.0 + companion extension. Evidence
  below; repository and temporary files were removed afterward.

## Live design-to-PR acceptance evidence (redacted)

- **Run window:** `2026-12-21T01:04:44.571Z` – `2026-12-21T01:11:58.058Z` (duration ~430s; opt-in,
  makes paid model calls, not in automated gate). Local evidence file (git-ignored):
  `.local/live-phase3-evidence.json`; screenshot git-ignored `.local/live-phase3-evidence.png`.
- **Repository:** private disposable `acastillo9/aac-phase3-acceptance-1797815073` (deleted after
  acceptance; `gh repo view` now reports it cannot be resolved). Initial main commit
  `70db107f977e170163209f606ad6204a78fb5242`.
- **Runtime:** macOS arm64, Node `v22.23.1`, Pi `1.10.0`, Superpowers `7.1.0`
  (`522986dabe61efd8bee711a6ffe30df679cf6195`), `opencode-go` / `kimi-k3.1-pro` (`high`) from local
  Pi defaults, loopback-only Phase 1 bridge with companion extension loaded alongside Superpowers
  and explicit `finishPublishEnabled` opt-in (local environment). No tunnel, database, or new
  credential was created for this local live run; local authenticated `gh` session was used only to
  create/inspect/delete the private disposable repository and to open the PR. No credential or token
  was written to the repo, PR, or evidence; evidence excerpts are truncated/redacted.
- **Operator interaction (via dashboard, no Actions logs):**
  - Answered two questions in chat: initial requirements/CLI shape question and follow-up after
    requesting changes to the design; both delivered through the composer.
  - Structured approvals recorded: design `Revise design` → revised design requested → design
    `Approve revised design and proceed to planning` → plan `Approve plan and execute inline` →
    finish `Push branch and create pull request`.
  - Reload during streaming: `98ms`, objective prompt count after reload `1`, history restored,
    no duplicate prompts.
  - No page errors; no unsafe DOM/remote image requests observed; artifacts rendered as text.
- **Observed UI evidence:**
  - Header/current phase `complete`; phase steps: design_review completed/reported, plan_review
    completed/reported, execution/review/finishing active/reported, complete completed/reported;
    brainstorming/planning remained active/reported (not inferred completed).
  - Artifacts discovered: `.agent-actions-console/git-diff.patch`,
    `.superpowers/sdd/2026-12-20-greet/progress.md`, `task-1-brief.md`, `task-1-tests.log`,
    `docs/superpowers/plans/2026-12-20-greet.md`, `docs/superpowers/specs/2026-12-20-greet-design.md`.
  - Tasks: six checked plan steps completed/inferred, with ledger completion line evidence.
  - Verification: failed RED test recorded as failed/agent-reported; observed `node --test
    greet.test.mjs` pass (host-observed); later `npm test` passes reported/observed/inferred
    (5 passed, 0 failed); reported vs observed vs inferred labels remained distinct.
  - Review findings: one ruled/inferred finding (review package rejected empty commit range because
    commits were deferred until finish approval; tracked/untracked files reviewed instead).
  - Finish card: local environment, explicit selection `Push branch and create pull request`
    (`push_pr`), approved `yes`/reported, branch `feature/greet-cli`, commit
    `6c62bf941335048b12e9c608f23272a57968261f`, PR link
    `https://github.com/acastillo9/aac-phase3-acceptance-1797815073/pull/1`.
  - Shutdown: `253ms`, bridge closed, Pi exited, no leftover process. Local Phase 1 bridge does not
    emit a lifecycle `RunResult`; control-plane lifecycle finalization/result is covered by
    automated integration/e2e tests.
- **Repository/PR verification (shell, outside Actions logs):** branch `feature/greet-cli`, commit
  `6c62bf941335048b12e9c608f23272a57968261f`; working tree clean; remote heads only `main`
  (unchanged initial `70db107...`) and `feature/greet-cli`; exactly **one** PR (#1) open,
  `mergeCommit: null`, `mergeable: MERGEABLE`, `mergeStateStatus: CLEAN`; PR files:
  `greet.mjs`, `greet.test.mjs`, `package.json`, `docs/superpowers/specs/2026-12-20-greet-design.md`,
  `docs/superpowers/plans/2026-12-20-greet.md`; PR body reports `No merge performed.` No hidden
  approval, direct push to main, merge, or cleanup/reset command occurred (companion guard + review).
- **Retry note:** an earlier live attempt on a separate disposable repo completed design revision/
  approval, plan approval, finish selection, one PR, branch/commit, and reload check, but the local
  Phase 1 bridge lacked a `run_finalized` result panel so the first harness timed out waiting for
  `RunResult`; the repository was inspected/deleted and the harness was fixed to verify local bridge
  disconnect/Pi exit (and to record repo/PR evidence). The second run above passed end-to-end.
- **Cleanup:** private repositories and temporary clone/session directories deleted; local Pi process
  exited; no tunnel/control-plane database left running (automated tests dropped temporary databases).
  Local git-ignored evidence remains only for operator inspection; nothing secret was committed.

## Phase 3 exit criteria status

| Criterion | Status / evidence |
|---|---|
| Operator completes design-to-PR without Actions interaction | **Verified live** (private disposable repo) plus automated integration/e2e; local Phase 1 live run used explicit `--allow-finish-publish` opt-in; control-plane/lifecycle result covered by automated tests. |
| Every phase/task has visible evidence and may remain unknown | **Verified** by projector/UI tests and live UI (evidence badges/timestamps; unreported phases stay unknown; plan tasks/ledger findings labeled inferred; verification distinguishes reported/observed/inferred; conflicts surfaced). |
| Ordinary questions and structured approvals reach Pi without auto-approval | **Verified** by extension tests (all dialog types, no-UI/no-auto-approve, cancellation/timeout), projector/reducer tests, e2e keyboard approval, and live answers + structured approvals. |
| Specs/plans/tasks/reviews/tests/diffs render safely within limits | **Verified** by collector/parser/Git tests, component XSS/javascript/remote-image tests, caps/binary/oversized/count-limit tests, e2e safe DOM/remote request checks, and live artifact/task/verification/finding UI. |
| Inline works; subagents are demonstrated with pinned companions or reported unavailable | **Verified**: inline baseline works in automated + live runs; no subagent/task companion is installed; capabilities/notes report unavailable honestly and only switch when a tool is observed. |
| Finish respects detached CI and creates no unintended branch/PR/merge | **Verified**: detached fixture/UI options disable local merge and default push; explicit `RUN_FINISH_PUBLISH_ENABLED`/`--allow-finish-publish` opt-in; automated and live runs created exactly one PR on a feature branch with `mergeCommit:null`, main unchanged, no merge/push/PR when cancelled/timeout; workflow stays `contents: read`. |
| Security/long-session limitations documented for Phase 4 | **Documented** in `docs/operations.md` and below. |

## Remaining inference/evidence limitations

- Phases are best-effort and model-driven: a model that never calls reporting tools leaves phases
  `unknown`; design/plan approvals are only as complete as the structured requests the model chooses
  to make. Existing documents/checkboxes/ledger lines are evidence (`inferred`), never proof.
- Observed verification currently recognizes explicit test-runner commands in Pi `bash`/`powershell`
  tool results (`node --test`, `pnpm/npm/yarn/bun test`, `vitest`, `pytest`, `cargo test`, `go test`,
  `make test`); other verification forms remain reported/inferred/unknown unless a future adapter
  observes them directly. The live run showed a failed RED test reported separately from later
  observed/reported passes (history preserved, no false green).
- Ledger/plan parsing handles stable Markdown checkbox and SDD ledger constructs only; ambiguous or
  malformed lines are counted/preserved raw rather than guessed. Multi-plan collisions are displayed
  per artifact path; no semantic cross-plan reconciliation is attempted.
- Git diff views are working-tree diffs against `HEAD` at safe boundaries; committed-branch history
  diffs, untracked file contents (only paths listed), submodules, and non-root target repositories are
  not rendered. Oversized/binary/truncated content is surfaced rather than fully displayed.
- The live acceptance used a local Phase 1 loopback bridge (local finish environment) with
  `finishPublishEnabled` explicitly enabled, not a GitHub-hosted detached CI job; detached CI finish
  options and control-plane lifecycle finalization are covered by the automated integration/e2e gates.
  The live run used the local authenticated `gh` session in a disposable private repo rather than
  separately minted ephemeral credentials, and used local model credentials from Pi defaults (never
  recorded).
- Local Phase 1 bridge does not emit a lifecycle `RunResult`; remote/control-plane runs do. This was
  preserved from Phase 1/2 behavior.

## Security and Phase 4 handoff

- Still intentionally non-production: temporary static shared operator/runner tokens, no GitHub
  OIDC/OAuth/team authorization, no GitHub App browser dispatch, no multi-instance control plane/HA,
  no public shared-token deployment. Phase 4 owns these.
- Artifact redaction is best-effort for known environment secret values/token patterns and is not a
  security boundary; preview content is bounded and stored in durable events (not a complete archive
  store). Artifacts are read only from known Superpowers paths and synthetic read-only Git views, with
  traversal/symlink/escape rejection and binary/size/count limits; rendering is text-only with no raw
  HTML/remote images and HTTPS-only links.
- Companion extension executes inside the trusted Pi process with OS permissions (load trusted code
  only). Its command guard is pattern-based defense-in-depth, not a shell sandbox; trusted workflow
  permissions remain `contents: read` and publishing requires explicit opt-in (Phase 4 should replace
  with least-privilege OIDC/App permissions and audited finish actions).
- Recommended Phase 4 follow-ups: per-run OIDC/App auth and authorization for dispatch/finish; durable
  audit/retention for growing workflow events/preview artifacts; optional artifact store; stronger
  verification observation/integration; multi-instance coordination/HA; and production deployment
  hardening.

## Reproduce

```bash
nvm use
pnpm install
pnpm lint
pnpm typecheck
pnpm test
pnpm build
pnpm test:integration
pnpm --filter @agent-actions-console/web test:e2e
pnpm --filter control-plane test
pnpm --filter runner-bridge test:remote
pnpm --filter runner-bridge test:superpowers
pnpm --filter pi-extension test

# Opt-in live acceptance (paid model calls, local authenticated gh, disposable private repo):
./scripts/prepare-superpowers.sh
pnpm build
# create a disposable private GitHub repo + clone, then:
LIVE3_TARGET_DIR=/path/to/disposable/private/clone \
LIVE3_GH_REPO=owner/repo \
pnpm live:phase3
```
