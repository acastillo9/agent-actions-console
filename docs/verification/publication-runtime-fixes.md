---
title: Publication Runtime Fixes — Production Readiness Phase 1 Follow-up
description: Control-plane git runtime dependency and runner session refresh on HTTP 401 for hosted publication candidate/bundle/checkpoint requests after the 15-minute session TTL.
outline: deep
---

# Publication runtime fixes — Phase 1 follow-up

**Date:** 2026-12-24  
**Base release:** `e6f5abad54344c68f9fc915cdd9e4355193dbbdc`  
**Scope:** Local source/tests/docs only. No deployment, paid model calls, Jira enablement, or
GitHub/Jira mutations occurred for this fix; the VPC fix is redeployed in the following Phase 2
step.

## Reproduced production acceptance failures

The Phase 3 hosted-publication acceptance runs exposed three deterministic runtime defects:

1. **Control-plane image missing `git`**
   - After explicit candidate-bound approval and encrypted bundle upload, the fixed publisher
     failed all 5 attempts with `internal_error: Publisher temporary Git repository setup failed:
     git exited ENOENT` because `node:22.23.1-bookworm-slim` does not include `git`.
   - `docker exec ... sh -c 'command -v git'` returned no binary; the Dockerfile never installed it.
2. **Runner HTTP session token expires after 15 minutes with no refresh path**
   - `RUNNER_SESSION_TTL_MS=900000`; a human-in-the-loop run registered at 14:29:58 UTC and its
     session expired at 14:44:58 UTC. A cleanup/retry finish request at 14:49:54 UTC captured a
     clean candidate but `runnerFetch`/`RemoteClient` did not recover from the server's
     `401 UNAUTHORIZED`; the failure was only logged in runner output, no publication request row
     appeared, and operator push approvals were correctly denied with `PUBLICATION_UNAVAILABLE`.
   - The same path protects publication candidate/bundle/failure and checkpoint HTTP routes, so
     any run longer than the session TTL could lose checkpoint/publication HTTP access.
3. **Publisher askpass helper written to `noexec` `/tmp`**
   - After the `git` image fix, approval and encrypted bundle upload succeeded, but the publisher
     failed `base_unavailable` fetching the approved base commit. The composer mounts `/tmp` as
     `tmpfs (rw,nosuid,nodev,noexec)`; `FixedPublisher` wrote `askpass.sh` inside its temp dir and
     Git failed with `fatal: cannot exec '.../askpass.sh': Permission denied` on HTTPS fetch.
   - A temporary VPC diagnostic using the installed Publisher App confirmed API/repo permissions
     and an installation token were correct, then reproduced the askpass exec denial.
4. **Transient proxy 502 during runner reconnect treated as fatal**
   - During the controlled control-plane redeploy, the live runner attempted to reconnect through
     the console ingress while the new container was starting and received HTTP `502` on the
     WebSocket upgrade. `RemoteClient` treated every non-401 handshake failure as fatal, so it
     stopped reconnecting and left the old live Pi process without a runner connection.
   - Fix: WebSocket upgrade responses `408`, `429`, and `5xx` now retry with the existing bounded
     reconnect backoff instead of failing the runner; auth `401` behavior (one OIDC refresh) and
     fatal 4xx behavior remain fail-closed.

## Implemented fixes

- **`Dockerfile`**: installs `git` (and `ca-certificates`) via apt before corepack/dependency
  installation and removes apt lists; runtime remains non-root, read-only roots, cap-drop/all, and
  no new privileges. The fixed publisher can create isolated temporary Git repositories inside the
  control-plane container.
- **`Dockerfile` + `apps/control-plane/scripts/publisher-askpass.sh`**: adds a static executable
  askpass helper under `/app`, chmod `0755` in the image, so HTTPS Git prompts read
  `AAC_PUBLISHER_TOKEN` from child env and never depend on executing files from `noexec` `/tmp`.
- **`apps/control-plane/src/publication/publisher.ts`**: `createTempContext` uses the baked
  `publisher-askpass.sh` path for HTTPS remotes instead of writing an executable askpass script in
  the temporary directory.
