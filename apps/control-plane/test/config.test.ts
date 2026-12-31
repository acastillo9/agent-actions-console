import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ControlPlaneConfigError,
  createControlPlaneConfig,
  describeConfig,
  loadControlPlaneConfigFromEnv,
  type ControlPlaneConfigInput,
} from "../src/index.js";

const OPERATOR_TOKEN = "operator-token-0123456789abcdef";
const RUNNER_TOKEN = "runner-token-0123456789abcdefghij";
const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "aac-cp-config-"));
  tempDirs.push(dir);
  return dir;
}

function baseInput(overrides: Partial<ControlPlaneConfigInput> = {}): ControlPlaneConfigInput {
  return {
    databaseUrl: "postgres://user:pass@127.0.0.1:5432/aac",
    operatorToken: OPERATOR_TOKEN,
    runnerToken: RUNNER_TOKEN,
    ...overrides,
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("control plane config", () => {
  it("defaults to loopback with strict bounded limits", () => {
    const config = createControlPlaneConfig(baseInput());
    expect(config.host).toBe("127.0.0.1");
    expect(config.port).toBe(4320);
    expect(config.publicUrl).toBe("http://127.0.0.1:4320");
    expect(config.heartbeatIntervalMs).toBeGreaterThanOrEqual(1000);
    expect(config.runnerOfflineTimeoutMs).toBeGreaterThan(config.heartbeatIntervalMs);
    expect(config.maxPageLimit).toBeGreaterThanOrEqual(config.defaultPageLimit);
    expect(config.cookieSecure).toBe(false);
    expect(config.runProjectionCompactionEnabled).toBe(true);
    expect(config.publishingEnabled).toBe(false);
    expect(config.githubPublisher).toBeUndefined();
    expect(config.publisherConcurrency).toBe(1);
  });

  it("can disable compact writes for mixed versions and rejects an invalid switch", () => {
    const env = {
      DATABASE_URL: "postgres://localhost/test",
      CONTROL_PLANE_OPERATOR_TOKEN: OPERATOR_TOKEN,
      CONTROL_PLANE_RUNNER_TOKEN: RUNNER_TOKEN,
      RUN_PROJECTION_COMPACTION_ENABLED: "false",
    };
    expect(loadControlPlaneConfigFromEnv(env).runProjectionCompactionEnabled).toBe(false);
    expect(() => loadControlPlaneConfigFromEnv({
      ...env, RUN_PROJECTION_COMPACTION_ENABLED: "maybe",
    })).toThrow(/RUN_PROJECTION_COMPACTION_ENABLED/);
  });

  it("requires distinct strong tokens and a PostgreSQL URL", () => {
    expect(() => createControlPlaneConfig(baseInput({ databaseUrl: undefined }))).toThrow(
      ControlPlaneConfigError,
    );
    expect(() => createControlPlaneConfig(baseInput({ databaseUrl: "mysql://localhost/db" }))).toThrow(
      ControlPlaneConfigError,
    );
    expect(() => createControlPlaneConfig(baseInput({ operatorToken: undefined }))).toThrow(
      ControlPlaneConfigError,
    );
    expect(() => createControlPlaneConfig(baseInput({ runnerToken: "short" }))).toThrow(
      ControlPlaneConfigError,
    );
    expect(() =>
      createControlPlaneConfig(baseInput({ runnerToken: OPERATOR_TOKEN })),
    ).toThrow(/must differ/);
    const message = (() => {
      try {
        createControlPlaneConfig(baseInput({ operatorToken: "too-short-secret" }));
        return "";
      } catch (error) {
        return error instanceof Error ? error.message : String(error);
      }
    })();
    expect(message).not.toContain("too-short-secret");
  });

  it("requires TLS for non-loopback listeners and public URLs", () => {
    expect(() =>
      createControlPlaneConfig(baseInput({ publicUrl: "http://console.example.com" })),
    ).toThrow(ControlPlaneConfigError);
    expect(() =>
      createControlPlaneConfig(baseInput({ host: "0.0.0.0", publicUrl: "http://127.0.0.1:4320" })),
    ).toThrow(ControlPlaneConfigError);
    const remote = createControlPlaneConfig(
      baseInput({ host: "0.0.0.0", port: 443, publicUrl: "https://console.example.com/" }),
    );
    expect(remote.publicUrl).toBe("https://console.example.com");
    expect(remote.cookieSecure).toBe(true);
  });

  it("rejects credentials or query strings in PUBLIC_URL", () => {
    expect(() =>
      createControlPlaneConfig(baseInput({ publicUrl: "https://user:pass@console.example.com" })),
    ).toThrow(ControlPlaneConfigError);
    expect(() =>
      createControlPlaneConfig(
        baseInput({ publicUrl: "https://console.example.com?token=abc" }),
      ),
    ).toThrow(ControlPlaneConfigError);
  });

  it("validates web directory and numeric bounds", () => {
    const base = makeTempDir();
    mkdirSync(join(base, "web"));
    const config = createControlPlaneConfig(baseInput({ webDir: "web" }), base);
    expect(config.webDir).toBe(join(base, "web"));
    expect(() =>
      createControlPlaneConfig(baseInput({ webDir: "missing" }), base),
    ).toThrow(ControlPlaneConfigError);
    expect(() => createControlPlaneConfig(baseInput({ port: 70_000 }))).toThrow(
      ControlPlaneConfigError,
    );
    expect(() =>
      createControlPlaneConfig(baseInput({ defaultPageLimit: 1000, maxPageLimit: 100 })),
    ).toThrow(ControlPlaneConfigError);
  });

  it("loads from environment and never prints secrets in diagnostics", () => {
    const config = loadControlPlaneConfigFromEnv({
      HOST: "127.0.0.1",
      PORT: "4321",
      DATABASE_URL: "postgres://user:supersecret@127.0.0.1:5432/aac",
      CONTROL_PLANE_OPERATOR_TOKEN: OPERATOR_TOKEN,
      CONTROL_PLANE_RUNNER_TOKEN: RUNNER_TOKEN,
      HEARTBEAT_INTERVAL_MS: "100",
      RUNNER_OFFLINE_TIMEOUT_MS: "500",
      DEFAULT_PAGE_LIMIT: "10",
      MAX_PAGE_LIMIT: "20",
    });
    expect(config.port).toBe(4321);
    expect(config.heartbeatIntervalMs).toBe(100);
    const description = describeConfig(config);
    expect(description).not.toContain(OPERATOR_TOKEN);
    expect(description).not.toContain(RUNNER_TOKEN);
    expect(description).not.toContain("supersecret");
    expect(() => loadControlPlaneConfigFromEnv({ DATABASE_URL: "postgres://localhost/db" })).toThrow(
      ControlPlaneConfigError,
    );
  });
});
