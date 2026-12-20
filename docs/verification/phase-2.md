# Phase 2 Verification — GitHub Actions Connectivity

**Date:** 2026-12-20  
**Scope:** Phase 2 only (`pi-superpowers-actions-ui-phase-2.md`). Preserves Phase 1's local bridge
behavior and verification; does not implement Phase 3 phase instrumentation or Phase 4 OIDC/App
dispatch/public production hardening.

## Environment and pinned versions

| Item | Value used for automated/local acceptance |
|---|---|
| Platform | macOS arm64 (local developer machine) |
| Node.js | `v22.23.1` (`.nvmrc`; requires >= 22.19) |
| pnpm | `11.5.3` (via corepack; `pnpm-lock.yaml` frozen) |
| PostgreSQL | `18.7` (Homebrew local service; tests create/drop temporary databases) |
| Pi CLI | `1.10.0` (`@earendil-works/pi-coding-agent@1.10.0`) |
| Superpowers | `7.1.0`, commit `522986dabe61efd8bee711a6ffe30df679cf6195` |
| Test agent runtime | `tests/fixtures/fake-pi.ts` + disposable target repo (no paid model calls) |
| Live acceptance runtime | GitHub-hosted `ubuntu-latest` + real Pi `1.10.0` + Superpowers `7.1.0` + provider `opencode-go`/`kimi-k3.1-pro`; local macOS arm64 control plane + PostgreSQL `18.7` behind a temporary TLS tunnel (opt-in, not in automated gate) |
| TypeScript | `5.9.3` |
| React / Vite | `19.3.1` / `8.4.4` |
| Fastify / `@fastify/websocket` / `@fastify/static` | `5.12.10` / `11.3.8` / `11.0.0` |
| `ws` / Zod / `pg` | `8.23.4` / `4.6.7` / `8.16.3` |
| Vitest / Playwright / ESLint | `5.1.2` / `1.66.1` / `9.39.5` |
| GitHub Actions pins | checkout v4.2.2 `11bd7190…`, pnpm/action-setup v4.1.0 `a7487c7e…`, setup-node v4.4.0 `49933ea5…`, upload-artifact v4.6.2 `ea165f8d…` (full SHAs in workflow/static tests) |

All workspace dependencies are exact in manifests and locked. The workflow installer pins Pi and
Superpowers by exact version/commit and verifies both after installation.

## Automated verification gate

Run from the repository root with Node `v22.23.1` on 2026-12-20. No command made a paid model call.
PostgreSQL was reachable at `postgres://127.0.0.1:5432/postgres`; tests used temporary databases and
dropped them afterward. The e2e run requires ports 4317 and 4318 free.

| Command | Result | Summary |
|---|---|---|
| `pnpm install --frozen-lockfile` | PASS | Lockfile up to date |
| `pnpm lint` | PASS | ESLint flat config, 0 errors/warnings |
| `pnpm typecheck` | PASS | Protocol + runner-bridge + control-plane build; web/tests `--noEmit` |
| `pnpm test` | PASS | 24 files, **134 tests passed** (4.73s) |
| `pnpm build` | PASS | `tsc -b` packages (including control-plane); Vite build 132 modules |
| `pnpm test:integration` | PASS | 2 files, **8 tests passed** (3.21s) |
| `pnpm --filter @agent-actions-console/web test:e2e` | PASS | Rebuild + Playwright: **2 tests passed** (6.9s) — Phase 1 local bridge and Phase 2 control-plane/runner flows |
| `pnpm --filter control-plane test` | PASS | 4 files, **26 tests passed** (3.32s) with real PostgreSQL |
| `pnpm --filter runner-bridge test:remote` | PASS | 5 files, **20 tests passed** (0.99s) |

Additional local installer check (network only, no paid model call): ran
`AGENT_RESOURCES_DIR=<temp dir> bash scripts/ci/install-agent-resources.sh`; it installed
`@earendil-works/pi-coding-agent 1.10.0` into a local prefix, verified `pi --version`, checked out
Superpowers `7.1.0` at the pinned commit, verified the extension/version, and made no global install.
Temporary files were removed.

