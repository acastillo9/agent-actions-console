# AAC-17 Recovery Hardening Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Resolve all three review findings on the saved verified-PR branch and verify it for host publication.

**Architecture:** Patch the saved branch directly, preserving AAC-17's independent approval and update-only behavior. Use one lock order, restart-safe read-only claims and a bounded Jira batch, not extra infrastructure.

**Tech Stack:** Node 22.23.1, pnpm 11.5.3, PostgreSQL, TypeScript, Vitest, Playwright, Git.

**Spec:** `docs/superpowers/specs/2027-01-02-aac-17-recovery-design.md`

## Global Constraints

- `feature/aac-pr-feedback-loop` only. Keep history and all Git guards intact. No fetch, merge, rebase, cherry-pick or changes to main, workflows, credentials, dependency pins or host settings. No manual push or merge of a PR.
- Keep opt-in, two CI rounds, independent one-shot approval, exact-head non-force updates and no objective replay. Only local fakes, disposable Git and temporary test databases. `cp/` below means `apps/control-plane/src/`.

## Review Focus

- Concurrent candidate and bound approval/upload must serialize, not deadlock (1–2).
- Crash during final recovery, including an already over-limit counter, must not strand work (1–2).
- Missing, rewound or advanced remote must not authorize another write (1–2).
- Slow Jira mutations must leave two production pool slots usable without losing the ownership fence (1–2).
- Ordinary publication and checkpoint behavior must not change; iteration resumes must not inherit publication rights (2–3).

---

### Task 1: Reproduce against the saved implementation

- [ ] Confirm clean branch, pins and local tools. Run `pnpm install --frozen-lockfile`; require exit 0 and unchanged dependency files. Check local PostgreSQL and Chromium availability.
- [ ] In `apps/control-plane/test/publication.test.ts` cover `locks child run before request` with a second PostgreSQL client and `NOWAIT`/blocking evidence. Assert the run is locked before request acquisition for approval, upload, pre-push and receipt, and a competing candidate cannot replace approved work in progress.
- [ ] Add `recovers an interrupted read-only iteration` at and above the write ceiling with expired leases: `expect(pushes).toBe(0)`, `expect(creates).toBe(0)`, stable write count, one linked receipt only at the approved head, otherwise terminal failure. Exercise interruption again and repeat drain.
- [ ] In `tests/integration/jira-lifecycle.test.ts`, hold independent fake Jira writes with concurrency ten; `expect(inFlight).toBeLessThanOrEqual(8)`, two unrelated pool clients can query before release, and the remainder drains. Retain stale-owner tests.
- [ ] Run `pnpm exec vitest run apps/control-plane/test/publication.test.ts` and `pnpm exec vitest run --config vitest.integration.config.ts tests/integration/jira-lifecycle.test.ts` with focused filters for the new cases. Confirm the expected failures. Reuse the six regression cases already committed at `5d8b67a`.

### Task 2: Fix the three findings directly

- [ ] In `cp/publication/{repository,service}.ts`, centralize a run-first lock before combined request/approval operations, including preflight and receipt persistence. Preserve existing policy checks and provisional stop behavior. Keep `claimNext` short and request-only. Re-run the lock regression and commit the fix.
- [ ] Distinguish read-only child recovery at claim time. Allow expired leases to be reclaimed even above the ceiling without incrementing the write count. Recheck authority and verify only the exact approved head and same PR. Fail closed on mismatch or exhausted pre-write work. Prevent a second write, concurrent same-worker claims, or unbounded retries after a failed inspection. Keep the no-late-receipt rule. Run `pnpm exec vitest run apps/control-plane/test/publication.test.ts` and commit when green.
- [ ] In `cp/jira/sync.ts`, bound `claimDue` before acquiring leases to the configured concurrency and pool capacity minus two. Preserve owner/version/lease checks through each mutation. Run `pnpm exec vitest run --config vitest.integration.config.ts tests/integration/jira-lifecycle.test.ts` and commit when green.

### Task 3: Verify the complete branch and obtain a finish decision

- [ ] Register all four AAC-17 plan/spec routes in `docs/.vitepress/config.ts`. In `playwright.docs.config.ts`, `playwright.docs-dev.config.ts` and `apps/web/playwright.config.ts` use `launchOptions.executablePath` for `/usr/bin/chromium` only with explicit local opt-in. Preserve normal defaults. Check docs preview, dev and browser suites and commit by path.
- [ ] Run in order: `pnpm lint`, `pnpm typecheck`, `pnpm test`, `pnpm build`, `pnpm docs:test`, `pnpm test:integration`, `pnpm --filter @agent-actions-console/web test:e2e`. Record actual outcomes, investigate failures, fix in-scope regressions test-first and repeat the gate on the final candidate. Don't suppress tests or alter safety policy.
- [ ] Independently review the resulting branch against both designs and the three findings. Resolve blockers and re-verify changed paths. Check clean worktree, saved ancestry, candidate diff, hook mode and unchanged protected files. Disclose upstream overlap for a maintainer.
- [ ] Only with all requirements passing, request a fresh structured finish decision bound to the exact commit. The fixed publisher alone may push and create/reuse the PR. Report only independently verified publication evidence.