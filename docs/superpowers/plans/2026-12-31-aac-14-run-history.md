# AAC-14 Run History Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Cut persisted streaming event bytes by at least 75% and load an authorized run in one request with replay-identical state.

**Architecture:** Throttle before sequencing. Store a current projection and lossless one-hop history, compact obsolete previews in place, and share one reducer between a bounded read transaction and the live browser.

**Tech Stack:** Node 22.23.1, pnpm 11.5.3, TypeScript, PostgreSQL, Fastify, React, Vitest, Playwright.

**Spec:** `docs/superpowers/specs/2026-12-31-aac-14-run-history-design.md`

## Global Constraints

Work only on `feature/aac-event-compaction-snapshot`. Preserve v1, contiguous positive sequences, original retry hashes, central redaction, all final and policy evidence, existing auth, limits and retention. No new dependencies, external services, live calls or publication. Use the repository setup for local fixtures. For each task run the listed command before and after implementation, report both, and commit only named changes after the checks pass.

## Review Focus

- Escaped controls, multibyte characters and secrets crossing the tail boundary must remain safe.
- Legacy full rows, older writers and reads starting mid-page must yield the right projection.
- Interleaved calls and retries after finalization must not change other calls, runs or hashes.
- Checkpoint-only tails, empty history and writes between HTTP and WS must agree on the cursor.
- Slow or stale requests, terminal refresh, corrupt snapshots and permission denials must not replay stale data or issue spurious fetches.

### Task 1: Bounded tool emission

- [ ] In `packages/runner-bridge/test/tool-updates.test.ts` drive `LocalRun` with a controlled clock: `expect(ids).toEqual(['a','b','a'])` at 0/499/500 ms, `expect(Buffer.byteLength(JSON.stringify(preview))).toBeLessThanOrEqual(1024)`, safe redacted suffix, contiguous sequences, reused IDs, unchanged `tool_end`, and burst bytes at most 25% of legacy.
- [ ] Run `pnpm exec vitest run packages/runner-bridge/test/tool-updates.test.ts` (red: unbounded updates).
- [ ] In `packages/protocol/src/schemas.ts` set the preview budget; in `packages/runner-bridge/src/redact.ts` add `redactToolPreview(value: unknown, env: NodeJS.ProcessEnv): string`. In `src/run.ts` apply a bounded per-ID leading throttle (500 ms), clear on end/exit, no delayed sends.
- [ ] Repeat the command (green); commit `feat: throttle and bound redacted tool previews`.

### Task 2: Shared reducer

- [ ] In `apps/web/src/state/run.test.ts` assert `expect(tool.updates).toEqual([latest])`, checkpoint cursor advancement and `expect(JSON.stringify(restored.getSnapshot())).toBe(JSON.stringify(replayed.getSnapshot()))` after restore, duplicate and new tail.
- [ ] Run `pnpm exec vitest run apps/web/src/state` (red: history grows and checkpoint cursor stalls).
- [ ] Move `apps/web/src/state/run.ts` to `packages/protocol/src/run-ui.ts`, export via `src/index.ts` and keep a web re-export. Add `RunStore.hydrate(state: RunUiState): void` to replace and notify once; store zero or one update and commit checkpoint envelopes.
- [ ] Repeat (green); commit `refactor: share replay and snapshot state reduction`.

### Task 3: Durable compaction

- [ ] In `apps/control-plane/test/{db,config}.test.ts` exercise migration 10/backfill, old writes, defaults and switch, one-hop patches, duplicate and changed projections, page boundaries, isolated interleaved and over-budget updates, final evidence and original-hash retry/conflict. Assert `expect(replayed).toEqual(originalProjections)` and only superseded previews become null.
- [ ] Run `pnpm exec vitest run apps/control-plane/test/db.test.ts apps/control-plane/test/config.test.ts` (red: missing migration/compaction).
- [ ] In `apps/control-plane/src/db/migrations.ts` add latest JSONB, base sequence, partial indexes, a one-hop expanded read view and transactional projection insert trigger with backfill. In `config.ts`/`server.ts` pass `RUN_PROJECTION_COMPACTION_ENABLED` (default `!production`) to `EventsRepository(pool, compactProjections)`; document the switch in `deploy/env.production.example`.
- [ ] In `events/repository.ts` choose a same-run full anchor and store only changed top-level keys when worthwhile. Expand for all history/duplicate reads; use the latest column for current evidence. Keep large projection data out of routine `runs/repository.ts` reads. Under the append lock on new `run_finalized`, compact within the newest 4,096 updates, preserving the newest per call, retry hashes and accurate compact sizes.
- [ ] Repeat (green); commit `feat: compact durable previews and workflow projections`.