### Coverage against Phase 2 tasks and tests

- **Task 1 — control plane/PostgreSQL:** strict config validation (distinct strong tokens, PostgreSQL
  URL, TLS required non-loopback/public URL, no token/DB URL in diagnostics); auth helpers
  (constant-time compare, HttpOnly SameSite cookie, bearer, query-token rejection, origin checks);
  empty-database migrations/idempotency; run/event/command repositories; `(run_id, sequence)` and
  `(run_id, command_id)` uniqueness; concurrent sequence writer test (exactly one wins); idempotent
  same-hash retry; conflict/gap/oversized rejection; replay across a fresh pool and restarted control
  plane; bounded events pagination with clamped `limit`; run list excludes event payloads/result/
  objective/tokens; no CORS headers; static web build + SPA fallback; health/ready without secrets.
- **Task 2 — runner/operator relay:** outbound `/runner` WSS auth (invalid/missing/query tokens and
  bad origins rejected); registration before events; one active runner writer (second runner/hijack
  and mismatched identity rejected); run A command never reaches run B and run B operator sees no run
  A events; event persistence/ack/broadcast ordering; duplicate redelivery; command dedupe by
  `commandId` + request hash with transient duplicate/offline/terminal errors; pending command
  redelivery after runner reconnect; operator close leaves Pi/runner connected; operator resume sent
  immediately on open does not lose events; slow/non-resuming operator closed with 1013 without
  stalling runner/persistence; active paused operator buffer close; heartbeat half-open termination
  and offline timeout finalization (`failed/runner_unreachable`) with late reconnect rejection;
  runner client reconnect/resync/redelivery only after durable high-water mark; bounded backoff with
  jitter; fatal relay/handshake errors stop reconnect; TLS/credential/query URL validation; outbox
  bounds/overflow; runner remote mode has no inbound listener and never prints tokens.
- **Task 3 — dashboard/runs/durable history:** run list summaries/status/polling; HTTP page hydration
  then `/ws?runId=...` resume from last sequence; reducer/sequencer idempotence for overlapping
  HTTP/WSS events; all control run statuses supported (`queued`, `runner_connecting`, `ready`,
  `waiting_for_input`, `running`, `disconnected`, `completed`, `failed`, `cancelled`); Phase 1
  conversation/dialog/steer/follow-up/abort controls preserved; Playwright login/run list/run detail,
  dialog confirm, refresh during streaming/hydration without duplicates, abort, explicit finish,
  result, refresh after completion, durable history after runner exit, logout; run list DOM/HTTP
  contains no payloads/events/tokens; `RunResult` renders summary/branch/safe HTTPS PR link/artifacts/
  errors; local Phase 1 loopback console e2e still passes.
- **Task 4 — trusted workflow/installer:** static checks prove `workflow_dispatch` only, no
  `pull_request_target`/push/pull_request triggers, read-only permissions/no write/no push/PR
  creation, pinned commit SHAs for every action, `.nvmrc` + pnpm 11.5.3 + frozen lockfile, validated
  allowlisted inputs (`target_ref`, `objective`, model, execution mode), no input/secret interpolation
  into run scripts, verified same-repository remote/commit, secret auth written mode 600 without
  printing, job timeout 330 min, configurable inactivity timeout default 30 min, redacted artifact
  upload retention 7 days, pinned fail-fast installer. Integration tests cover wrong/invalid runner
  token rejection without credential output/no run record, CLI setup failure starting no listener and
  printing no credential, and SIGTERM cancellation reaching runner signal handling with Pi cleanup.