- **`packages/runner-bridge/src/remote/client.ts`**: `RemoteClient.refreshSessionToken(timeoutMs)`
  closes the active socket, forces a fresh auth-provider handshake (`authRetry`), waits for the
  next `runner_registered.sessionToken`, shares one bounded refresh across concurrent callers,
  rejects on stop/fatal/timeout, and keeps token rotation in memory only. Transient WebSocket
  handshake HTTP `408`/`429`/`5xx` responses (for example Caddy `502` while the control plane is
  restarting) retry with bounded reconnect backoff instead of terminating the runner and
  stranding the live Pi process.
- **`packages/runner-bridge/src/remote/runner.ts`**: `runnerFetch` sends the current session token;
  on HTTP `401` it reuses a token already rotated by another request or calls
  `refreshSessionToken` once, retries exactly once with the rotated token, and otherwise fails with
  the bounded HTTP status/error. This covers publication candidate/bundle/failure and checkpoint
  upload/download calls.

## Tests added

- `packages/runner-bridge/test/remote/client.test.ts`: forced-auth session refresh,
  rotated token adoption, concurrent refresh sharing, bounded auth-provider call count, and
  transient 502 handshake retry without fatal stop during a controlled restart.
- `packages/runner-bridge/test/remote/runner-session-refresh.test.ts`: expired-session HTTP `401`
  on `/api/runner/publication/candidates` triggers one reconnect/rotation and one retry with the
  new token, preserving the request body.
- `apps/control-plane/test/publisher-askpass.test.ts`: baked askpass helper is executable, answers
  username/password prompts from `AAC_PUBLISHER_TOKEN`, and contains no embedded GitHub token.
- `tests/static/dockerfile.test.ts`: static Dockerfile check requires `git` install and executable
  askpass helper setup.

## Release gate (Node 22.23.1, pnpm 11.5.3, PostgreSQL 18.7)

Commands run in the Phase 1 gate order (after the `git`/runner-session fixes, then repeated after
the `/tmp noexec` askpass fix):

- `pnpm lint` — **passed**
- `pnpm typecheck` — **passed**
- `pnpm test` — **passed** (final run: 72 files, 350 passed, 1 skipped; 351 total). Note: one
  earlier intermediate full-suite run hit a load-sensitive flake in the unrelated
  `apps/control-plane/test/orchestration.test.ts` bootstrap timing check; that file passed
  focused (9/9) and both subsequent full-suite runs passed.
- `pnpm build` — **passed**
- `pnpm docs:test` — **passed** (VitePress build; 7 documentation preview browser tests + 1
  dev-server regression test)
- `pnpm test:integration` — **passed** (11 files, 47 tests)
- `pnpm --filter @agent-actions-console/web test:e2e` — **passed** (5 Playwright specs)
- `pnpm audit --prod` — **passed** (no known vulnerabilities)

Container verification for the Dockerfile fixes:

- Built the image locally (`docker build -t aac-phase1-runtime-fix-check .` and after the
  askpass fix `aac-phase1-askpass-fix-check`) and ran:
  `docker run --rm --read-only --tmpfs /tmp --cap-drop ALL --security-opt
  no-new-privileges:true --user aac --entrypoint sh <image> -c 'git --version && git init -q
  /tmp/publisher-git-check ...'`
- Result: `git version 2.39.5`, `GIT_PUBLISHER_TEMP_OK`; image config `User=aac`,
  `Cmd=["node","apps/control-plane/dist/cli.js"]`.
- Final askpass image check confirmed
  `/app/apps/control-plane/scripts/publisher-askpass.sh` is mode `0755`, executable by `aac`,
  answers username/password prompts only from `AAC_PUBLISHER_TOKEN` (test env),
  `ASKPASS_IN_IMAGE_OK`, while production `/tmp` remains `rw,nosuid,nodev,noexec`.

## Residual notes

- The refresh path is bounded to one forced auth reconnect and one HTTP retry per request; if
  auth refresh fails, the request fails visibly with HTTP 401/session refresh context rather than
  silently stranding the candidate.
- Runner-session TTL remains 15 minutes by default; long human-in-the-loop runs now rotate their
  session token through a fresh OIDC/session handshake for HTTP operations without weakening
  short-lived-token policy.
- Existing production deployment acceptance evidence for the VPC release and subsequent Phase 3
  rerun is recorded in
  `docs/verification/production-readiness-phase-2-vpc-release.md` and
  `docs/verification/production-readiness-phase-3-hosted-publication.md` (Phase 4 cutover in
  `production-readiness-phase-4-jira-rollout.md`; operations in `phase-5.md`).
