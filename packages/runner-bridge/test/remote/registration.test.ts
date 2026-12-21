import { describe, expect, it } from "vitest";
import {
  RemoteConfigError,
  createRemoteConfig,
  normalizeControlPlaneUrl,
  splitRemoteArgv,
  type RemoteConfigInput,
} from "../../src/remote/registration.js";

const TOKEN = "runner-token-0123456789abcdefghij";

function input(overrides: Partial<RemoteConfigInput> = {}): RemoteConfigInput {
  return {
    controlPlaneUrl: "https://console.example.com",
    repositoryOwner: "acme",
    repositoryName: "target",
    repositoryId: 42,
    githubRunId: 1000,
    githubRunAttempt: 2,
    ref: "feature/safe-edit",
    sha: "a".repeat(40),
    objective: "Make a tiny safe edit",
    model: "fake-model",
    executionMode: "inline",
    artifactDir: "/tmp/artifacts",
    ...overrides,
  };
}

function env(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return { CONTROL_PLANE_RUNNER_TOKEN: TOKEN, ...overrides };
}

describe("remote runner registration config", () => {
  it("derives secure WebSocket URLs and allows ws only for loopback", () => {
    expect(normalizeControlPlaneUrl("https://console.example.com")).toEqual({
      controlPlaneUrl: "https://console.example.com",
      runnerSocketUrl: "wss://console.example.com/runner",
    });
    expect(normalizeControlPlaneUrl("https://console.example.com/prefix/")).toEqual({
      controlPlaneUrl: "https://console.example.com/prefix",
      runnerSocketUrl: "wss://console.example.com/prefix/runner",
    });
    expect(normalizeControlPlaneUrl("http://127.0.0.1:4320")).toEqual({
      controlPlaneUrl: "http://127.0.0.1:4320",
      runnerSocketUrl: "ws://127.0.0.1:4320/runner",
    });
    expect(normalizeControlPlaneUrl("ws://localhost:4320").runnerSocketUrl).toBe(
      "ws://localhost:4320/runner",
    );
    for (const insecure of [
      "http://console.example.com",
      "ws://console.example.com",
      "http://192.168.1.10:4320",
    ]) {
      expect(() => normalizeControlPlaneUrl(insecure)).toThrow(RemoteConfigError);
    }
    expect(() => normalizeControlPlaneUrl("https://user:pass@console.example.com")).toThrow(
      RemoteConfigError,
    );
    expect(() => normalizeControlPlaneUrl("https://console.example.com?token=abc")).toThrow(
      RemoteConfigError,
    );
    expect(() => normalizeControlPlaneUrl("https://console.example.com?runner_token=abc")).toThrow(
      RemoteConfigError,
    );
    expect(() => normalizeControlPlaneUrl("ftp://console.example.com")).toThrow(RemoteConfigError);
    expect(() => normalizeControlPlaneUrl("not a url")).toThrow(RemoteConfigError);
  });

  it("validates registration identity from input/environment and never echoes tokens", () => {
    const config = createRemoteConfig(input(), env(), "/work");
    expect(config).toMatchObject({
      controlPlaneUrl: "https://console.example.com",
      runnerSocketUrl: "wss://console.example.com/runner",
      runnerToken: TOKEN,
      registration: {
        repository: { owner: "acme", name: "target", id: 42 },
        githubRunId: 1000,
        githubRunAttempt: 2,
        ref: "feature/safe-edit",
        sha: "a".repeat(40),
        objective: "Make a tiny safe edit",
      },
      inactivityTimeoutMs: 30 * 60 * 1_000,
      artifactDir: "/tmp/artifacts",
    });

    const fromEnv = createRemoteConfig({}, {
      CONTROL_PLANE_URL: "https://console.example.com",
      CONTROL_PLANE_RUNNER_TOKEN: TOKEN,
      RUN_REPOSITORY_OWNER: "acme",
      RUN_REPOSITORY_NAME: "target",
      RUN_REPOSITORY_ID: "42",
      RUN_GITHUB_RUN_ID: "1000",
      RUN_GITHUB_RUN_ATTEMPT: "1",
      RUN_REF: "main",
      RUN_SHA: "b".repeat(40),
      RUN_ARTIFACT_DIR: "artifacts",
      RUN_INACTIVITY_TIMEOUT_MS: "5000",
      RUN_EXECUTION_MODE: "subagent",
    }, "/work");
    expect(fromEnv.registration.repository.id).toBe(42);
    expect(fromEnv.registration.executionMode).toBe("subagent");
    expect(fromEnv.inactivityTimeoutMs).toBe(5_000);
    expect(fromEnv.artifactDir).toBe("/work/artifacts");

    const missingToken = (() => {
      try {
        createRemoteConfig(input(), {}, "/work");
        return "";
      } catch (error) {
        return error instanceof Error ? error.message : String(error);
      }
    })();
    expect(missingToken).toContain("CONTROL_PLANE_RUNNER_TOKEN");
    expect(() => createRemoteConfig(input(), env({ CONTROL_PLANE_RUNNER_TOKEN: "short" }), "/work")).toThrow(
      RemoteConfigError,
    );
    expect(() =>
      createRemoteConfig(input(), env({ CONTROL_PLANE_RUNNER_TOKEN: `${TOKEN} with space` }), "/work"),
    ).toThrow(RemoteConfigError);
    expect(() => createRemoteConfig(input({ repositoryOwner: "bad owner" }), env(), "/work")).toThrow(
      RemoteConfigError,
    );
    expect(() => createRemoteConfig(input({ ref: "main;rm -rf /" }), env(), "/work")).toThrow(
      RemoteConfigError,
    );
    expect(() => createRemoteConfig(input({ sha: "not-a-sha" }), env(), "/work")).toThrow(
      RemoteConfigError,
    );
    expect(() => createRemoteConfig(input({ repositoryId: 0 }), env(), "/work")).toThrow(
      RemoteConfigError,
    );
    expect(() => createRemoteConfig(input({ objective: "x".repeat(20_000) }), env(), "/work")).toThrow(
      RemoteConfigError,
    );
    expect(() =>
      createRemoteConfig(input({ executionMode: "shell" as never }), env(), "/work"),
    ).toThrow(RemoteConfigError);
  });

  it("splits remote-only flags from bridge CLI flags", () => {
    const split = splitRemoteArgv([
      "--remote",
      "--cwd",
      "repo",
      "--repository-owner",
      "acme",
      "--repository-name=target",
      "--repository-id",
      "42",
      "--github-run-id",
      "1000",
      "--github-run-attempt",
      "1",
      "--run-ref",
      "main",
      "--run-sha",
      "a".repeat(40),
      "--objective",
      "hello world",
      "--heartbeat-interval-ms=50",
      "--extension",
      "ext.ts",
    ]);
    expect(split.remaining).toEqual(["--cwd", "repo", "--extension", "ext.ts"]);
    expect(split.input).toMatchObject({
      repositoryOwner: "acme",
      repositoryName: "target",
      repositoryId: 42,
      githubRunId: 1000,
      githubRunAttempt: 1,
      ref: "main",
      sha: "a".repeat(40),
      objective: "hello world",
      heartbeatIntervalMs: 50,
    });
    expect(() => splitRemoteArgv(["--repository-owner"])).toThrow(RemoteConfigError);
    expect(() => splitRemoteArgv(["--github-run-id", "nope"])).toThrow(RemoteConfigError);
  });

  it("keeps explicit finish publishing disabled by default and parses opt-in flag/env strictly", () => {
    expect(createRemoteConfig(input(), env(), "/work").finishPublishEnabled).toBe(false);
    expect(
      createRemoteConfig(input(), env({ RUN_FINISH_PUBLISH_ENABLED: "true" }), "/work")
        .finishPublishEnabled,
    ).toBe(true);
    expect(
      createRemoteConfig(input(), env({ RUN_FINISH_PUBLISH_ENABLED: "0" }), "/work")
        .finishPublishEnabled,
    ).toBe(false);
    expect(() =>
      createRemoteConfig(input(), env({ RUN_FINISH_PUBLISH_ENABLED: "yes" }), "/work"),
    ).toThrow(RemoteConfigError);
    const split = splitRemoteArgv(["--remote", "--allow-finish-publish", "--cwd", "repo"]);
    expect(split.remaining).toEqual(["--cwd", "repo"]);
    expect(split.input.finishPublishEnabled).toBe(true);
  });
});
