# Operations — Phase 1, Phase 2, and Phase 3

Phase 1 provides a loopback-only bridge for supervising Pi + Superpowers. Phase 2 adds a private
control plane with PostgreSQL durable history and an outbound runner relay for `workflow_dispatch`
GitHub Actions jobs. Phase 3 adds the Superpowers-aware dashboard, bounded safe artifact/diff/task/
review/verification views, workflow projections, and the companion Pi reporting/approval extension
(loaded alongside the pinned Superpowers checkout). It remains a private proof of concept; static
shared tokens are acceptable only in a private, access-controlled test environment and must not be
exposed publicly. Phase 4 auth/OIDC/App-dispatch/HA is out of scope.

## Requirements

- Node.js 22.19+ (repo `.nvmrc`: 22.23.1). Some pinned tooling (Vitest 5) supports Node 22/24/26+,
  not odd-numbered Node 25; use an LTS line.
- pnpm 11.5.3 via `corepack` / `packageManager`.
- PostgreSQL for the control plane and its tests. Local PostgreSQL 18.7 was used for Phase 2
  acceptance (`postgres://127.0.0.1:5432/postgres` by default; override with `TEST_DATABASE_URL` for
  tests or `DATABASE_URL` for the server). The test helper needs permission to create/drop temporary
  databases. An existing local PostgreSQL service is the equivalent of a `docker-compose.yml` setup.
- Pi CLI 1.10.0 for live use (`PI_BIN` or `pi` on `PATH`); the Actions workflow installs it locally
  into a pinned prefix.
- A local model provider configured in Pi's normal config/auth for live calls. No secrets belong in
  this repository or its `.env` files.
- Playwright Chromium once for e2e:
  `pnpm --filter @agent-actions-console/web exec playwright install chromium`.

## Install and automated gate

```bash
pnpm install
pnpm lint
pnpm typecheck
pnpm test
pnpm build
pnpm test:integration
pnpm --filter @agent-actions-console/web test:e2e
```

Phase 2/3 gate commands (PostgreSQL must be reachable):

```bash
pnpm --filter control-plane test
pnpm --filter runner-bridge test:remote
pnpm --filter runner-bridge test:superpowers
pnpm --filter pi-extension test
pnpm test:integration
pnpm --filter @agent-actions-console/web test:e2e
```

The pinned-Pi companion contract test in `pnpm --filter pi-extension test` runs when Pi 1.10.0 is
available (`pi --version`); it makes no paid model call and skips cleanly when Pi is absent. The
Superpowers skill-load half runs only when the pinned local checkout exists (`.local/checkouts/
superpowers` from `./scripts/prepare-superpowers.sh`). Playwright e2e requires ports 4317, 4318,
and 4319 free (the Phase 3 fixture starts its own control-plane/runner on 4319).

The root `pnpm test` also includes the control-plane and remote-runner unit tests; `pnpm
test:integration` includes both the Phase 1 bridge suite and the control-plane/runner suite with
real PostgreSQL and fake Pi. These commands never call a paid model. They use
`tests/fixtures/fake-pi.ts`, a disposable copy of `tests/fixtures/target-repo/`, and temporary
PostgreSQL databases. `pnpm --filter @agent-actions-console/web test:e2e` runs both the Phase 1
loopback console test (port 4317) and the control-plane/runner test (port 4318); both ports must be
free.

## Local Phase 1 bridge CLI

Run `node packages/runner-bridge/dist/cli.js --help` for the authoritative list. Summary:

| Flag | Default | Notes |
|---|---|---|
| `--host` | `127.0.0.1` | Only `127.0.0.1` accepted; any other host is a config error |
| `--port` | `4310` | `0` picks an ephemeral loopback port |
| `--cwd` | process cwd | Target repository; must exist and be a directory |
| `--pi-bin` | `$PI_BIN` or `pi` | Bare command or path-like executable |
| `--session-dir` | `./.agent-actions-console/sessions` | Explicit Pi session directory (never `--no-session`) |
| `--extension` | none | Repeatable. Local path or pinned `npm:`/`git:`/`https:` spec |
| `--skill` | none | Repeatable local skill file/dir |
| `--execution-mode` | `inline` | `inline` or `subagent` metadata; inline executing-plans is baseline |
| `--allow-finish-publish` | off | Explicitly enables finish Push/PR options; disabled by default |
| `--provider`, `--model` | none | Passed through to Pi |
| `--session-name` | none | Passed to Pi `--name` |
| `--web-dir` | none | Serve built `apps/web/dist` from `/` |
| `--shutdown-grace-ms` | `3000` | Wait after closing stdin before SIGTERM |
| `--shutdown-term-ms` | `1000` | Wait after SIGTERM before SIGKILL |
| `--shutdown-kill-ms` | `1000` | Wait after SIGKILL |
| `--request-timeout-ms` | `15000` | Per-RPC correlated request timeout |
| `--startup-timeout-ms` | `10000` | `get_state` startup deadline |
| `--replay-buffer-events` | `2000` | Bounded event log count |
| `--replay-buffer-bytes` | `8388608` | Bounded event log size |

