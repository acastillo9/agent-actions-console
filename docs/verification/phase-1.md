# Phase 1 Verification — Local Pi RPC Technical Spike

**Date:** 2026-12-20  
**Scope:** Phase 1 only (`pi-superpowers-actions-ui-phase-1.md`). No GitHub Actions, production auth,
persistence, or Phase 2+ implementation was added.

## Setup and pinned versions

| Item | Value used for acceptance |
|---|---|
| Platform | macOS arm64 (local developer machine) |
| Node.js | `v22.23.1` (`.nvmrc`; plan requires 22.19+; Vitest 5 excludes odd Node 25) |
| pnpm | `11.5.3` (via corepack, pinned as `packageManager`) |
| Pi CLI | `1.10.0` (`pi --version`; managed install at `~/.local/bin/pi`) |
| Superpowers | `7.1.0`, commit `522986dabe61efd8bee711a6ffe30df679cf6195` |
| Superpowers loading | `./scripts/prepare-superpowers.sh` clones to git-ignored `.local/checkouts/superpowers`; Pi loads it with temporary `--extension <path>` (no global Pi settings changes) |
| Model provider | `opencode-go`, model `kimi-k3.1-pro` (thinking level `high`) from Pi's local defaults; credentials were not inspected or committed |
| Follow-up session notes | [phase-1-session-notes.md](phase-1-session-notes.md) records manual verification findings and fixes |
| TypeScript | `5.9.3` |
| React / React DOM / Vite | `19.3.1` / `19.3.1` / `8.4.4` |
| Fastify / `@fastify/websocket` / `@fastify/static` | `5.12.10` / `11.3.8` / `11.0.0` |
| `ws` / Zod | `8.23.4` / `4.6.7` |
| Vitest / Playwright / ESLint | `5.1.2` / `1.66.1` / `9.39.5` |
| TypeScript ESLint | `8.76.0` |

All package versions are exact (no ranges) in `package.json` / workspace package manifests and locked
in `pnpm-lock.yaml`. `pi list` after the live run reported `No packages installed.` and the global
`~/.pi/agent/settings.json` still had only model/provider/changelog keys, confirming the temporary
package mechanism did not mutate global configuration.

## Automated verification gate

Run from the repository root with Node `v22.23.1` and pnpm `11.5.3` on 2026-12-20. All commands ran
without paid model calls.

| Command | Result | Summary |
|---|---|---|
| `pnpm lint` | PASS | ESLint flat config, 0 errors/warnings |
| `pnpm typecheck` | PASS | Protocol + bridge builds/typecheck, web `tsc --noEmit`, tests `tsc --noEmit` |
| `pnpm test` | PASS | 12 test files, **75 tests passed** (2.07s) |
| `pnpm build` | PASS | `tsc -b` packages; Vite build 123 modules (`apps/web/dist`) |
| `pnpm test:integration` | PASS | 1 file, **5 tests passed** (1.53s) |
| `pnpm --filter @agent-actions-console/web test:e2e` | PASS | Rebuild + Playwright: 1 test passed (2.6s) |

### Coverage against Phase 1 tasks/tests

- **Task 1 workspace/baseline:** workspace scripts (`dev`, `build`, `lint`, `typecheck`, `test`,
  `test:integration`, `test:e2e`, `live:smoke`); disposable `tests/fixtures/target-repo/` with
  `node --test` passing (`greeting.test.mjs`); `.gitignore` excludes deps, builds, sessions, logs,
  secrets, local checkouts, test artifacts; pinned checkout script does not mutate global Pi config.
- **Task 2 contracts/framing:** `packages/protocol/test/schemas.test.ts` (all commands/events, limits,
  unknown/oversized commands, protocol version, dialog response union); `jsonl.test.ts` covers
  arbitrary byte splits, one-byte-at-a-time multibyte UTF-8, U+2028/U+2029 inside strings, escaped vs
  raw embedded newlines, CRLF, malformed/non-object/UTF-8 recovery, oversized record discard,
  truncated trailing record, strict LF encoder escaping; `pi-client.test.ts` covers out-of-order
  responses, duplicate IDs/response records, unknown IDs, malformed records, stderr separation.
- **Task 3 Pi lifecycle:** `process.ts`/`client.ts`/`session.ts` with `tests/fixtures/fake-pi.ts`;
  tests verify exact argv/cwd without shell interpolation (`spawn` uses `shell: false`, fixed argv),
  prompt acknowledgement is not completion, retry across `agent_end` stays streaming until
  `agent_settled`, abort/settled and session reuse, child exit rejects pending calls, startup failure
  surfaced, graceful stdin-EOF shutdown and SIGTERM/SIGKILL escalation with no orphan PID.
