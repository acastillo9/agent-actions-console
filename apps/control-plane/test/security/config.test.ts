import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ControlPlaneConfigError,
  createControlPlaneConfig,
  describeConfig,
  loadControlPlaneConfigFromEnv,
  type ControlPlaneConfigInput,
} from "../../src/index.js";
import { generateTestRsaKeyPair } from "./fixtures.js";

const tempDirs: string[] = [];
const appKeys = generateTestRsaKeyPair();
const artifactKey = randomBytes(32).toString("base64");

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "aac-security-config-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function productionInput(
  overrides: Partial<ControlPlaneConfigInput> = {},
): ControlPlaneConfigInput {
  return {
    production: true,
    databaseUrl: "postgres://user:pass@127.0.0.1:5432/aac",
    publicUrl: "https://console.example.com",
    sessionSecret: "session-secret-0123456789abcdef0123456789",
    githubOAuth: {
      clientId: "client-id",
      clientSecret: "oauth-client-secret-0123456789",
      redirectUrl: "https://console.example.com/api/auth/github/callback",
    },
    githubOidc: {
      audience: "agent-actions-console",
      allowedWorkflowRefs: ["refs/heads/main"],
    },
    githubApp: {
      appId: "12345",
      privateKeyPem: appKeys.privateKeyPem,
    },
    githubWorkflowRepository: { owner: "acastillo9", name: "console", id: 99991 },
    allowedRepositories: ["acastillo9/demo=12345"],
    allowedWorkflowRefs: ["refs/heads/main"],
    artifactStoreDir: tempDir(),
    artifactEncryptionKey: artifactKey,
    ...overrides,
  };
}

