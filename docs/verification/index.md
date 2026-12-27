---
title: Verification Evidence
description: Phase 1–5 acceptance reports, test coverage, drills, and known verification limits.
outline: deep
---

# Verification evidence

The Phase 1–5 reports record implementation and acceptance evidence for the project. They are
historical evidence and reproduction notes, **not** guarantees for your deployment. Repeat the
relevant checks against your own environment and credentials.

| Phase | Scope | Report |
|---|---|---|
| Phase 1 | Local loopback Pi RPC bridge, process adapter, replay, dialogs, live browser acceptance. | [Phase 1 verification](/verification/phase-1) |
| Phase 2 | PostgreSQL control plane, outbound runner relay, GitHub Actions connectivity, durable history. | [Phase 2 verification](/verification/phase-2) |
| Phase 3 | Superpowers workflow projections, companion extension, dashboard, artifacts, reviews, verification, finish controls. | [Phase 3 verification](/verification/phase-3) |
| Phase 4 | Production hardening, GitHub OAuth/OIDC/App, roles, audit, redaction, metrics, retention, encrypted artifacts, checkpoint/resume. | [Phase 4 verification](/verification/phase-4) |
| Plan 1 | Automatic factory bootstrap, durable orchestration/approval state, `factory_v1` completion gates, authorized verification exception. | [Factory bootstrap verification](/verification/factory-bootstrap) |
| Plan 2 | Candidate-bound one-shot approval, fixed separate Publisher App, encrypted committed bundle upload, recoverable push/PR creation, independent GitHub verification, verified receipts. | [Secure publication verification](/verification/secure-publication) |
| Plan 3 | Signed Jira Cloud ingress, authenticated current-issue policy, durable work-item identity/dedupe, capacity-aware dispatch queue/scheduler, Ready withdrawal, bounded JQL reconciliation, per-run workflow concurrency. | [Jira intake verification](/verification/jira-intake) |
| Plan 4 | Transactional Jira lifecycle outbox, durable state-to-Jira mapping, safe transitions/comments with markers/idempotency, retry/dead-letter/admin retry, loop/withdrawal conflict policy, dry-run/staged rollout, console sync visibility, verified-PR-only In Review. | [Jira lifecycle sync verification](/verification/jira-software-factory) |
| Readiness Phase 1 | Runner/control-plane final-outcome mismatch reproduction, authoritative accepted-outcome acknowledgment, duplicate/reconnect idempotency, negative factory/publication policy proofs, artifact/exit consistency. | [Terminal outcome consistency](/verification/terminal-outcome-consistency) |
| Readiness Phase 1 runtime fixes | Hosted publication runtime prerequisites: `git` in the control-plane image and bounded runner-session refresh/retry on HTTP 401 for long human-in-the-loop runs. | [Publication runtime fixes](/verification/publication-runtime-fixes) |
| Readiness Phase 5 | Production operations: single monitored backup/retention schedules, verified paired generations, encrypted off-host copy support (owner-deferred local-only interim), content-free monitoring/alerts (owner-deferred external channel), disposable restore/artifact-decryption/key-rotation drill, RPO/RTO, runbooks, and accepted limits. | [Phase 5 production operations](/verification/phase-5) |

## What the automated suites demonstrate

- Protocol validation, limits, and error behavior against strict schemas.
- Bridge and remote-runner behavior against executable fake Pi scenarios and disposable repos.
- Production fail-closed configuration and OIDC/OAuth/App security against generated keys and a
  local fake GitHub API.
- Real Fastify/WebSocket and PostgreSQL integration for streaming, dialogs, replay, completion,
  cancellation, redaction, workflow projections, authorization, dispatch, retention, and resume.
- Backup/restore and artifact key-rotation drills in disposable environments.
- Dashboard rendering safety and end-to-end browser flows.
- Trusted workflow static security checks (agent job read-only; no publisher credentials).
- Hosted publication candidate/approval/upload/publisher/PR recovery/conflict/redaction/
  finalization and end-to-end fake-Pi/PostgreSQL/fake-GitHub integration coverage.
- Jira lifecycle outbox/triggers, durable mapping, safe marker-deduplicated transitions/comments,
  retries/Retry-After/dead-letter/admin retry, loop opposition, dry-run/staged rollout, restart
  recovery, verified-PR-only In Review, Jira-linked UI/OAuth roles, and secret/content scans.
- Documentation build, navigation, search, Mermaid rendering, and responsive behavior.

## Live evidence and reproducibility

Each phase report includes environment versions, commands, coverage mapping, live acceptance notes
where applicable, known limitations, and reproduction steps. Live checks use real Pi and may make
paid model calls; they are opt-in and never part of the automated gate.

Phase 4's report records a disposable production deployment acceptance using temporary GitHub
credentials and a temporary tunnel. Those resources were removed afterward. Real deployments must
repeat deployment acceptance with their own persistent credentials.

## Limits of the evidence

- Automated tests do not call paid models; model quality and provider behavior are outside the
  deterministic gate.
- Redaction is tested with canaries and patterns but is not complete secret detection.
- The reference production stack was validated on Linux containers via macOS arm64/Colima; other
  operating systems and topologies require independent validation.
- Single-node deployment has no HA/failover drill.
- Workflow phase/verification projections are evidence-aware but remain best-effort model/event
  driven.
- Cross-run resume applies only at safe `agent_settled` boundaries; in-flight state is never
  restored.

For current behavior and operational procedures, use the [guide](/guide/introduction),
[reference](/reference/), [operations runbook](/operations), and [threat model](/threat-model).
