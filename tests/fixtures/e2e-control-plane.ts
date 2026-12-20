/**
 * Playwright fixture server: starts a real PostgreSQL-backed control plane on
 * 127.0.0.1:4318 and one outbound remote runner with fake Pi + dialog extension.
 */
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
const ADMIN_DATABASE_URL =
  process.env.E2E_ADMIN_DATABASE_URL ??
  process.env.TEST_DATABASE_URL ??
  "postgres://127.0.0.1:5432/postgres";
export const E2E_OPERATOR_TOKEN = "e2e-operator-token-0123456789abcdef";
export const E2E_RUNNER_TOKEN = "e2e-runner-token-0123456789abcdefghij";

async function main(): Promise<void> {
  const admin = createPool({ connectionString: ADMIN_DATABASE_URL, ssl: false });
  const databaseName = `aac_e2e_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
  await admin.query(`CREATE DATABASE "${databaseName}"`);
  const databaseUrl = new URL(ADMIN_DATABASE_URL);
  databaseUrl.pathname = `/${databaseName}`;
  const pool = createPool({ connectionString: databaseUrl.toString(), ssl: false });
  await runMigrations(pool);

  const tempDir = mkdtempSync(join(tmpdir(), "aac-e2e-"));
  const targetDir = join(tempDir, "target");
  cpSync(join(ROOT, "tests/fixtures/target-repo"), targetDir, { recursive: true });
  writeFileSync(join(targetDir, "untracked-e2e.txt"), "preserved\n");
  const artifactDir = join(tempDir, "artifacts");
  const argvLog = join(tempDir, "argv.jsonl");

  const config = createControlPlaneConfig(
    {
      databaseUrl: databaseUrl.toString(),
      operatorToken: E2E_OPERATOR_TOKEN,
      runnerToken: E2E_RUNNER_TOKEN,
      host: "127.0.0.1",
      port: 4318,
      publicUrl: "http://127.0.0.1:4318",
      webDir: join(ROOT, "apps/web/dist"),
      heartbeatIntervalMs: 100,
      runnerOfflineTimeoutMs: 5_000,
      defaultPageLimit: 50,
      maxPageLimit: 200,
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
      extensions: [join(ROOT, "tests/fixtures/extensions/rpc-dialogs.ts")],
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
      controlPlaneUrl: "http://127.0.0.1:4318",
      repositoryOwner: "acme",
      repositoryName: "target",
      repositoryId: 42,
      githubRunId: 4242,
      githubRunAttempt: 1,
      ref: "main",
      sha: "a".repeat(40),
      target: targetDir,
      objective: "E2E safe edit",
      model: "fake-model",
      executionMode: "inline",
      artifactDir,
      inactivityTimeoutMs: 0,
      finalAckTimeoutMs: 5_000,
      settleTimeoutMs: 2_000,
      heartbeatIntervalMs: 100,
      reconnectBaseDelayMs: 100,
      reconnectMaxDelayMs: 1_000,
    },
    { CONTROL_PLANE_RUNNER_TOKEN: E2E_RUNNER_TOKEN },
    ROOT,
  );
  const runner = new RemoteRunner({
    bridgeConfig,
    remoteConfig,
    env: { FAKE_PI_ARGV_LOG: argvLog },
    onLog: (line) => process.stdout.write(`[e2e-runner] ${line}\n`),
  });
  runner.start();

  let cleaning = false;
  const cleanup = async (): Promise<void> => {
    if (cleaning) return;
    cleaning = true;
    process.stdout.write("e2e control plane fixture shutting down\n");
    await Promise.race([
      runner.cancel("SIGTERM").catch(() => undefined),
      new Promise<void>((resolve) => setTimeout(resolve, 2_000)),
    ]);
    await server.close().catch(() => undefined);
    await pool.end().catch(() => undefined);
    await admin.query(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`).catch(() => undefined);
    await admin.end().catch(() => undefined);
    rmSync(tempDir, { recursive: true, force: true });
    process.exit(0);
  };
  process.on("SIGTERM", () => void cleanup());
  process.on("SIGINT", () => void cleanup());
  process.stdout.write("e2e control plane fixture ready on http://127.0.0.1:4318\n");
}

main().catch((error: unknown) => {
  process.stderr.write(
    `e2e control plane fixture failed: ${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exit(1);
});