describe("control plane production config fail-closed boundaries", () => {
  it("accepts a complete production configuration without shared tokens", () => {
    const config = createControlPlaneConfig(productionInput());
    expect(config.production).toBe(true);
    expect(config.operatorToken).toBeUndefined();
    expect(config.runnerToken).toBeUndefined();
    expect(config.cookieSecure).toBe(true);
    expect(config.allowedRepositories).toEqual([
      { owner: "acastillo9", name: "demo", id: 12345 },
    ]);
    expect(config.allowedWorkflowRefs).toEqual(["refs/heads/main"]);
    expect(config.runRetentionDays).toBe(30);
    expect(config.auditRetentionDays).toBe(365);
    expect(config.artifactEncryptionKeys).toHaveLength(1);
    const description = describeConfig(config);
    expect(description).toContain("production=true");
    expect(description).not.toContain(config.sessionSecret);
    expect(description).not.toContain("oauth-client-secret");
    expect(description).not.toContain("postgres");
    expect(description).not.toContain("client-id");
  });

  it("rejects shared Phase 2 tokens, insecure URLs, and missing auth config in production", () => {
    expect(() =>
      createControlPlaneConfig(productionInput({ operatorToken: "operator-token-0123456789abcdef" })),
    ).toThrow(/forbidden in production/i);
    expect(() =>
      createControlPlaneConfig(productionInput({ runnerToken: "runner-token-0123456789abcdefghij" })),
    ).toThrow(/forbidden in production/i);
    expect(() =>
      createControlPlaneConfig(productionInput({ publicUrl: "http://console.example.com" })),
    ).toThrow(ControlPlaneConfigError);
    expect(() =>
      createControlPlaneConfig(productionInput({ sessionSecret: "too-short" })),
    ).toThrow(/SESSION_SECRET/);
    expect(() =>
      createControlPlaneConfig(productionInput({ githubOAuth: null })),
    ).toThrow(/GITHUB_OAUTH/);
    expect(() =>
      createControlPlaneConfig(productionInput({ githubOidc: null })),
    ).toThrow(/GITHUB_OIDC_AUDIENCE/);
    expect(() =>
      createControlPlaneConfig(productionInput({ githubApp: null })),
    ).toThrow(/GITHUB_APP/);
    expect(() =>
      createControlPlaneConfig(productionInput({ cookieSecure: false })),
    ).toThrow(/COOKIE_SECURE/);
  });

  it("requires exact repository ids/refs and artifact encryption config in production", () => {
    expect(() =>
      createControlPlaneConfig(productionInput({ allowedRepositories: [] })),
    ).toThrow(/ALLOWED_REPOSITORIES/);
    expect(() =>
      createControlPlaneConfig(productionInput({ allowedRepositories: ["acastillo9/*=123"] })),
    ).toThrow(/wildcards|exact/i);
    expect(() =>
      createControlPlaneConfig(productionInput({ allowedRepositories: ["acastillo9/demo"] })),
    ).toThrow(/immutable numeric ids/i);
    expect(() =>
      createControlPlaneConfig(productionInput({ allowedRepositories: ["*"] })),
    ).toThrow(/wildcard|exact/i);
    expect(() =>
      createControlPlaneConfig(productionInput({ allowedWorkflowRefs: [] })),
    ).toThrow(/ALLOWED_WORKFLOW_REFS/);
    expect(() =>
      createControlPlaneConfig(productionInput({ allowedWorkflowRefs: ["refs/heads/*"] })),
    ).toThrow(/wildcards|exact/i);
    expect(() =>
      createControlPlaneConfig(productionInput({ artifactEncryptionKey: undefined })),
    ).toThrow(/ARTIFACT_ENCRYPTION_KEY/);
    expect(() =>
      createControlPlaneConfig(productionInput({ githubWorkflowRepository: null })),
    ).toThrow(/GITHUB_WORKFLOW_REPOSITORY/);
    expect(() =>
      createControlPlaneConfig(
        productionInput({
          githubWorkflowRepository: { owner: "acastillo9", name: "console" },
        }),
      ),
    ).toThrow(/immutable numeric ids/i);
    expect(() =>
      createControlPlaneConfig(productionInput({ artifactEncryptionKey: "not-a-key" })),
    ).toThrow(/32-byte|32 bytes/i);
    expect(() =>
      createControlPlaneConfig(
        productionInput({
          githubApp: { appId: "not-numeric", privateKeyPem: appKeys.privateKeyPem },
        }),
      ),
    ).toThrow(/GITHUB_APP_ID/);
    expect(() =>
      createControlPlaneConfig(
        productionInput({
          githubApp: { appId: "12345", privateKeyPem: "not a pem" },
        }),
      ),
    ).toThrow(/GITHUB_APP_PRIVATE_KEY/);
    expect(() =>
      createControlPlaneConfig(
        productionInput({
          githubOAuth: {
            clientId: "client-id",
            clientSecret: "oauth-client-secret-0123456789",
            redirectUrl: "https://evil.example.com/callback",
          },
        }),
      ),
    ).toThrow(/same origin/);
  });

  it("parses production environment strictly and rejects shared token env vars", () => {
    const baseEnv: NodeJS.ProcessEnv = {
      NODE_ENV: "production",
      DATABASE_URL: "postgres://user:supersecret@127.0.0.1:5432/aac",
      PUBLIC_URL: "https://console.example.com",
      SESSION_SECRET: "session-secret-0123456789abcdef0123456789",
      GITHUB_OAUTH_CLIENT_ID: "client-id",
      GITHUB_OAUTH_CLIENT_SECRET: "oauth-client-secret-0123456789",
      GITHUB_OIDC_AUDIENCE: "agent-actions-console",
      GITHUB_WORKFLOW_REPOSITORY: "acastillo9/console=99991",
      ALLOWED_REPOSITORIES: "acastillo9/demo=12345",
      ALLOWED_WORKFLOW_REFS: "refs/heads/main",
      ALLOWED_MODELS: "kimi-k3.1-pro",
      GITHUB_APP_ID: "12345",
      GITHUB_APP_PRIVATE_KEY: appKeys.privateKeyPem,
      ARTIFACT_STORE_DIR: tempDir(),
      ARTIFACT_ENCRYPTION_KEY: artifactKey,
      RUN_RETENTION_DAYS: "30",
      AUDIT_RETENTION_DAYS: "365",
    };
    const config = loadControlPlaneConfigFromEnv(baseEnv);
    expect(config.production).toBe(true);
    expect(config.runProjectionCompactionEnabled).toBe(false);
    expect(loadControlPlaneConfigFromEnv({
      ...baseEnv, RUN_PROJECTION_COMPACTION_ENABLED: "true",
    }).runProjectionCompactionEnabled).toBe(true);
    expect(config.allowedRepositories[0]).toEqual({
      owner: "acastillo9",
      name: "demo",
      id: 12345,
    });
    expect(() =>
      loadControlPlaneConfigFromEnv({
        ...baseEnv,
        CONTROL_PLANE_RUNNER_TOKEN: "runner-token-0123456789abcdefghij",
      }),
    ).toThrow(/forbidden in production/i);
    expect(() =>
      loadControlPlaneConfigFromEnv({
        ...baseEnv,
        CONTROL_PLANE_OPERATOR_TOKEN: "operator-token-0123456789abcdef",
      }),
    ).toThrow(/forbidden in production/i);
    expect(() =>
      loadControlPlaneConfigFromEnv({
        ...baseEnv,
        CONTROL_PLANE_ENV: "production",
        NODE_ENV: "development",
        CONTROL_PLANE_OPERATOR_TOKEN: "operator-token-0123456789abcdef",
      }),
    ).toThrow(/forbidden in production/i);
    const description = describeConfig(config);
    expect(description).not.toContain("supersecret");
    expect(description).not.toContain("oauth-client-secret");
    expect(description).not.toContain("session-secret");
  });


  it("fails closed for publishing configuration and requires a separate Publisher App", () => {
    const publisherKeys = generateTestRsaKeyPair("publisher-app-key");
    expect(() =>
      createControlPlaneConfig(productionInput({ publishingEnabled: true })),
    ).toThrow(/GITHUB_PUBLISHER_APP_ID/);
    expect(() =>
      createControlPlaneConfig(
        productionInput({
          publishingEnabled: true,
          githubPublisher: {
            appId: "12345",
            privateKeyPem: publisherKeys.privateKeyPem,
          },
        }),
      ),
    ).toThrow(/separate GitHub App/i);
    expect(() =>
      createControlPlaneConfig(
        productionInput({
          publishingEnabled: true,
          githubPublisher: {
            appId: "54321",
            privateKeyPem: publisherKeys.privateKeyPem,
          },
          artifactEncryptionKey: undefined,
        }),
      ),
    ).toThrow(/ARTIFACT_ENCRYPTION_KEY/);
    const valid = createControlPlaneConfig(
      productionInput({
        publishingEnabled: true,
        githubPublisher: {
          appId: "54321",
          privateKeyPem: publisherKeys.privateKeyPem,
        },
      }),
    );
    expect(valid.publishingEnabled).toBe(true);
    expect(valid.githubPublisher?.appId).toBe("54321");
    expect(describeConfig(valid)).toContain("publishingEnabled=true");
    expect(describeConfig(valid)).not.toContain(publisherKeys.privateKeyPem);
    const envConfig = loadControlPlaneConfigFromEnv({
      NODE_ENV: "production",
      DATABASE_URL: "postgres://user:supersecret@127.0.0.1:5432/aac",
      PUBLIC_URL: "https://console.example.com",
      SESSION_SECRET: "session-secret-0123456789abcdef0123456789",
      GITHUB_OAUTH_CLIENT_ID: "client-id",
      GITHUB_OAUTH_CLIENT_SECRET: "oauth-client-secret-0123456789",
      GITHUB_OIDC_AUDIENCE: "agent-actions-console",
      GITHUB_WORKFLOW_REPOSITORY: "acastillo9/console=99991",
      ALLOWED_REPOSITORIES: "acastillo9/demo=12345",
      ALLOWED_WORKFLOW_REFS: "refs/heads/main",
      GITHUB_APP_ID: "12345",
      GITHUB_APP_PRIVATE_KEY: appKeys.privateKeyPem,
      PUBLISHING_ENABLED: "true",
      GITHUB_PUBLISHER_APP_ID: "54321",
      GITHUB_PUBLISHER_APP_PRIVATE_KEY: publisherKeys.privateKeyPem,
      ARTIFACT_STORE_DIR: tempDir(),
      ARTIFACT_ENCRYPTION_KEY: artifactKey,
      PUBLISHER_CONCURRENCY: "2",
      PUBLISHER_LEASE_MS: "5000",
      PUBLISHER_TIMEOUT_MS: "20000",
      PUBLISHER_MAX_ATTEMPTS: "4",
    });
    expect(envConfig.publishingEnabled).toBe(true);
    expect(envConfig.githubPublisher?.appId).toBe("54321");
    expect(envConfig.publisherConcurrency).toBe(2);
    expect(envConfig.publisherLeaseMs).toBe(5_000);
    expect(envConfig.publisherTimeoutMs).toBe(20_000);
    expect(envConfig.publisherMaxAttempts).toBe(4);
  });

  it("keeps non-production shared tokens for local/test use only and parses key rotation", () => {
    const config = createControlPlaneConfig({
      databaseUrl: "postgres://user:pass@127.0.0.1:5432/aac",
      operatorToken: "operator-token-0123456789abcdef",
      runnerToken: "runner-token-0123456789abcdefghij",
      artifactEncryptionKey: artifactKey,
      artifactEncryptionPreviousKeys: [randomBytes(32).toString("hex")],
    });
    expect(config.production).toBe(false);
    expect(config.artifactEncryptionKeys).toHaveLength(2);
    expect(describeConfig(config)).toContain("auth=dev-token");
  });
});
