import { existsSync, readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = resolve(process.cwd());
const verifyPath = resolve(ROOT, ".github/workflows/verify.yml");
const ciPath = resolve(ROOT, ".github/workflows/ci.yml");
const deployWorkflowPath = resolve(ROOT, ".github/workflows/deploy.yml");
const deployScriptPath = resolve(ROOT, "scripts/ops/deploy.sh");
const triggerScriptPath = resolve(ROOT, "scripts/ops/deploy-trigger.sh");
const verifyBackupScriptPath = resolve(ROOT, "scripts/ops/verify-backup.sh");

const verifyWorkflow = readFileSync(verifyPath, "utf8");
const ciWorkflow = readFileSync(ciPath, "utf8");
const deployWorkflow = readFileSync(deployWorkflowPath, "utf8");
const deployScript = readFileSync(deployScriptPath, "utf8");
const triggerScript = readFileSync(triggerScriptPath, "utf8");
const verifyBackupScript = readFileSync(verifyBackupScriptPath, "utf8");

function assertNoRunScriptInterpolation(workflowContent: string): void {
  const lines = workflowContent.split("\n");
  let runBlockIndent: number | null = null;
  for (const line of lines) {
    const indent = line.length - line.trimStart().length;
    const trimmed = line.trim();
    if (runBlockIndent !== null) {
      if (trimmed.length === 0) continue;
      if (indent <= runBlockIndent) {
        runBlockIndent = null;
      } else {
        expect(trimmed).not.toMatch(/\$\{\{\s*(inputs|secrets)\./);
        continue;
      }
    }
    if (/^run:\s*[|>]/.test(trimmed)) {
      runBlockIndent = indent;
      continue;
    }
    if (trimmed.startsWith("run:")) {
      expect(trimmed).not.toMatch(/\$\{\{\s*(inputs|secrets)\./);
    }
  }
}

function assertActionsPinnedToCommit(workflowContent: string): void {
  const uses = [...workflowContent.matchAll(/uses:\s*(\S+)/g)].map((match) => match[1] ?? "");
  expect(uses.length).toBeGreaterThan(0);
  for (const use of uses) {
    if (use.startsWith("./.github/workflows/")) {
      continue;
    }
    expect(use).toMatch(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+@[0-9a-f]{40}$/);
  }
}

describe("CI and production deploy workflows", () => {
  it("keeps verify and CI strictly read-only, scopes packages:write solely to deploy build-image, and pins all actions", () => {
    for (const content of [verifyWorkflow, ciWorkflow]) {
      expect(content).toMatch(/permissions:\s*\n\s+contents:\s+read/);
      expect(content).not.toMatch(/\bwrite\b/);
    }

    // deploy.yml keeps top-level read-only permissions and grants only packages: write
    // inside the post-verify build-image job for GHCR publishing.
    expect(deployWorkflow).toMatch(/^permissions:\s*\n\s+contents:\s+read$/m);
    const writeMatches = [...deployWorkflow.matchAll(/\b([a-z-]+):\s+write\b/g)].map(
      (match) => match[1],
    );
    expect(writeMatches).toEqual(["packages"]);

    for (const content of [verifyWorkflow, ciWorkflow, deployWorkflow]) {
      expect(content).not.toMatch(/pull_request_target/);
      expect(content).not.toMatch(/curl\s+.*\|\s*(ba)?sh/);
      expect(content).not.toMatch(/set -x/);
      assertActionsPinnedToCommit(content);
      assertNoRunScriptInterpolation(content);
    }
  });

  it("runs the full verification gate with pinned PostgreSQL 18.7, Node, and pnpm", () => {
    expect(verifyWorkflow).toMatch(/^on:\s*\n\s+workflow_call:/m);
    expect(verifyWorkflow).toContain("image: postgres:18.7");
    expect(verifyWorkflow).toContain("postgresql-client-18");
    expect(verifyWorkflow).toContain("node-version-file: .nvmrc");
    expect(verifyWorkflow).toContain("version: 11.5.3");
    expect(verifyWorkflow).toContain("pnpm install --frozen-lockfile");
    expect(verifyWorkflow).toContain("pnpm lint");
    expect(verifyWorkflow).toContain("pnpm typecheck");
    expect(verifyWorkflow).toContain("pnpm test");
    expect(verifyWorkflow).toContain("pnpm build");
    expect(verifyWorkflow).toContain("pnpm test:integration");
    expect(verifyWorkflow).toContain("pnpm docs:test");
    expect(verifyWorkflow).toContain("pnpm --filter @agent-actions-console/web test:e2e");
    // Automated CI must never invoke paid live smoke scripts.
    expect(verifyWorkflow).not.toMatch(/live:smoke|live:phase3|PI_AUTH_JSON/);
  });

  it("isolates PR CI from production secrets and gates main deploys behind verification, GHCR image build, and production environment", () => {
    expect(ciWorkflow).toMatch(/^on:\s*\n\s+pull_request:/m);
    expect(ciWorkflow).not.toContain("environment:");
    expect(ciWorkflow).not.toMatch(/DEPLOY_SSH_KEY|secrets\./);

    expect(deployWorkflow).toMatch(/^on:\s*\n\s+push:\s*\n\s+branches:\s*\n\s+-\s+main/m);
    expect(deployWorkflow).toMatch(
      /concurrency:\s*\n\s+group:\s+deploy-production\s*\n\s+cancel-in-progress:\s+false/,
    );
    expect(deployWorkflow).toContain("uses: ./.github/workflows/verify.yml");
    expect(deployWorkflow).toContain(
      "ghcr.io/acastillo9/agent-actions-console-control-plane:sha-${{ github.sha }}",
    );
    expect(deployWorkflow).toContain("org.opencontainers.image.revision=${{ github.sha }}");
    expect(deployWorkflow).toContain("needs: [changes, verify, build-image]");
    expect(deployWorkflow).toMatch(/environment:\s*\n\s+name:\s+production/);
    expect(deployWorkflow).toContain("StrictHostKeyChecking=yes");
    expect(deployWorkflow).toContain("IdentitiesOnly=yes");
    expect(deployWorkflow).toContain("UserKnownHostsFile=");
    expect(deployWorkflow).not.toMatch(/StrictHostKeyChecking=no|UserKnownHostsFile=\/dev\/null/);
    expect(deployWorkflow).not.toMatch(/\becho\b[^\n]*DEPLOY_SSH_KEY/);
  });

  it("keeps host deploy script and forced-command SSH wrapper executable, safe, and scoped to control-plane", () => {
    expect(existsSync(deployScriptPath)).toBe(true);
    expect(existsSync(triggerScriptPath)).toBe(true);
    expect(statSync(deployScriptPath).mode & 0o111).not.toBe(0);
    expect(statSync(triggerScriptPath).mode & 0o111).not.toBe(0);

    expect(deployScript.startsWith("#!/usr/bin/env bash\nset -euo pipefail")).toBe(true);
    expect(triggerScript.startsWith("#!/usr/bin/env bash\nset -euo pipefail")).toBe(true);

    // Must never start base Compose Caddy or run an unqualified docker compose up.
    const deployCodeLines = deployScript
      .split("\n")
      .filter((line) => !line.trimStart().startsWith("#"))
      .join("\n");
    expect(deployCodeLines).not.toMatch(/\bdocker compose\s+up\b/);
    expect(deployCodeLines).not.toMatch(/\bup\b[^\n]*\bcaddy\b/);
    expect(deployScript).toContain("org.opencontainers.image.revision");
    expect(deployScript).toContain('ac_docker_compose build --build-arg "VCS_REF=${target_sha}" control-plane');
    expect(deployScript).toContain("ac_docker_compose up -d --no-deps --no-build --force-recreate control-plane");
    expect(deployScript).toContain("docker image prune -f");
    expect(deployScript).toContain('docker builder prune -f --keep-storage="${BUILDER_CACHE_KEEP_STORAGE}"');
    expect(deployScript).toContain("install-user-units.sh");
    expect(deployScript).toContain("docker-compose.proxy.yml");
    expect(deployScript).toContain("agent-actions-console-backup.service");
    expect(deployScript).toContain("/api/runs");

    // Forced-command wrapper must strictly validate SSH_ORIGINAL_COMMAND and origin/main ancestry.
    const triggerCodeLines = triggerScript
      .split("\n")
      .filter((line) => !line.trimStart().startsWith("#"))
      .join("\n");
    expect(triggerCodeLines).toContain("SSH_ORIGINAL_COMMAND");
    expect(triggerCodeLines).toContain("merge-base --is-ancestor");
    expect(triggerCodeLines).toContain("origin/main");
    expect(triggerCodeLines).not.toMatch(/\beval\b|\bsh -c\b|\bbash -c\b/);

    // Avoid pipefail + grep -q SIGPIPE failures when tar archives have multiple entries.
    expect(verifyBackupScript).not.toMatch(/tar\s+-tzf[^\n]*\|\s*grep\s+[^\n]*-q/);
  });
});