- **Task 5 — completion/durable output:** lifecycle tests cover normal completion (after
  `agent_settled`, snapshot state/messages, redacted summary, graceful Pi shutdown, artifact manifest),
  provider error (`failed/provider_error`), unexpected RPC/Pi exit (`failed/pi_exit`),
  inactivity timeout (`failed/inactivity_timeout`), RPC abort (stays ready/usable, not terminal),
  job cancellation (`cancelled`), settle-timeout classification, artifact path traversal/absolute/
  symlink rejection, bounded count/size/total, redaction of env secrets in summary/events, untracked
  target files preserved, no orphan Pi child, finalization without browser; integration verifies
  terminal event durability wait, history/result after runner exit and control-plane restart, and
  no PR/branch auto-creation.
- **Task 6 — private Actions acceptance:** automated/local acceptance complete; live GitHub-hosted
  Actions run executed on 2026-12-20 against a private disposable repository with real Pi +
  Superpowers + provider model (evidence below). Per plan, live acceptance remains opt-in and is not
  part of the automated gate.
- **Phase 1 preservation:** all Phase 1 unit/integration suites and the local-bridge Playwright test
  continue to pass; the web build detects control-plane `/api/session` and falls back to the Phase 1
  loopback console when absent. `fake-pi.ts` now records completed messages for `get_messages` to
  exercise final snapshots without changing existing expectations.

## Local end-to-end acceptance evidence (fake Pi/runner + real PostgreSQL)

The automated integration/e2e suites exercised the real control plane, PostgreSQL repositories and
WebSocket relay with the outbound `RemoteRunner` and fake Pi, including:

1. Runner registered over outbound WSS with repository/run/ref/SHA identity; run created/bound.
2. Browser (Playwright) logged in with operator token, listed the run, opened it, saw `ready`,
   started Pi, sent prompts, answered a confirm dialog, observed tool/message stream, refreshed
   during streaming and rehydrated durable history with no duplicate messages, used steer/follow-up
   queues and clear-queue abort, then explicitly finished the run.
3. Lifecycle waited for settlement, produced `run_finalized(completed)`, wrote redacted artifacts
   (`run-summary.json`, `events.jsonl`), waited for control-plane acknowledgement, and exited leaving
   no Pi child; untracked target file remained intact.
4. History/result remained available after runner exit and after control-plane restart; operator
   replay from a mid-history cursor was contiguous/duplicate-free; run list exposed no payloads/tokens.
5. Invalid runner token handshake failed without creating a run or printing credentials; cancellation
   through the built CLI signal handler produced `cancelled` and cleaned up Pi; timeout without a
   browser produced `failed/inactivity_timeout`.

No live provider credentials or real model calls were used in automated/local verification.

## Private live GitHub Actions acceptance — status: executed (2026-12-20)

The live GitHub-hosted run described in Task 6 was executed on 2026-12-20 against a private,
disposable repository and a loopback-bound control plane behind a TLS-terminating Cloudflare named
tunnel (removed after acceptance). Per plan, real Actions/provider acceptance is opt-in and is not
part of the automated gate.

### Live acceptance evidence (redacted)

- **Repository/workflow:** private disposable `acastillo9/aac-phase2-acceptance` at commit
  `cd7a4a381762efcb959be7943415fbc79fa907dc`, `.github/workflows/superpowers-agent.yml` dispatched
  with `workflow_dispatch` on `main`, `target_ref=main`, `execution_mode=inline`, model
  `kimi-k3.1-pro`. GitHub Actions run `50694446160` (attempt 1):
  `https://github.com/acastillo9/aac-phase2-acceptance/actions/runs/50694446160` (private disposable
  repository deleted after acceptance). Job `Supervise Pi through control plane` (ID 156428920354):
  **success**, started `2026-12-20T23:24:59Z`, completed `2026-12-20T23:36:30Z`; workflow run
  completed `2026-12-20T23:36:31Z`.
- **Control plane/relay:** built control plane with PostgreSQL 18.7 and `WEB_DIR=apps/web/dist` on
  loopback `127.0.0.1:4320`; `PUBLIC_URL=https://aac-phase2-live.acastillo.dev` with TLS terminated by
  a temporary Cloudflare named tunnel and fresh random non-production operator/runner tokens.
  GitHub-hosted `ubuntu-latest` runner registered outbound over WSS `/runner` at
  `2026-12-20T23:25:40Z` (status `ready`, Pi session
  `01a295cb-e0f9-774b-8247-26feda5f99ec`). The runner had no inbound listener; the control plane was
  not exposed on a non-loopback local port.