### Disposable target repository guidance

When running manually with real Pi, create the disposable target **outside** this repository (for
example `mktemp -d`) or run `git init` inside the copy before starting Pi. Otherwise Pi/Superpowers
git operations can resolve to this console repository and create branches/worktrees here.
`scripts/live-smoke.ts` copies the fixture to an OS temp directory. Remote runners also never delete
untracked files or force-clean the target.

### Model selection

The bridge does not override Pi's provider/model by default: it inherits Pi's local settings
(`defaultProvider` / `defaultModel`). Pass `--provider <name> --model <pattern>` to override for one
run. Check availability with `pi list-models` and readiness with `pi auth check --provider <name>`.

Superpowers loading (no global Pi config mutation):

```bash
./scripts/prepare-superpowers.sh   # pinned commit 522986dabe61efd8bee711a6ffe30df679cf6195, v7.1.0
node packages/runner-bridge/dist/cli.js \
  --host 127.0.0.1 --port 4310 \
  --cwd /path/to/disposable-repo \
  --extension .local/checkouts/superpowers \
  --extension packages/pi-extension/src/index.ts \
  --extension tests/fixtures/extensions/rpc-dialogs.ts \
  --web-dir apps/web/dist
```

Load `packages/pi-extension/src/index.ts` alongside the pinned Superpowers checkout (Pi uses its
temporary extension mechanism; no global Pi config is modified). The local bridge does not allow
push/PR finish options unless `--allow-finish-publish` is explicitly passed; even then nothing is
merged/discarded automatically and the companion guard requires an explicit approved finish dialog
before `git push`/`gh pr create`. In local mode the dashboard offers a local merge option as metadata
only; detached CI never offers local merge.

Relative `--cwd`, extension/skill paths, `--pi-bin` path-like values, and `--web-dir` resolve from
the CLI process working directory. The Phase 1 console UI remains available when served directly by
the bridge; when served by the control plane, the same web build shows login/run list/run detail.

## Control plane CLI and configuration

Build first (`pnpm build`), then:

```bash
DATABASE_URL=postgres://user:pass@127.0.0.1:5432/aac \
CONTROL_PLANE_OPERATOR_TOKEN='<random >=16 chars>' \
CONTROL_PLANE_RUNNER_TOKEN='<different random >=16 chars>' \
PUBLIC_URL=https://console.example.com \
WEB_DIR=apps/web/dist \
node apps/control-plane/dist/cli.js
```

`pnpm start:control-plane` runs the built CLI. Configuration is strict and validated from
environment variables; startup diagnostics never print tokens or the database URL.

| Variable | Default | Notes |
|---|---|---|
| `HOST` | `127.0.0.1` | Non-loopback listeners require an `https://` `PUBLIC_URL` |
| `PORT` | `4320` | `0` picks an ephemeral port |
| `DATABASE_URL` | required | `postgres://` or `postgresql://` URL; never logged |
| `DATABASE_SSL` | `false` | `true` enables TLS with certificate verification |
| `CONTROL_PLANE_OPERATOR_TOKEN` | required | 16–512 chars, no whitespace; differs from runner token |
| `CONTROL_PLANE_RUNNER_TOKEN` | required | 16–512 chars, no whitespace; runner-only bearer |
| `PUBLIC_URL` | `http://<host>:<port>` | Must be `https://` for non-loopback or non-loopback listener; no credentials/query |
| `WEB_DIR` | none | Production web build (`apps/web/dist`); served same-origin with SPA fallback |
| `HEARTBEAT_INTERVAL_MS` | `15000` | Relay ping/heartbeat interval |
| `RUNNER_OFFLINE_TIMEOUT_MS` | `300000` | Disconnect grace before finalizing a run as `runner_unreachable` |
| `MAX_EVENT_BYTES` | `2097152` | Validated event size bound before persistence |
| `DEFAULT_PAGE_LIMIT` | `200` | Default `/events` page size |
| `MAX_PAGE_LIMIT` | `500` | Clamp for `limit` query parameter |
| `MAX_OPERATOR_BUFFER_BYTES` | `8388608` | Slow operator socket close threshold (1013) |
| `MAX_BUFFERED_OPERATOR_EVENTS` | `5000` | Pre-resume operator event buffer bound; excess closes 1013 |
| `COOKIE_SECURE` | auto from `PUBLIC_URL` | Force Secure cookie flag |