### Task 4: Consistent protected snapshot

- [ ] In `apps/control-plane/test/server.test.ts` test authentication, empty, missing, multi-batch, redacted, oversized and gapped runs, and overlap on resume. Assert `expect(state.lastSequence).toBe(atSequence)` and exact serialized replay parity.
- [ ] Run `pnpm exec vitest run apps/control-plane/test/server.test.ts` (red: no snapshot route).
- [ ] Add `apps/control-plane/src/events/snapshot.ts` with `reduceRunSnapshot(client: PoolClient, runId: string, atSequence: number): Promise<RunUiState>` consuming ordered batches, checking contiguous sequences and limiting work to 100,000 events and 32 MiB decoded. Cap the JSON response at 16 MiB. Return explicit 413 for excess or an unavailable error for gaps, never partial data.
- [ ] In `server.ts` reuse the viewer guard and safe detail construction. Read run, metadata and history in one read-only repeatable-read transaction after authorization, passing the client through `publication/service.ts` as needed. Return `{run,state,atSequence}` with no-store. In `relay/operator-socket.ts` discard buffered events covered by the accepted cursor.
- [ ] Repeat (green); commit `feat: serve authorized run snapshots at a consistent cursor`.

### Task 5: Single-request browser hydration

- [ ] In `apps/web/src/api/runs.test.ts` and `apps/web/src/pages/RunDetail.test.tsx` assert `expect(initialCursor).toBe(atSequence)`, one request including terminal runs, bounded fallback, stale load cancellation, no fallback for 401/403, and continued polling/live refresh.
- [ ] Run `pnpm exec vitest run apps/web/src/api apps/web/src/pages/RunDetail.test.tsx` (red: initial detail and history requests).
- [ ] In `apps/web/src/api/runs.ts` add `getRunSnapshot(id: string): Promise<RunSnapshot>` validating run identity, shape and matching cursors. In `pages/RunDetail.tsx` hydrate before connecting, fall back to validated paginated history only when needed, poll after hydration and refresh for live finalization only. Reuse `ConsoleSocket` sequencing.
- [ ] Repeat (green); commit `feat: hydrate run detail from one snapshot request`.

### Task 6: Cross-layer proof and release checks

- [ ] In `tests/integration/control-plane.test.ts` compare actual live event `pg_column_size` and `size_bytes` sums against the same run with the original cumulative chunks (`expect(compact * 4).toBeLessThanOrEqual(legacy)` for both). Compare serialized snapshot plus WS tail to full replay, including final evidence. Extend `tests/integration/security.test.ts` for repository denial and `apps/web/e2e/control-plane.spec.ts` for one initial snapshot without history fetches.
- [ ] After `pnpm build:packages`, run `pnpm exec vitest run --config vitest.integration.config.ts tests/integration/control-plane.test.ts tests/integration/security.test.ts` (red: missing streaming fixture).
- [ ] In `tests/fixtures/fake-pi.ts` emit a cumulative stream in 80-character chunks with the exact full result at `tool_end`. Repeat the integration command (green).
- [ ] Update `docs/{architecture,operations,threat-model}.md` and `docs/reference/{events,http-api}.md` with storage, rollback, auth, limits and fallback. Commit `test: prove streaming savings and snapshot replay parity` including docs.
- [ ] Review the whole diff independently. Run `pnpm lint`, `pnpm typecheck`, `pnpm test`, `pnpm build`, `pnpm docs:test`, `pnpm test:integration`, `pnpm --filter @agent-actions-console/web test:e2e` in order (all must exit 0). Recheck the committed candidate and request the explicit hosted finish decision. Never push or create a PR directly.