- **Browser supervision (real Pi 1.10.0 + pinned Superpowers 7.1.0; provider `opencode-go`, model
  `kimi-k3.1-pro`):** operator logged into the dashboard, started Pi at `2026-12-20T23:31:36Z`, sent
  the objective prompt, answered the agent's clarification with a follow-up prompt, and observed the
  Superpowers planning/implementation stream. Durable events record two `agent_start` /
  `agent_settled` cycles, 7 tool runs (`read` x3, `bash` x3, `write` x1), and 9 completed messages
  (17 messages in final summary). The agent made one small documentation edit
  (`docs/phase-2-live-note.md`) in the ephemeral runner workspace. Operator clicked **Finish run** at
  `2026-12-20T23:36:20Z`.
- **Terminal/finalization:** 205 durable, ordered events ending with `run_state` (`stopping`,
  `stopped`), `process_exit {expected: true, code: 0}`, `command_ack` (`shutdown`), and durable
  `run_finalized` at `2026-12-20T23:36:21Z`: `status=completed`, `reason=normal_completion`,
  `error=null`, `branch=null`, `pullRequest=null`, `messageCount=17`. Runner disconnected at
  `2026-12-20T23:36:21Z`.
- **Artifacts:** uploaded `superpowers-agent-50694446160-1`: `run-summary.json` (802 bytes, sha256
  `11b62153dc4906d53c4d0dbf68c7439669758c0c21fa80aac654216fe77cf998`) and `events.jsonl` (103,013
  bytes, sha256 `ad322ea1bc3393e5b0ecff21c051a6628fdb6159a96fcd6f35b1741df8416a98`).
- **Post-exit durability:** after the runner exited, the control plane was restarted; authenticated
  `GET /api/runs`, `GET /api/runs/:id`, and `GET /api/runs/:id/events?after=199` still returned the
  completed run, result/artifact manifest, and durable terminal events. Run list/detail responses
  contained no event payloads, objective bodies, or tokens.
- **No branch/PR side effects:** the disposable workspace edit was not committed or pushed;
  `git ls-remote --heads` showed only `main` and `gh pr list` showed no open pull requests.
- **Security audit:** downloaded Actions logs and artifacts were inspected; neither contained the
  runner token nor the provider auth secret value (checked with exact substring checks without
  printing values). No credentials/tokens appear in logs, artifacts, API responses, or commits. The
  temporary tunnel, control plane, disposable database, repository secrets/variables, and private
  repository were removed after evidence capture.

### Procedure for future private reruns

1. Deploy the built control plane behind TLS with PostgreSQL, `WEB_DIR=apps/web/dist`,
   `PUBLIC_URL=https://…`, and fresh random `CONTROL_PLANE_OPERATOR_TOKEN` /
   `CONTROL_PLANE_RUNNER_TOKEN` secrets (temporary non-production auth). A loopback-bound control
   plane behind a temporary named TLS tunnel satisfies the no-inbound-listener boundary.
2. In the private disposable repo, set repository secret `CONTROL_PLANE_RUNNER_TOKEN`, secret
   `PI_AUTH_JSON` (provider credentials for the allowlisted model), variable `CONTROL_PLANE_URL`, and
   optionally variable `INACTIVITY_TIMEOUT_MS`. Keep permissions read-only and `contents: read`.
3. Dispatch `.github/workflows/superpowers-agent.yml` via `workflow_dispatch` with a trusted
   same-repo `target_ref`, a small objective requiring one clarification and a tiny safe edit,
   allowlisted `model`, and `execution_mode`.