Deployment requirements:

- Serve only behind TLS for non-loopback use (reverse proxy terminating HTTPS/WSS is acceptable; set
  `PUBLIC_URL=https://...`). Do not publish the temporary shared-token proof of concept.
- CORS is disabled; serve the web build from the control plane or the same origin. Operator login
  posts the token to `/api/session` and receives an `HttpOnly; SameSite=Strict` cookie; tokens in
  URL query parameters are rejected and never appear in responses or logs.
- `/healthz` reports liveness without secrets; `/readyz` checks PostgreSQL. API routes return
  run summaries/detail/events only; `GET /api/runs` never includes event payloads, result bodies, or
  tokens. Run events pagination is bounded by `MAX_PAGE_LIMIT`.
- Tokens come from secrets/environment only. Rotate both tokens if exposed; Phase 4 replaces shared
  runner auth with per-run OIDC.

### Durable data and recovery behavior

- PostgreSQL tables: `runs`, `run_events` (unique `(run_id, sequence)`), `commands` (unique
  `(run_id, command_id)`), `schema_migrations`. Migrations run at startup on an empty database and
  are idempotent.
- Runner events are validated, persisted transactionally with run/command state updates,
  acknowledged to the runner, then broadcast to subscribed operators. Idempotent retries with the
  same sequence/hash are acknowledged without duplication; conflicting sequence content is rejected.
- Runner disconnect marks the run `disconnected` while preserving its previous status for restore;
  reconnects use `runId` + matching identity and the durable high-water sequence, redelivering only
  unpersisted events and unfinished commands. A run that remains disconnected beyond
  `RUNNER_OFFLINE_TIMEOUT_MS` is finalized as `failed` (`runner_unreachable`) with a synthetic durable
  `run_finalized` event; late runner registrations for finished runs are rejected.
- One active runner writer is allowed per run attempt; there is no implicit takeover. Closing an
  operator socket never aborts Pi. Exceptions/timeouts are bounded and stale sockets are terminated
  by heartbeat sweeps.
- Run statuses are `queued`, `runner_connecting`, `ready`, `waiting_for_input`, `running`,
  `disconnected`, `completed`, `failed`, `cancelled`. `waiting_for_input` is derived from pending
  extension dialogs. Terminal outcomes are `completed`, `failed`, or `cancelled` with a reason
  (for example `normal_completion`, `provider_error`, `pi_exit`, `inactivity_timeout`,
  `runner_unreachable`, `cancelled`).
- Control-plane restart preserves run list/detail/history/results; operator reconnect resumes from
  its cursor. The in-memory active connection registry is single-instance; multi-instance/HA is out of
  scope for Phase 2.

## Remote runner mode

The runner bridge adds `--remote` for outbound-only operation (no inbound listener) used by the
Actions workflow:

```bash
CONTROL_PLANE_URL=https://console.example.com \
CONTROL_PLANE_RUNNER_TOKEN='<secret>' \
RUN_REPOSITORY_OWNER=acme RUN_REPOSITORY_NAME=target RUN_REPOSITORY_ID=42 \
RUN_GITHUB_RUN_ID=123 RUN_GITHUB_RUN_ATTEMPT=1 RUN_REF=main RUN_SHA=<40-hex> \
node packages/runner-bridge/dist/cli.js --remote \
  --cwd /path/to/checked-out-ref \
  --pi-bin /path/to/pinned/pi \
  --session-dir "$RUNNER_TEMP/pi-sessions" \
  --extension /path/to/pinned/superpowers \
  --artifact-dir "$RUNNER_TEMP/runner-artifacts"
```

Remote flags (env alternatives in parentheses; secrets are read from environment only):