- **Task 4 bridge/replay:** `tests/integration/bridge.test.ts` (5 tests) verifies multiple clients,
  cursor replay with contiguous sequences/no duplicates, prompt/command deduplication, duplicate and
  late dialog responses, wrong response shape, dialog timeout expiry, disconnect while Pi continues
  streaming, reconnect replay, steer/follow-up/clear-queue/abort ordering, bounded replay gap,
  large stdout draining with no subscriber, structured errors without closing the socket, loopback
  URL, clean shutdown/no orphan, dialogs resolved while a prompt response waits on them, and
  provider errors/retries/compaction/malformed records/unexpected child exit surfaced through the
  bridge.
- **Task 5 browser console:** reducer tests cover delta → block/message authoritative replacement,
  replay idempotence and stable IDs, retry, tool lifecycle, every dialog shape/cancellation/resolution,
  fire-and-forget UI methods, command acks/errors, diagnostics, settlement, replay gap reset;
  `sequence.test.ts` covers out-of-order/dedupe/baseline reset; component tests cover every dialog
  response/cancel, composer required streaming choice, and text-only render safety (no injected DOM);
  Playwright e2e covers prompt → stream → tool → real-looking confirm dialog → answer → settled,
  refresh during streaming without duplicate prompts, explicit steer selection, abort, and shutdown.
- **Task 6 real verification:** `tests/fixtures/extensions/rpc-dialogs.ts` exercises real Pi
  `select`/`confirm`/`input`/`editor` dialogs; `scripts/live-smoke.ts` is the documented opt-in live
  browser smoke test; this document records setup, commands, results, limitations and pinned
  versions.

## Live acceptance evidence (real Pi + Superpowers through the browser)

Command: `./scripts/prepare-superpowers.sh && pnpm live:smoke`  
Run window: `2026-12-20T18:45:44Z` – `2026-12-20T18:47:08Z`  
Transport: loopback bridge on `http://127.0.0.1:<ephemeral>`; target was a temporary copy of the
disposable fixture repo. Evidence JSON (sanitized, no transcripts/credentials/local paths) is committed
at [phase-1-live-evidence.json](phase-1-live-evidence.json); full local evidence and screenshot remain
git-ignored under `.local/live-evidence.*`.

| Live step | Result | Assertions |
|---|---|---|
| Open browser and start real Pi | PASS (411ms) | Browser connected over `127.0.0.1`; Pi `get_state` ready; PID captured |
| Superpowers brainstorming prompt | PASS (24.3s) | Submitted the required prompt; assistant asked requirements questions; target repo file hashes unchanged (no implementation) |
| Answer through browser | PASS (14.0s) | User message visible; Pi response referenced the new answer (single script, positional name, `world`, `console.log`, existing export); target repo still unchanged |
| Real `confirm` and `select` dialogs | PASS (207ms) | `/rpc-dialogs confirm` answered Yes → notification `rpc-dialogs: confirm=true`; `/rpc-dialogs select` answered Hi → `rpc-dialogs: select=Hi` |
| Steer + queued follow-up ordering | PASS (18.1s) | During a real `sleep 8` bash tool run, sent Steer then Follow-up through the browser; subsequent assistant output was `STEERED` then `FOLLOWED` |
| Refresh during streaming | PASS (123ms) | Page reload reconnected, replayed prior brainstorming history and the active prompt, stayed streaming, long prompt appeared exactly once (no duplicate) |
| Abort active run | PASS (24.9s total incl. post-abort reply) | Stop with clear-queue → Agent stopped, bridge still Connected, Pi PID alive, target repo unchanged; new prompt `Reply with exactly: OK` returned `OK` on the same session |
| Shutdown | PASS (210ms) | Browser disconnected; server closed; captured Pi PID no longer exists; no page errors |

## Manual operator verification (2026-12-20)

The operator independently completed both the fake-Pi walkthrough and the real Pi + Superpowers
walkthrough in the browser after the fixes below. Real sessions used Pi defaults: provider
`opencode-go`, model `kimi-k3.1-pro`, thinking level `high` (confirmed in Pi `get_state` and session
`model_change`/`thinking_level_change` entries; credentials not recorded).

Follow-up fixes made and verified during this session:

- Server buffers live broadcasts until a connection's first `resume` completes so reconnect streams
  have no duplicate or out-of-order sequences (`8a742cd`, strengthened integration test).