4. Open `/runs` in the dashboard (not Actions logs), confirm `ready`, answer the clarification,
   observe edit/tool stream, refresh and, if possible, induce a temporary runner network drop/reconnect
   to verify replay/no duplicate command; do not select PR creation (Phase 2 has no auto-push/PR).
5. Let the agent settle and finish the run; verify `completed`, final summary/artifact manifest,
   and remaining history after runner exit/control-plane restart.
6. Inspect Actions logs only to audit for leaked secrets/unexpected behavior; record redacted
   evidence (run URL/id, timestamps, statuses, artifact names, no transcripts/credentials/tokens) in
   this document.

### Phase 2 exit criteria status

| Criterion | Status / evidence |
|---|---|
| Real GitHub-hosted runner connects outbound with no inbound access | **Verified live** 2026-12-20 in run `50694446160`: GitHub-hosted `ubuntu-latest` runner registered outbound `/runner` WSS to the loopback control plane via TLS tunnel; no inbound listener on the runner. Automated/local tests also verify the boundary with fake Pi. |
| Browser supervises real Pi + Superpowers through relay | **Verified live** 2026-12-20: real Pi 1.10.0 + Superpowers 7.1.0 + provider `opencode-go`/`kimi-k3.1-pro` started, prompted, clarified, streamed tools/messages, and finished from the dashboard through control plane/runner relay. Playwright fake-Pi coverage remains in the automated gate. |
| History survives browser refresh, runner reconnect, control-plane restart, runner termination | **Verified live** after runner exit + control-plane restart (history/result/artifacts remained via authenticated API) and in automated/local integration/e2e with real PostgreSQL covering refresh/reconnect. |
| Commands run-scoped and deduplicated | Verified in control-plane server + integration tests (run A/B isolation, duplicate/conflict/offline/terminal/pending redelivery); live run accepted 2 prompts, start, and shutdown with idempotent command acks. |
| Terminal paths have tested cleanup/final states | **Verified live** `completed`/`normal_completion` with expected `process_exit` code 0, `run_finalized` durability, and graceful Pi exit; lifecycle + integration tests cover completed/provider error/pi exit/timeout/cancelled/RPC abort/offline timeout; no orphan Pi; untracked files preserved. |
| Secrets absent from browser responses, commits, logs | **Verified live** Actions log/artifact audit found no runner token or provider auth value; API run list/detail expose no payloads/objective/tokens. Config/auth/list/detail/artifact/log tests and static workflow checks verify collisions; temporary test tokens never echoed. |
| Temporary auth private, marked non-production | Documented in architecture/operations/README/workflow comments; static shared tokens and no CORS/TLS enforcement verified; live temporary tokens, tunnel, repo secrets/variables, and disposable repo were removed after acceptance. |
| UI/security follow-ups ready for Phases 3–4 | Recorded below and in docs/operations.md. |

## Security limitations and follow-ups for Phases 3–4

- Replaces temporary shared runner/operator tokens with per-run GitHub OIDC (Phase 4) and adds
  operator OAuth/team authorization; static shared tokens must remain private test-only.
- Adds explicit operator-approved finish decisions (branch/push/PR) with least-privilege permission
  escalation; Phase 2 intentionally creates no branches/PRs and never auto-merges.
- Adds structured Superpowers phase/task/test/diff/approval views and companion extension reporting
  (Phase 3); Phase 2 intentionally reports run states only.
- Adds multi-instance control-plane coordination/HA, retention/archival policy for PostgreSQL event
  history, and optional artifact content storage/serving; current connection registry is single-node
  and artifact files live only in private Actions artifacts.
- Adds browser workflow dispatch through a GitHub App (Phase 4); current dispatch uses GitHub
  `workflow_dispatch` UI/CLI.
- Redaction remains best-effort (known env secret values/common token patterns); add defense-in-depth
  artifact/session review and secret scanning as deployment matures.
- Live GitHub-hosted Linux acceptance completed on 2026-12-20 with real Pi/provider behavior;
  automated/local acceptance still uses macOS arm64 with fake Pi for the relay/UI path. Other OSes
  remain unverified.