| Flag / env | Default | Notes |
|---|---|---|
| `--remote` | off | Enables outbound remote mode |
| `CONTROL_PLANE_URL` / `--control-plane-url` | required | Base URL; `wss://`/`https://` required for non-loopback |
| `CONTROL_PLANE_RUNNER_TOKEN` | required | Never accepted as a CLI flag or URL |
| `--repository-owner` / `RUN_REPOSITORY_OWNER` | required | GitHub owner |
| `--repository-name` / `RUN_REPOSITORY_NAME` | required | GitHub repository name |
| `--repository-id` / `RUN_REPOSITORY_ID` | required | GitHub repository numeric id |
| `--github-run-id` / `RUN_GITHUB_RUN_ID` | required | GitHub run id |
| `--github-run-attempt` / `RUN_GITHUB_RUN_ATTEMPT` | required | GitHub run attempt |
| `--run-ref` / `RUN_REF` | required | Trusted ref name |
| `--run-sha` / `RUN_SHA` | required | Resolved lowercase hex commit |
| `--objective` / `RUN_OBJECTIVE` | none | Bounded 16,000-char initial objective metadata |
| `--model` / `RUN_MODEL` | none | Allowlisted model passed to Pi |
| `--execution-mode` / `RUN_EXECUTION_MODE` | none | `inline` or `subagent` metadata |
| `--allow-finish-publish` / `RUN_FINISH_PUBLISH_ENABLED` | off | Explicit opt-in for finish Push/PR options; strict `true/false/1/0`; detached CI never enables local merge |
| `--target` / `RUN_TARGET` | none | Target path metadata |
| `--inactivity-timeout-ms` / `RUN_INACTIVITY_TIMEOUT_MS` | `1800000` | `0` disables; resets on run events/commands |
| `--artifact-dir` / `RUN_ARTIFACT_DIR` | `.agent-actions-console/artifacts` | Run `run-summary.json`/`events.jsonl`; use a temp dir outside the target repo |
| `--final-ack-timeout-ms` / `RUN_FINAL_ACK_TIMEOUT_MS` | `15000` | Wait for durable `run_finalized` ack before exit |
| `--heartbeat-interval-ms`, `--reconnect-base-delay-ms`, `--reconnect-max-delay-ms` | `15000` / `500` / `15000` | Heartbeat/backoff with jitter |
| `--outbox-max-events`, `--outbox-max-bytes` | `10000` / `33554432` | Bounded unacknowledged-event memory |
| `--settle-timeout-ms` | `15000` | Wait for `agent_settled` during normal shutdown |

Normal shutdown waits for `agent_settled` (aborting active work first), collects final Pi state and
messages, checks/refreshes bounded workflow artifacts, writes bounded redacted artifacts, emits
`run_finalized`, waits for the control plane's durability acknowledgement, then exits. Provider
errors/unexpected Pi exits/timeouts/cancellation produce failed/cancelled outcomes with available
redacted artifacts. An RPC `abort` command stops agent work but leaves the session ready; it is
distinct from job cancellation via signal. Untracked files in the target repository are never deleted
or force-cleaned. Phase 3 finish metadata (`branch`/`commit`/`pullRequest`) is attached to
`run_finalized` only after an explicit finish decision; cancellation/unselected finish leaves them
null. Push/branch/PR creation is never automatic; `RUN_FINISH_PUBLISH_ENABLED` is disabled in the
trusted read-only workflow, and the companion extension blocks push/PR/merge/cleanup commands until
an explicit approved finish choice. Phase 3 adds bounded workflow events to durable history:
`workflow_report`, `workflow_artifact` (redacted preview content, not a full artifact store), and
`workflow_projection` snapshots rebuildable deterministically from durable events.

## GitHub Actions workflow

`.github/workflows/superpowers-agent.yml` is `workflow_dispatch`-only (no `pull_request_target`).
Inputs are validated: same-repository `target_ref`, bounded non-empty `objective`, allowlisted
`model` (`kimi-k3.1-pro`), and optional `execution_mode` (`inline` or `subagent`). Raw bridge
commands, shell inputs, install scripts, and arbitrary workflow selection are not accepted.

Repository configuration:

- Secret `CONTROL_PLANE_RUNNER_TOKEN`: runner registration bearer token (private test environment
  only; never commit it).
- Secret `PI_AUTH_JSON`: Pi provider auth JSON content, written mode `0600` into an ephemeral agent
  directory (`PI_CODING_AGENT_DIR`) without printing values. Configure provider credentials for the
  allowlisted model in this JSON.