- Clear-queue checkbox restyled and augmented with a queued-count badge (`4180f93`).
- Stop agent and clear-queue controls disabled unless status is `Agent streaming`; e2e now queues
  real Steer/Follow-up messages and verifies clear-queue + Stop (`f992fe8`).
- Manual target repo caveat documented below and in `docs/operations.md`: copy the disposable target
  outside this git worktree (or `git init` inside it) because Pi/Superpowers git operations otherwise
  resolve to the console repo.

All automated gates were re-run after these changes: lint/typecheck pass, 75 unit tests pass, build
passes, 5 integration tests pass, Playwright e2e passes. Full session context is in
[phase-1-session-notes.md](phase-1-session-notes.md).

## Behavior observed differing from / refining docs

- **Pi extension command prompt response waits for the handler.** Direct local observation against Pi
  1.10.0: sending `prompt` `/rpc-dialogs confirm` emitted the extension UI confirm request, and the
  `prompt` response (`disposition: "handled"`) arrived only after `extension_ui_response` was sent
  (~203ms in the direct probe). A single serialized command queue would deadlock dialog responses
  behind that prompt. The bridge therefore serializes session mutations separately from
  `dialog_response` (plus read-only `ping`/`resume`) and has a regression integration test
  (`does not deadlock dialog responses behind a prompt whose response waits on the dialog`).
- **Extension UI `notify` is fire-and-forget.** Pi emits it as `extension_ui_request`, but no response
  is expected/sent; the browser shows it in Notifications while dialog methods remain answerable.
- **Superpowers temporary-package loading works without global mutation.** Passing the pinned local
  checkout directory to `--extension` loaded the bootstrap extension and all skills (Pi
  `get_commands` listed `skill:brainstorming`, `skill:writing-plans`, etc.); global `pi list` remained
  empty and settings were unchanged.
- **Tool/runtime versions:** local Node 25.4.0 satisfies neither Vitest 5's engine range nor the
  tested LTS line, so acceptance used `.nvmrc` Node 22.23.1. Pi 1.10.0 RPC event and response shapes
  otherwise matched the bundled `rpc.md` / `json.md` / `rpc-extension-ui.md` documentation.

## Phase 1 exit criteria

| Criterion | Evidence |
|---|---|
| Browser traffic passes only through validated bridge contracts | Zod validation before action, byte/text limits, structured errors, raw JSON/unknown/oversized tests; browser only sends `BrowserCommand` via `ConsoleSocket` |
| Conversation, tools, dialogs, steering, follow-up, abort, replay pass against fake Pi | `pnpm test` (75), `pnpm test:integration` (5), Playwright e2e; all pass |
| Real Superpowers brainstorming interaction succeeds through browser | Live smoke steps 1–3 (and full scenario 1–8) passed with real Pi 1.10.0 + Superpowers 7.1.0 |
| No shell interpolation, raw HTML injection, non-loopback listener | Fixed argv + `shell: false` + exact argv/cwd tests; text-only rendering + render-safety tests + lint rule against `dangerouslySetInnerHTML`/`innerHTML`; config rejects all hosts except `127.0.0.1` and live URL verified loopback |
| Setup, architecture, limitations, verification evidence committed | `README.md`, `docs/architecture.md`, `docs/operations.md`, this document, sanitized live evidence JSON |
| Actions blockers resolved or assigned to Phase 2 | Listed below as explicit Phase 2 assignments |

## Limitations and Phase 2 blockers

Phase 1 limits (not regressions): single Pi session per bridge; in-memory bounded replay only (bridge
restart loses history); no cross-run session resume; no auth/multi-user; no structured Superpowers
phase/artifact/approval detection; best-effort pattern/env redaction only; macOS arm64 verified.

Assigned to Phase 2 (Actions connectivity):

- Trusted `workflow_dispatch` workflow and pinned runner image/Node/pnpm/Pi/Superpowers versions.
- Outbound WSS runner-to-control-plane relay with authentication and no inbound runner access.
- Control-plane hosting, temporary shared-token auth (not public), and durable persistence/event
  replay (PostgreSQL) with recovery semantics.
- Provider/CI credential mechanism (secrets never persisted or logged).
- Ephemeral target repository handling, runner lifecycle/shutdown, and clean cancellation.
- Durable run registry/runId stability across reconnects and cold control-plane restarts.

## Reproduce

```bash
nvm use
pnpm install
pnpm --filter @agent-actions-console/web exec playwright install chromium
pnpm lint && pnpm typecheck && pnpm test && pnpm build && pnpm test:integration
pnpm --filter @agent-actions-console/web test:e2e
./scripts/prepare-superpowers.sh && pnpm live:smoke   # opt-in, paid model calls
```
