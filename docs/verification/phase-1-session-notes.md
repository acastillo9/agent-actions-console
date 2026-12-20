# Phase 1 Session Notes — 2026-12-20

This note captures the implementation session and operator manual verification so Phase 2 starts from
the same context.

## Outcome

Phase 1 is complete and verified. The repository contains the loopback-only browser console,
versioned protocol, Pi RPC bridge, bounded replay buffer, React UI, fake-Pi fixtures, automated
tests, opt-in live smoke test, and documentation. Operator manual testing with both fake Pi and real
Pi + Superpowers completed successfully on 2026-12-20.

No Phase 2 product implementation has been started.

## Pinned versions used

- Node `22.23.1` (`.nvmrc`), pnpm `11.5.3`
- Pi CLI `1.10.0`
- Superpowers `7.1.0` at commit `522986dabe61efd8bee711a6ffe30df679cf6195`
- Real manual/live model: provider `opencode-go`, model `kimi-k3.1-pro` (Kimi K3.1 Pro), thinking
  level `high`, API style `openai-completions`, context window `1,048,576`. The bridge does not
  override Pi provider/model unless `--provider`/`--model` are passed; Pi's `~/.pi/agent/settings.json`
  defaults were used. Credentials were never read into or committed to the repo.

## Fixes made during verification

1. **Reconnect replay race (`8a742cd`)**  
   A reconnect while streaming could receive live broadcasts before its `resume` replay, producing
   duplicate sequences on the raw wire. The server now buffers live broadcasts for a new connection
   until its first `resume` finishes, replays in order, then flushes only newer buffered events. The
   integration test delays `resume` by 120 ms while events accumulate and asserts unique contiguous
   sequences starting at `cursor + 1`. Browser `EventSequencer` remains a second defense.
2. **Clear-queue control visibility (`4180f93`)**  
   The clear-queue checkbox was visually subtle in the dark UI. It is now a bordered pill with a
   larger accent checkbox, tooltip, and a badge showing the queued-message count.
3. **Stop semantics (`f992fe8`)**  
   Clicking Stop while the run was already settled produced no visible change. `Stop agent` and
   `Clear queued messages before stop` are now enabled only while status is `Agent streaming`, with
   explanatory tooltips. The Playwright e2e now queues real Steer + Follow-up messages, verifies the
   queue badge, clears the queue on Stop, and asserts `Agent stopped`, queue removal, and bridge still
   connected.

## Operator manual verification findings

- **Fake Pi console:**
  - `Hello` uses the default scenario: streamed reply + `bash` tool + settled, with no dialog.
  - `e2e greeting` triggers the confirm dialog (`Proceed with plan?`).
  - `dialog:confirm`, `dialog:select`, `dialog:input`, `dialog:editor`, `dialog:timeout` exercise
    each dialog shape.
  - `long ...` streams ticks until stopped; Steer/Follow-up require explicit selection; checking
    Clear queued messages before stop clears both queues and settles the agent.
  - Reloading while streaming restores history; very long tick streams can exceed the bounded replay
    buffer and show the expected `replay_gap` notice.
- **Real Pi + Superpowers console:**
  - Brainstorming prompt asked requirements questions and did not edit files.
  - Browser answer reached Pi; real `confirm` and `select` dialogs worked.
  - Steer before Follow-up produced ordered assistant output (`STEERED` then `FOLLOWED`).
  - Refresh during streaming restored history without duplicating prompts.
  - Clear queue + Stop agents during an active run (including a running `sleep` bash tool) cleared
    queued steering/follow-up messages, settled with `agent_settled { aborted: true }`, and kept the
    bridge/Pi usable; subsequent prompt returned `OK`.
  - Shutdown exited the Pi child with no orphan and no browser page errors.
- **Pi RPC observation:** an extension command prompt response (`/rpc-dialogs confirm`) waits until
  the extension command handler completes, i.e. until its dialog is answered. The bridge's separate
  dialog command lane plus regression test prevents deadlock.

## Manual target repository caveat

During manual testing the disposable target was copied to `.local/manual-real-target` inside this
repository's worktree. Because that copy had no `.git`, Pi/Superpowers git operations resolved to the
console repository and created branch `2026-12-20-command-line-greeting`. Demo greeting files remained
under the git-ignored `.local/manual-real-target/` and were not committed here.

Cleanup performed: `main` was fast-forwarded to include the latest fix commit (`f992fe8`). The
`2026-12-20-command-line-greeting` ref still points at the same commit and can be deleted once no
longer needed. For future manual runs, use a temporary directory outside this repo or run
`git init` inside the copy before starting Pi. `scripts/live-smoke.ts` already uses an OS temp
directory.

## Verification status after session fixes

All automated gates pass after the follow-up commits:

```text
pnpm lint              PASS
pnpm typecheck         PASS
pnpm test              PASS  (12 files, 75 tests)
pnpm build             PASS
pnpm test:integration  PASS  (5 tests)
pnpm --filter @agent-actions-console/web test:e2e  PASS  (1 test, expanded queue-clear coverage)
```

Operator confirmed the manual fake-Pi and real-Pi walkthroughs completed successfully.

## Phase 2 readiness

All Phase 1 exit criteria are met; ready to start Phase 2. Phase 2 will require environment/decision
inputs that are intentionally not part of Phase 1:

- private disposable GitHub repository and trusted workflow ref,
- private control-plane host with TLS and PostgreSQL,
- temporary operator/runner shared tokens stored in secrets (never URLs/logs/commits),
- model credentials supplied to the Actions runner via GitHub secrets,
- pinned runner provisioning of Node, pnpm, Pi `1.10.0`, and Superpowers `7.1.0`.