- Variable `CONTROL_PLANE_URL`: private TLS control-plane base URL (`https://...`).
- Optional variable `INACTIVITY_TIMEOUT_MS`: shorter inactivity timeout in milliseconds (default
  `1800000`; validated as digits; runner also enforces max bounds).
- Permissions: workflow/job grants only `contents: read`; the workflow never creates branches or
  pull requests and never auto-merges. It passes `--extension "${SUPERPOWERS_DIR}"` plus the pinned
  repository companion `--extension "${GITHUB_WORKSPACE}/packages/pi-extension/src/index.ts"` to
  Pi. Finish publish controls stay disabled because `RUN_FINISH_PUBLISH_ENABLED` is unset; detached CI
  exposes only honest keep-branch behavior and disabled Push/PR unless a trusted deployment
  explicitly opts in with least-privilege permissions (never automatic; Phase 4 owns production auth).
- Pinned actions: `actions/checkout@11bd71901bbe5b1630ceea73d27597364c9af683` (v4.2.2),
  `pnpm/action-setup@a7487c7e89a18df4991f7f222e4898a00d66ddda` (v4.1.0),
  `actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020` (v4.4.0), and
  `actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02` (v4.6.2), with Node from
  `.nvmrc`, pnpm `11.5.3`, and `pnpm install --frozen-lockfile`.
- `scripts/ci/install-agent-resources.sh` installs Pi `1.10.0` into a local prefix and checks out
  Superpowers `7.1.0` at commit `522986dabe61efd8bee711a6ffe30df679cf6195`, verifying both
  versions/commits and failing fast. No global install or unpinned branch is used.
