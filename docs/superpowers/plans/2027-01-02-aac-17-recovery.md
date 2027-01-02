# AAC-17 Recovery Hardening Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Resolve all three review findings on the saved verified-PR branch and verify it for host publication.

**Architecture:** Integrate the approved local upstream fix once, preserving AAC-17's independent approval and stricter update-only behavior. Use one lock order, restart-safe read-only claims and a bounded Jira batch, not extra infrastructure.

**Tech Stack:** Node 22.23.1, pnpm 11.5.3, PostgreSQL, TypeScript, Vitest, Playwright, Git.

**Spec:** `docs/superpowers/specs/2027-01-02-aac-17-recovery-design.md`

## Global Constraints

- `feature/aac-pr-feedback-loop` only. Integrate local `d6ae0811a7e2f37215909398ef5d2de4c1b1e2e3` without rewriting saved history. No fetch, changes to main, workflows, credentials, dependency pins or host settings. No manual push or merge of a PR.
- Keep opt-in, two CI rounds, independent one-shot approval, exact-head non-force updates and no objective replay. Only local fakes, disposable Git and temporary test databases. `cp/` below means `apps/control-plane/src/`.

## Review Focus

- Concurrent candidate and bound approval/upload must serialize, not deadlock (1–2).
- Crash during final recovery, including an already over-limit counter, must not strand work (1–2).
- Missing, rewound or advanced remote must not authorize another write (1–2).
- Slow Jira mutations must leave two production pool slots usable without losing the ownership fence (1–2).
- Ordinary checkpoint publication must retain its target; iteration resumes must not inherit publication rights (2).

---

### Task 1: Reproduce against the saved implementation

- [ ] Confirm clean branch, pins and local tools. Run `pnpm install --frozen-lockfile`; require exit 0 and unchanged dependency files. Check local PostgreSQL and Chromium availability.
- [ ] In `apps/control-plane/test/publication.test.ts` cover `locks child run before request` with a second PostgreSQL client and `NOWAIT`/blocking evidence. Assert the run is locked before request acquisition for approval, upload, pre-push and receipt, and a competing candidate cannot replace approved work in progress.
- [ ] Add `recovers an interrupted read-only iteration` at and above the write ceiling with expired leases: `expect(pushes).toBe(0)`, `expect(creates).toBe(0)`, stable write count, one linked receipt only at the approved head, otherwise terminal failure. Exercise interruption again and repeat drain.
- [ ] In `tests/integration/jira-lifecycle.test.ts`, hold independent fake Jira writes with concurrency ten; `expect(inFlight).toBeLessThanOrEqual(8)`, two unrelated pool clients can query before release, and the remainder drains. Retain stale-owner tests.
- [ ] Run `pnpm exec vitest run apps/control-plane/test/publication.test.ts` and `pnpm exec vitest run --config vitest.integration.config.ts tests/integration/jira-lifecycle.test.ts` with focused filters for the new cases. Confirm the expected failures; commit only regression tests before local integration.

### Task 2: Integrate the reviewed fix without losing AAC-17 protections

- [ ] Start `git merge --no-ff --no-commit d6ae0811a7e2f37215909398ef5d2de4c1b1e2e3` on the feature branch. Review all overlaps, including clean automatic resolutions. Preserve upstream tests.
- [ ] In `cp/publication/{repository,service,publisher}.ts`, apply run → request → approval lock ordering to every combined path. Adopt `PublicationClaim {record, mode}` and short request-only `claimNext` leases. Keep unique owners, state/hash checks, bounded failure disposition and in-process exclusion. Reclaim uncertain follow-ups read-only without incrementing write attempts. Verify only the existing exact PR; never create or push during reconciliation. Preserve initial publication recovery and the no-late-receipt rule for failed children.
- [ ] In `cp/jira/{sync,outbox}.ts`, bound `claimDue` before acquiring leases to the configured limit and pool headroom; preserve owner/version/lease checks through each mutation. Re-run both focused suites and require green.
- [ ] Reconcile `cp/{dispatch,orchestration}/service.ts`, runner registration/capture, shared protocol, companion context, web status and checkpoint UI, and docs. Test ordinary versus iteration resume: full factory gates, `skipped_resume`, no inherited update authority, no policy selected by untrusted input. Run focused publication/resume and UI tests. Review staged paths, require no conflict markers, and commit the local integration.

### Task 3: Verify the complete branch and obtain a finish decision

- [ ] Run in order: `pnpm lint`, `pnpm typecheck`, `pnpm test`, `pnpm build`, `pnpm docs:test`, `pnpm test:integration`, `pnpm --filter @agent-actions-console/web test:e2e`. Record actual outcomes, investigate failures, fix in-scope regressions test-first and repeat the gate on the final candidate. Don't suppress tests or alter safety policy.
- [ ] Independently review the resulting branch against both designs and the three findings. Resolve blockers and re-verify changed paths. Check clean worktree, ancestry, candidate diff, hook mode and unchanged protected files.
- [ ] Only with all requirements passing, request a fresh structured finish decision bound to the exact commit. The fixed publisher alone may push and create/reuse the PR. Report only independently verified publication evidence.