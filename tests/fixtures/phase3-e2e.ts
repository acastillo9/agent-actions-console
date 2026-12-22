/**
 * Playwright fixture for Phase 3: real PostgreSQL control plane on
 * 127.0.0.1:4319 plus one outbound remote runner with fake Pi and the
 * Phase 3 workflow scenario in a disposable Git target repository.
 */
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  ControlPlaneServer,
  createControlPlaneConfig,
  createPool,
  runMigrations,
} from "../../apps/control-plane/src/index.js";
import {
  RemoteRunner,
  createBridgeConfig,
  createRemoteConfig,
} from "../../packages/runner-bridge/src/index.js";

const ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const PORT = 4319;
const ADMIN_DATABASE_URL =
  process.env.E2E_ADMIN_DATABASE_URL ??
  process.env.TEST_DATABASE_URL ??
  "postgres://127.0.0.1:5432/postgres";
export const PHASE3_OPERATOR_TOKEN = "phase3-e2e-operator-token-0123456789abcdef";
export const PHASE3_RUNNER_TOKEN = "phase3-e2e-runner-token-0123456789abcdefghij";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  });
}

async function main(): Promise<void> {
  const admin = createPool({ connectionString: ADMIN_DATABASE_URL, ssl: false });
  const databaseName = `aac_e2e_p3_${randomUUID().replace(/-/g, "").slice(0, 14)}`;
  await admin.query(`CREATE DATABASE "${databaseName}"`);
  const databaseUrl = new URL(ADMIN_DATABASE_URL);
  databaseUrl.pathname = `/${databaseName}`;
  const pool = createPool({ connectionString: databaseUrl.toString(), ssl: false });
  await runMigrations(pool);

  const tempDir = mkdtempSync(join(tmpdir(), "aac-e2e-p3-"));
  const targetDir = join(tempDir, "target");
  cpSync(join(ROOT, "tests/fixtures/target-repo"), targetDir, { recursive: true });
  git(targetDir, ["init", "--quiet", "--initial-branch=main"]);
  git(targetDir, ["add", "."]);
  git(targetDir, ["commit", "--quiet", "-m", "initial"]);
  const sha = git(targetDir, ["rev-parse", "HEAD"]).trim();
  writeFileSync(join(targetDir, "untracked-e2e.txt"), "preserved\n");
  const artifactDir = join(tempDir, "artifacts");

  const config = createControlPlaneConfig(
    {
      databaseUrl: databaseUrl.toString(),
      operatorToken: PHASE3_OPERATOR_TOKEN,
      runnerToken: PHASE3_RUNNER_TOKEN,
      host: "127.0.0.1",
      port: PORT,
      publicUrl: `http://127.0.0.1:${PORT}`,
      webDir: join(ROOT, "apps/web/dist"),
      heartbeatIntervalMs: 5_000,
      runnerOfflineTimeoutMs: 30_000,
      defaultPageLimit: 100,
      maxPageLimit: 500,
    },
    ROOT,
  );
  const server = new ControlPlaneServer({ config, pool });
  await server.listen();

  const bridgeConfig = createBridgeConfig(
    {
      cwd: targetDir,
      piBin: join(ROOT, "tests/fixtures/fake-pi.ts"),
      sessionDir: join(tempDir, "sessions"),
      extensions: [
        join(ROOT, "tests/fixtures/extensions/rpc-dialogs.ts"),
        join(ROOT, "packages/pi-extension/src/index.ts"),
      ],
      executionMode: "inline",
      port: 0,
      shutdownGraceMs: 100,
      shutdownTermMs: 200,
      shutdownKillMs: 200,
      requestTimeoutMs: 2_000,
      startupTimeoutMs: 2_000,
    },
    ROOT,
  );
  const remoteConfig = createRemoteConfig(
    {
      controlPlaneUrl: `http://127.0.0.1:${PORT}`,
      repositoryOwner: "acme",
      repositoryName: "target",
      repositoryId: 42,
      githubRunId: 9901,
      githubRunAttempt: 1,
      ref: "main",
      sha,
      target: targetDir,
      objective: "Phase 3 e2e supervised workflow",
      model: "fake-model",
      executionMode: "inline",
      artifactDir,
      inactivityTimeoutMs: 0,
      finalAckTimeoutMs: 5_000,
      settleTimeoutMs: 2_000,
      heartbeatIntervalMs: 5_000,
      reconnectBaseDelayMs: 100,
      reconnectMaxDelayMs: 1_000,
      finishPublishEnabled: true,
    },
    { CONTROL_PLANE_RUNNER_TOKEN: PHASE3_RUNNER_TOKEN },
    ROOT,
  );
  const runner = new RemoteRunner({
    bridgeConfig,
    remoteConfig,
    env: {},
    onLog: (line) => process.stdout.write(`[phase3-e2e-runner] ${line}\n`),
  });
  runner.start();

  let cleaning = false;
  const cleanup = async (): Promise<void> => {
    if (cleaning) return;
    cleaning = true;
    process.stdout.write("phase3 e2e fixture shutting down\n");
    await Promise.race([
      runner.cancel("SIGTERM").catch(() => undefined),
      new Promise<void>((resolveWait) => setTimeout(resolveWait, 2_000)),
    ]);
    await server.close().catch(() => undefined);
    await pool.end().catch(() => undefined);
    await admin
      .query(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`)
      .catch(() => undefined);
    await admin.end().catch(() => undefined);
    rmSync(tempDir, { recursive: true, force: true });
    process.exit(0);
  };
  process.on("SIGTERM", () => void cleanup());
  process.on("SIGINT", () => void cleanup());
  process.stdout.write(`phase3 e2e fixture ready on http://127.0.0.1:${PORT}\n`);
}

main().catch((error: unknown) => {
  process.stderr.write(
    `phase3 e2e fixture failed: ${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exit(1);
});