- Job timeout is 330 minutes (below GitHub's 6-hour limit). The runner starts with an inactivity
  timeout defaulting to 30 minutes, resets on activity, and finalizes as failed when exceeded.
- Artifacts: only bounded, redacted `runner-artifacts/` (`run-summary.json`, `events.jsonl`) are
  uploaded, with `retention-days: 7`, `if-no-files-found: ignore`, and a unique run/attempt name.
  Raw Pi session files are not uploaded. Artifacts remain private to the repository; inspect Actions
  logs only to audit for leaked secrets/unexpected behavior.

## Protocol limits and structured errors

- Incoming WebSocket message <= 256 KiB (`OVERSIZED_MESSAGE`); invalid UTF-8/JSON -> `INVALID_JSON`;
  schema failures -> `VALIDATION_ERROR`; unknown types -> `UNKNOWN_COMMAND`; version mismatch ->
  `UNSUPPORTED_PROTOCOL_VERSION`; reuse of a `commandId` for another payload ->
  `DUPLICATE_COMMAND_ID`; wrong stream mode -> `STREAMING_MODE_REQUIRED`.
- Dialog errors: `DIALOG_NOT_FOUND`, `DIALOG_ALREADY_RESOLVED`, `INVALID_DIALOG_RESPONSE`.
- Run/Pi errors: `RUN_NOT_STARTED`, `RUN_NOT_STARTABLE`, `RUN_STOPPING`, `PI_UNAVAILABLE`,
  `PI_COMMAND_FAILED`, `PI_TIMEOUT`, `INTERNAL_ERROR`. Control-plane transient errors include
  `RUNNER_DISCONNECTED`, `RUN_NOT_FOUND`, `RUN_ALREADY_FINISHED`; relay frames report typed
  `runner_error` codes (`INVALID_FRAME`, `INVALID_REGISTRATION`, `RUN_ALREADY_CONNECTED`,
  `RUN_ALREADY_FINISHED`, `SEQUENCE_CONFLICT`, `SEQUENCE_GAP`, `FRAME_TOO_LARGE`, etc.).
- Errors are emitted as `command_error` events; the WebSocket stays open. Bad raw commands without a
  parseable `commandId` still produce a structured error. Control-plane sequence-0 transient
  acks/errors are never persisted.
- Replay: cursor before retained history emits `replay_gap` (`cursor_before_oldest`); wrong runId
  (`run_changed`); cursor ahead (`cursor_ahead`). The client resets to the server-provided baseline.
  Durable control-plane history is retained in PostgreSQL, so normal restarts do not truncate it.

## Recovery and shutdown behavior

- **Browser loss:** Pi keeps running and logging; reconnect/resume replays missed events. A slow
  client is closed with WS code 1013 and can reconnect/resume. Closing an operator does not abort Pi.
- **Runner network loss:** Pi continues; unacknowledged events queue in the bounded outbox and are
  redelivered/resynced on reconnect. Repeated reconnect failures back off with jitter. If the runner
  cannot report for `RUNNER_OFFLINE_TIMEOUT_MS`, the control plane marks the run failed
  (`runner_unreachable`) and rejects later runner connections for that finished run.
- **Pi crash during a run:** pending Pi requests reject with `PI_UNAVAILABLE`/`PI_PROCESS_EXIT`,
  `process_exit(expected:false)` is logged, state becomes `failed`; the remote lifecycle finalizes
  `failed/pi_exit` with redacted artifacts and no orphan child. The Phase 1 bridge cannot restart a
  failed run; start a new bridge process/run.
- **Abort vs cancellation:** `abort` (optionally `clearQueue: true`) stops active Pi work without
  killing Pi and leaves the session ready. OS/signal job cancellation (`SIGTERM`/`SIGINT`), timeout,
  or explicit finish drives lifecycle finalization (`cancelled`/`failed`/`completed`). The workflow's
  explicit finish path is the browser `shutdown` command; a missing browser does not prevent
  timeout/cancellation finalization.
- **Shutdown:** browser `shutdown`/CLI SIGINT/SIGTERM rejects new prompts, closes Pi stdin, waits the
  grace window, escalates SIGTERM/SIGKILL only if needed, closes sockets/server, and resolves. Tests
  verify no Pi child remains. Remote finalization waits for durable terminal-event acknowledgement
  (bounded) before exiting; an unacknowledged final event exits nonzero and is later covered by the
  control-plane offline timeout.
- **Control-plane restart:** PostgreSQL retains runs/events/commands/results; operator replays and
  run list/detail work after restart. Runner reconnects register with the same `runId` and resume
  from the persisted high-water sequence.

## Phase 3 dashboard, companion extension, and artifacts

- Load `packages/pi-extension/src/index.ts` via `--extension` alongside the pinned Superpowers
  checkout for local/remote runs. Tools exposed inside Pi: `report_superpowers_phase` (ack-only),
  `request_superpowers_approval` (structured select/confirm/input/editor dialogs; never
  auto-approves; cancellation/timeout is non-approval), `report_verification` (agent-reported label),
  and `/superpowers-companion-status`. Context instructions are injected through Pi's `context` hook
  and survive compaction; no global Pi config is modified.
- The companion `tool_call` guard blocks `git clean/reset/checkout/restore/stash/merge/rebase`,
  destructive branch/worktree operations, `gh pr merge`, and (until an explicit approved finish
  request) `git push`/`gh pr create`. This is pattern-based defense-in-depth, not a shell sandbox;
  trusted workflow permissions remain the hard boundary.
- Workflow evidence sources are always explicit: `reported` (companion tool), `observed` (Pi event/
  command result/known write/read-only Git diff), `inferred` (artifact/checkbox/ledger parsing),
  `unknown` (no evidence). Phases (`brainstorming`, `design_review`, `planning`, `plan_review`,
  `execution`, `review`, `finishing`, `complete`, `blocked`, `unknown`) are never conflated with
  run/transport states (`ready`, `streaming`, `completed`, etc.). A plan/design document existing is
  never approval; approval requires an explicit tool/dialog outcome.
- Artifacts are read only from known locations (`docs/superpowers/specs`, `docs/superpowers/plans`,
  `.superpowers/sdd`) plus a synthetic in-memory Git diff view. Repo-relative paths reject `..`,
  absolute paths, backslashes, NUL, and symlink/symlink-parent escapes. Limits: 32 artifacts, 2 MiB
  collectible file size, 24,000 display characters per artifact, 4 MiB/24,000 chars Git diff, bounded
  Git status/diff commands (read-only, `shell:false`, timeout, output bounds). Oversized/binary/
  content-truncated/count-omitted states are surfaced in the API/UI. Content is best-effort redacted
  for known env secrets/token patterns and is stored only as bounded durable preview events.
- Diffs are derived only when the target directory itself is the Git repository root (never a parent
  repository), using explicit read-only `git status`/`git diff --no-ext-diff --no-textconv
  --find-renames`/`rev-parse` arguments. Never runs checkout/reset/clean/stash/restore/merge; never
  executes artifact content.
- Dashboard (`apps/web`) shows `RunHeader`, `PhaseStepper`, `ApprovalCard`, `FinishCard`,
  `ExecutionModeCard`, `ArtifactPanel`/`MarkdownArtifact`, `TaskBoard`, `ReviewTimeline`,
  `VerificationPanel`, `DiffPanel` plus preserved conversation/dialogs/composer/tool/result. All
  markdown/HTML artifacts render as text nodes only (no raw HTML, remote images disabled, links only
  for explicit `https://` URLs with `noopener noreferrer`), with truncation notices and narrow-screen
  stacking/keyboard-operable controls.
- Execution/finish decisions: inline `executing-plans` is baseline; subagent/task capability
  availability is observed only when such tools appear, otherwise reported honestly as unavailable.
  Finish options match the environment: detached CI never offers local merge; Push/PR is disabled
  unless explicitly enabled (`--allow-finish-publish` / `RUN_FINISH_PUBLISH_ENABLED=1` with
  least-privilege permissions). Explicit operator selection sends exactly one dialog response/prompt;
  cancel/timeout/disconnect sends nothing and never pushes/creates a PR/merge. Branch/commit/PR are
  shown only after explicit finish selection; parked/deferred findings remain visible.
- Projections and artifacts are persisted as normal durable `run_events` (validated by Relay limits);
  no control-plane schema migration is required. Projections can be rebuilt deterministically from
  durable events; conflicting reports retain conflicts and latest-wins status without rewriting
  history.

## Known limitations (Phase 2 and Phase 3)

- Temporary static shared operator/runner tokens are proof-of-concept only; no GitHub OAuth/OIDC,
  team authz, or per-run token issuance yet (Phase 4). Never expose publicly.
- Browser workflow dispatch through a GitHub App is out of scope (Phase 4); dispatch via GitHub UI/CLI
  `workflow_dispatch`.
- No automatic branch push/PR creation or auto-merge. Phase 3 provides explicit finish selection and
  a least-privilege opt-in publish switch; the trusted workflow remains `contents: read` and cannot
  itself publish. Full production OIDC/App permissions are Phase 4.
- Phase/status projections are model/event driven and best-effort: explicit reports can be absent or
  conflicting (shown as `unknown`/conflicts); checkboxes and SDD ledger lines are evidence, not proof;
  an unrelated successful command or existing plan document never proves approval or green tests.
- The companion extension relies on Pi's extension UI protocol and heuristic shell-command guards;
  it is not a shell sandbox or authorization boundary by itself. Trusted workflow permissions and
  control-plane auth remain the hard security boundaries.
- Baseline execution is inline `executing-plans`; no subagent or task-list companion is installed or
  pinned, and nested subagent transcripts are not surfaced (only aggregate observed capability).
- Artifact previews are bounded and redacted best-effort, stored inline as durable preview events
  (not a complete artifact/archive store). Files are discovered only in known Superpowers locations;
  arbitrary repository browsing is intentionally unavailable. Oversized/binary files are omitted
  from display with notices. Remote Markdown images are never loaded; artifact links are limited to
  explicit `https://` URLs.
- Projections/artifacts increase durable event volume; event size/page limits still apply. Very large
  runs remain bounded by RELAY/event limits and Phase 4 retention/archival work.
- Single control-plane instance and in-memory connection registry; no multi-region/HA deployment.
- Control plane stores bounded event payloads and artifact manifests; it does not store or serve
  artifact file contents (download from private Actions artifacts).
- No cross-run Pi session resume after the runner exits; the runner job/session is ephemeral.
- Redaction covers known env secret values and common token patterns only (best-effort, not a
  security boundary).
- macOS arm64 with local PostgreSQL was used for automated/local acceptance; Linux was not executed
  locally, and the private live GitHub Actions acceptance still requires a private TLS deployment and
  secrets. Other OSes are unverified.

## Live smoke (Phase 1, opt-in, paid model calls)

```bash
./scripts/prepare-superpowers.sh
pnpm live:smoke
```

This runs the real browser UI against real Pi + pinned Superpowers in a temporary copy of
`tests/fixtures/target-repo/` using the local Phase 1 bridge and writes evidence to
`.local/live-evidence.json` (+ screenshot `.local/live-evidence.png`). Override paths with
`LIVE_EVIDENCE_PATH`, `LIVE_SCREENSHOT_PATH`, or Pi executable with `PI_BIN`. Phase 2 live Actions
acceptance is documented in [verification/phase-2.md](verification/phase-2.md).
