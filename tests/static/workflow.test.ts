import { chmodSync, existsSync, readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = resolve(process.cwd());
const workflowPath = resolve(ROOT, ".github/workflows/superpowers-agent.yml");
const installScriptPath = resolve(ROOT, "scripts/ci/install-agent-resources.sh");
const workflow = readFileSync(workflowPath, "utf8");
const installScript = readFileSync(installScriptPath, "utf8");

describe("trusted GitHub Actions workflow and installer", () => {
  it("uses only workflow_dispatch with read permissions and a sub-six-hour timeout", () => {
    expect(workflow).toMatch(/^on:\s*\n\s+workflow_dispatch:/m);
    expect(workflow).not.toMatch(/pull_request_target|^\s+pull_request:|^\s+push:/m);
    expect(workflow).toMatch(/permissions:\s*\n\s+contents:\s+read/);
    expect(workflow).toMatch(/id-token:\s+write/);
    expect(workflow.replace(/id-token:\s*write/g, "")).not.toMatch(/\bwrite\b/);
    const timeoutMatch = /timeout-minutes:\s*(\d+)/.exec(workflow);
    expect(timeoutMatch).not.toBeNull();
    const timeout = Number(timeoutMatch?.[1]);
    expect(timeout).toBeGreaterThan(0);
    expect(timeout).toBeLessThan(360);
    expect(workflow).toMatch(/retention-days:\s*7/);
  });

  it("pins every action to an immutable commit and uses lockfile installs", () => {
    const uses = [...workflow.matchAll(/uses:\s*(\S+)/g)].map((match) => match[1]);
    expect(uses.length).toBeGreaterThanOrEqual(4);
    for (const use of uses) {
      expect(use).toMatch(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+@[0-9a-f]{40}$/);
    }
    expect(workflow).toContain("EXPECTED_REMOTE=\"https://github.com/${GITHUB_REPOSITORY}\"");
    expect(workflow).toContain("repository: ${{ github.repository }}");
    expect(workflow).toContain("node-version-file: .agent-runner/.nvmrc");
    expect(workflow).toContain("version: 11.5.3");
    expect(workflow).toContain("pnpm install --frozen-lockfile");
    expect(workflow).not.toContain("--no-session");
    expect(workflow).not.toMatch(/curl\s+.*\|\s*(ba)?sh/);
    expect(workflow).not.toMatch(/npm\s+install\s+-g/);
  });

  it("starts the verified console target's private test database inside the namespace", () => {
    const start = workflow.indexOf("- name: Select PostgreSQL tools for sandboxed console tests");
    const credentials = workflow.indexOf("- name: Start remote Pi bridge");
    expect(start).toBeGreaterThan(workflow.indexOf("Target repository identity did not match"));
    expect(start).toBeLessThan(credentials);
    const setup = workflow.slice(start, credentials);
    expect(setup).toContain("if: inputs.target_repository_id == github.repository_id");
    expect(setup).toMatch(/SANDBOX_PG_BIN=.*>> "\$GITHUB_ENV"/);
    expect(setup).not.toMatch(/\btarget\/|secrets\.|POSTGRES_PASSWORD|PGPASSWORD/);
    expect(workflow).not.toMatch(/pg_ctl|TEST_DATABASE_URL/);
    const guest = readFileSync(resolve(ROOT, "packages/runner-bridge/src/sandbox/guest.ts"), "utf8");
    expect(guest).toContain('"--auth-local=peer", "--auth-host=reject"');
    expect(guest).toContain("-h '' -k");
    expect(guest).toContain("SELECT 1");
    expect(guest).toContain("process.env.TEST_DATABASE_URL = url");
  });

  it("requires the Linux canary before secrets and only supplies provider credentials to the sandbox host", () => {
    const install = "bash scripts/ci/prepare-runner-sandbox.sh";
    const canary = "node --test tests/static/sandbox-canary.mjs";
    const verify = readFileSync(resolve(ROOT, ".github/workflows/verify.yml"), "utf8");
    for (const source of [verify, workflow]) {
      expect(source.indexOf(install)).toBeGreaterThan(0);
      expect(source.indexOf(canary)).toBeGreaterThan(source.indexOf(install));
      expect(source).not.toMatch(/continue-on-error: true|sandbox-canary\.mjs\s*\|\|/);
    }
    const bridge = workflow.indexOf("- name: Start remote Pi bridge");
    expect(bridge).toBeGreaterThan(workflow.indexOf(canary));
    expect(workflow.match(/secrets\.PI_AUTH_JSON/g)).toHaveLength(1);
    expect(workflow.slice(0, bridge)).not.toContain("PI_AUTH_JSON");
    expect(workflow.slice(bridge)).toContain("PI_AUTH_JSON: ${{ secrets.PI_AUTH_JSON }}");
    expect(workflow.slice(bridge)).toContain("SANDBOX_REGISTRY_HOSTS: ${{ vars.SANDBOX_REGISTRY_HOSTS }}");
    expect(workflow).toMatch(/exec node [^\n]+dist\/cli\.js" --remote --sandbox /);
    expect(workflow).not.toMatch(/auth\.json|PI_CODING_AGENT_DIR|(?:printf|echo).*\$\{?PI_AUTH_JSON/);
    const prepare = readFileSync(resolve(ROOT, "scripts/ci/prepare-runner-sandbox.sh"), "utf8");
    expect(prepare).toContain("bubblewrap openssl");
    expect(prepare).not.toMatch(/sysctl -w|chmod [^\n]*[+4]s|\|\| true/);
  });

  it("validates dispatch inputs and never interpolates them or secrets into shell scripts", () => {
    expect(workflow).toMatch(/target_ref:/);
    expect(workflow).toMatch(/objective:/);
    expect(workflow).toMatch(/model:/);
    expect(workflow).toMatch(/thinking_level:/);
    expect(workflow).toMatch(/execution_mode:/);
    expect(workflow).toMatch(/start_mode:/);
    expect(workflow).toMatch(/supervision_policy:/);
    expect(workflow).toMatch(/RUN_START_MODE/);
    expect(workflow).toMatch(/RUN_SUPERVISION_POLICY/);
    expect(workflow).toMatch(/RUN_THINKING_LEVEL/);
    expect(workflow).toMatch(/allowedStartModes/);
    expect(workflow).toMatch(/allowedPolicies/);
    expect(workflow).toMatch(/allowedThinkingLevels/);
    expect(workflow).toMatch(/control_plane_run_id:/);
    expect(workflow).toMatch(/resume_from_run_id:/);
    expect(workflow).toMatch(/inactivity_timeout_ms:/);
    expect(workflow).not.toMatch(/command:|bridge_args:|install_script:|shell:/);
    expect(workflow).toMatch(/allowedModels/);
    expect(workflow).toMatch(/allowedModes/);
    // Per-run concurrency: unique validated control_plane_run_id or github.run_id fallback.
    expect(workflow).toMatch(/concurrency:\s*\n(?:\s*#.*\n)*\s*group:\s*superpowers-agent-\$\{\{\s*inputs\.control_plane_run_id\s*!=\s*''\s*&&\s*inputs\.control_plane_run_id\s*\|\|\s*github\.run_id\s*\}\}/);
    expect(workflow).toMatch(/cancel-in-progress:\s*false/);
    expect(workflow).not.toMatch(/group:\s*superpowers-agent-\$\{\{\s*github\.ref_name\s*\}\}/);
    // User input/secret expressions must never be interpolated into run scripts.
    const lines = workflow.split("\n");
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
    expect(workflow).not.toMatch(/\becho\b[^\n]*\$\{?PI_AUTH_JSON/);
    expect(workflow).not.toMatch(/set -x/);
    expect(workflow).not.toContain("CONTROL_PLANE_RUNNER_TOKEN");
    expect(workflow).not.toMatch(/secrets\.CONTROL_PLANE_RUNNER_TOKEN/);
    expect(workflow).toMatch(/CONTROL_PLANE_OIDC_AUDIENCE:\s*\$\{\{\s*vars\.CONTROL_PLANE_OIDC_AUDIENCE\s*\}\}/);
    expect(workflow).toMatch(/ACTIONS_ID_TOKEN_REQUEST_URL/);
    expect(workflow).toMatch(/RUN_CONTROL_PLANE_RUN_ID/);
    expect(workflow).toMatch(/RUN_WORKFLOW_REF/);
    expect(workflow).toMatch(/RUN_WORKFLOW_SHA/);
  });

  it("offers and validates every production model in the dispatch workflow", () => {
    const example = readFileSync(resolve(ROOT, "deploy/env.production.example"), "utf8");
    const models = /^ALLOWED_MODELS=(.+)$/m.exec(example)?.[1]?.split(",") ?? [];
    expect(models).toContain("github-copilot/gpt-6.3-astra");

    const choices = workflow.slice(
      workflow.indexOf("      model:"),
      workflow.indexOf("      thinking_level:"),
    );
    const validator = workflow.slice(
      workflow.indexOf("const allowedModels ="),
      workflow.indexOf("const allowedThinkingLevels ="),
    );
    for (const model of models) {
      expect(choices).toContain(`- ${model}\n`);
      expect(validator).toContain(`"${model}"`);
    }
  });

  it("uses a pinned fail-fast installer and uploads only bounded artifacts", () => {
    expect(existsSync(installScriptPath)).toBe(true);
    expect(statSync(installScriptPath).mode & 0o111).not.toBe(0);
    expect(installScript.startsWith("#!/usr/bin/env bash\nset -euo pipefail")).toBe(true);
    expect(installScript).toContain('PI_VERSION="1.12.0"');
    expect(workflow).toContain("RUN_PI_VERSION: 1.12.0");
    expect(installScript).toContain('PI_SUBAGENTS_VERSION="0.91.0"');
    expect(installScript).toContain('"pi-subagents": "${PI_SUBAGENTS_VERSION}"');
    expect(installScript).toContain(
      'if [ "${ACTUAL_PI_SUBAGENTS_VERSION}" != "${PI_SUBAGENTS_VERSION}" ]; then',
    );
    expect(installScript).toContain('SUPERPOWERS_VERSION="7.1.0"');
    expect(installScript).toContain(
      'SUPERPOWERS_COMMIT="522986dabe61efd8bee711a6ffe30df679cf6195"',
    );
    expect(installScript).toContain('git -C "${SUPERPOWERS_DIR}" fetch --quiet --depth 1 origin "${SUPERPOWERS_COMMIT}"');
    expect(installScript).toContain('ACTUAL_COMMIT="$(git -C "${SUPERPOWERS_DIR}" rev-parse HEAD)"');
    expect(installScript).toContain('if [ "${ACTUAL_COMMIT}" != "${SUPERPOWERS_COMMIT}" ]; then');
    expect(installScript).not.toMatch(/npm\s+install\s+-g/);
    expect(installScript).not.toMatch(/\bmain\b.*git|git.*\bmain\b/);
    expect(installScript).not.toMatch(/latest/);

    expect(workflow).toMatch(/bash scripts\/ci\/install-agent-resources\.sh/);
    expect(workflow).toMatch(/path:\s*\$\{\{\s*runner\.temp\s*\}\}\/runner-artifacts/);
    expect(workflow).not.toMatch(/path:\s*\$\{\{\s*github\.workspace\s*\}\}/);
    expect(workflow).toMatch(/if-no-files-found:\s*ignore/);
    // The runner context is unavailable in job-level env; only step-level env may use it.
    const jobHeader = workflow.slice(workflow.indexOf("jobs:"), workflow.indexOf("    steps:"));
    expect(jobHeader).not.toMatch(/\brunner\./);
    expect(workflow).toMatch(/AGENT_RESOURCES_DIR:\s*\$\{\{\s*runner\.temp\s*\}\}\/agent-resources/);
    expect(workflow).toMatch(/RUN_ARTIFACT_DIR:\s*\$\{\{\s*runner\.temp\s*\}\}\/runner-artifacts/);
    // Phase 2 never pushes or opens PRs automatically.
    expect(workflow).not.toMatch(/git\s+push|gh\s+pr\s+create|pulls/);
    expect(workflow).toContain(
      '--extension "${COMPANION_EXTENSION}"',
    );
    expect(workflow).toContain(
      'COMPANION_EXTENSION="${GITHUB_WORKSPACE}/.agent-runner/packages/pi-extension/src/index.ts"',
    );
    expect(workflow).toContain(
      'SUBAGENTS_DIR="${AGENT_RESOURCES_DIR}/pi/node_modules/pi-subagents"',
    );
    expect(installScript).toContain('PNPM_VERSION="11.5.3"');
    expect(installScript).toContain('"pnpm": "${PNPM_VERSION}"');
    expect(workflow).not.toContain('export PATH="${PI_BIN_DIR}:${PATH}"');
    expect(workflow).toContain('if [ "${RUN_EXECUTION_MODE:-inline}" = "subagent" ]; then');
    expect(workflow).toContain('--extension "${SUBAGENTS_DIR}" --execution-mode subagent');
    expect(workflow).toContain("path: .agent-runner");
    expect(workflow).toContain("path: target");
    expect(workflow).toContain("--checkout-grant");
    expect(workflow).toContain("token: ${{ steps.checkout_grant.outputs.token }}");
    expect(workflow).toContain("persist-credentials: false");
    expect(workflow).toContain("--cwd \"${TARGET_DIR}\"");
    expect(workflow).toContain("--run-sha \"$RESOLVED_TARGET_SHA\"");
    expect(workflow).toContain("deepseek-v4.1-flash");
    expect(workflow).toContain("opencode-go/kimi-k3.1-pro");
    expect(workflow).toContain("opencode-go/deepseek-v4.1-flash");
    expect(workflow).toContain("github-copilot/gemini-4-neon");
    expect(workflow).toContain("--thinking");
    expect(workflow).toContain("target_repository_id:");
    expect(workflow).toContain("Request one-time target checkout grant");
    // The workflow holds no checkout App key; the control plane brokers the
    // scoped token and does not place it in the Pi bridge job environment.
    expect(workflow).not.toMatch(/TARGET_CHECKOUT_APP|CHECKOUT_APP_PRIVATE_KEY/);
    const bridgeStep = workflow.slice(
      workflow.indexOf("- name: Start remote Pi bridge"),
      workflow.indexOf("- name: Upload bounded redacted run artifacts"),
    );
    expect(bridgeStep).not.toMatch(/\btoken:\s*\$\{\{/);
    expect(bridgeStep).not.toContain("TARGET_CHECKOUT_TOKEN");
    expect(bridgeStep).not.toContain("CHECKOUT_NONCE");
    expect(bridgeStep).not.toContain("RUN_CHECKOUT_NONCE");
    expect(workflow).toMatch(/RUN_CHECKOUT_NONCE:\s*\$\{\{\s*inputs\.checkout_nonce\s*\}\}/);
    expect(workflow).toMatch(/RUN_REPOSITORY_OWNER:\s*\$\{\{\s*inputs\.target_repository_owner\s*\}\}/);
    expect(workflow).toMatch(/RUN_REPOSITORY_ID:\s*\$\{\{\s*inputs\.target_repository_id\s*\}\}/);
    // Finish publishing stays disabled by default in the trusted read-only workflow.
    expect(workflow).not.toContain("--allow-finish-publish");
    expect(workflow).not.toContain("RUN_FINISH_PUBLISH_ENABLED");
    // Plan 2: the agent job stays read-only; only the separate fixed publisher writes.
    expect(workflow).not.toMatch(/contents:\s*write/);
    expect(workflow).not.toMatch(/pull-requests:\s*write/);
    expect(workflow).not.toMatch(/\bGH_TOKEN\b|PUBLISHER_APP|GITHUB_PUBLISHER|PUBLISHING_ENABLED/);
    expect(workflow).not.toMatch(/secrets\.GITHUB_PUBLISHER|secrets\.GH_TOKEN/);
  });
});

// Ensure fixture script stays executable on checkout platforms that preserve mode.
void chmodSync;
