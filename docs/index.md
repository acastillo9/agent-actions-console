---
layout: home
title: Agent Actions Console
titleTemplate: false
description: Supervise long-running Pi coding agents from the browser, locally or through trusted GitHub Actions workflows.
hero:
  name: Agent Actions Console
  text: Supervise coding agents without losing the thread.
  tagline: A browser console for long-running Pi agents — live prompts, durable history, Superpowers visibility, explicit approvals, and safe-boundary checkpoints.
  image:
    src: /logo.svg
    alt: Agent Actions Console
  actions:
    - theme: brand
      text: Get started
      link: /guide/introduction
    - theme: alt
      text: Quick start
      link: /guide/quick-start
    - theme: alt
      text: Protocol reference
      link: /reference/protocol
features:
  - icon: 🎛️
    title: Supervise live runs
    details: Watch streamed output and tool activity, answer dialogs, steer work, queue follow-ups, and stop the agent without losing the session.
  - icon: 🧭
    title: See the workflow
    details: Follow Superpowers phases, approvals, tasks, reviews, verification evidence, diffs, and finish decisions with their evidence source.
  - icon: 🛟
    title: Resume safely
    details: Capture an encrypted checkpoint only at an idle boundary, then resume in a fresh run with verified Git and session state.
  - icon: 🔐
    title: Production-minded security
    details: GitHub OAuth sessions, per-repository roles, OIDC runner identity, a least-privilege App, append-only audit, and encrypted artifacts.
  - icon: 🔁
    title: Reconnect without gaps
    details: Durable PostgreSQL history, monotonic sequences, idempotent commands, bounded replay, and resumable WebSocket subscriptions.
  - icon: 🧪
    title: Testable by default
    details: Fake Pi scenarios, disposable repositories, generated credentials, local GitHub fixtures, and no paid model calls in the automated gate.
---

<div class="aac-home-section">
  <p class="aac-eyebrow">Two ways to run</p>
  <h2>Start locally. Scale to trusted Actions runners.</h2>
  <p class="aac-section-lead">
    Both modes use the same console and protocol. Choose the loopback bridge for supervised local
    work, or the private control plane for browser-dispatched GitHub Actions runs with durable
    history and identity.
  </p>

  <div class="aac-mode-grid">
    <div class="aac-mode-card">
      <span class="aac-pill">Local loopback</span>
      <h3>Bridge on 127.0.0.1</h3>
      <p>
        Run Pi and Superpowers against a disposable repository on your machine. No database or
        GitHub setup is required. History is in memory and checkpoints are unavailable.
      </p>
      <a href="/guide/local-bridge">Run the local bridge →</a>
    </div>
    <div class="aac-mode-card">
      <span class="aac-pill">Remote control plane</span>
      <h3>Trusted GitHub Actions workflow</h3>
      <p>
        Dispatch the reviewed workflow through a least-privilege GitHub App, supervise an outbound
        runner, and keep durable history, roles, audit, and encrypted checkpoints.
      </p>
      <a href="/guide/remote-runs">Understand remote runs →</a>
    </div>
  </div>
</div>

<div class="aac-home-section">
  <p class="aac-eyebrow">Control loop</p>
  <h2>From objective to explicit outcome.</h2>
  <ol class="aac-flow">
    <li><strong>Dispatch</strong> Start a local run or request the fixed workflow for an allowlisted repository.</li>
    <li><strong>Supervise</strong> Follow messages and tools, answer blocking dialogs, and steer or queue follow-ups.</li>
    <li><strong>Decide</strong> Review evidence, approvals, diffs, and finish options instead of assuming success.</li>
    <li><strong>Finalize</strong> Complete, cancel, fail, or checkpoint at a safe boundary — never auto-merge.</li>
  </ol>

  <div class="aac-safety">
    <div class="aac-safety-mark">!</div>
    <div>
      <h3>Operate with a disposable repository and deliberate trust</h3>
      <p>
        Only allowlist trusted repositories and refs. Automated tests make no paid model calls, but
        real Pi runs can. Development tokens are for local fixtures only, redaction is best-effort,
        and nothing automatically pushes, creates a pull request, or merges. Read the
        <a href="/threat-model">threat model</a> before production use.
      </p>
    </div>
  </div>
</div>

<div class="aac-home-section">
  <p class="aac-eyebrow">Documentation map</p>
  <h2>Everything you need for the full lifecycle.</h2>
  <div class="aac-callout-grid">
    <div class="aac-callout">
      <strong>Operate the console</strong>
      <span>Prompts, steering, approvals, workflow evidence, results, and checkpoints. <a href="/console/">Open the console guide →</a></span>
    </div>
    <div class="aac-callout">
      <strong>Deploy and harden</strong>
      <span>Single-node Compose, GitHub OAuth/App/OIDC, TLS, backups, retention, and key rotation. <a href="/deployment/">Open deployment →</a></span>
    </div>
    <div class="aac-callout">
      <strong>Build against the protocol</strong>
      <span>Commands, events, relay frames, HTTP and WebSocket interfaces, roles, CLI, limits, and errors. <a href="/reference/">Open reference →</a></span>
    </div>
  </div>
</div>
