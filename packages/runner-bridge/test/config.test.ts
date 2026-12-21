import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ConfigError,
  buildPiArgs,
  createBridgeConfig,
  getUsage,
  loadConfigFromArgv,
} from "../src/config.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "agent-console-config-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("bridge config", () => {
  it("creates defaults and resolves paths", () => {
    const base = makeTempDir();
    const target = join(base, "target repo");
    mkdirSync(target);
    const extension = join(base, "extension.ts");
    writeFileSync(extension, "export default function () {}\n");

    const config = createBridgeConfig(
      {
        cwd: target,
        extensions: ["./extension.ts"],
        sessionDir: "./sessions",
        port: 0,
        provider: "fake",
        model: "fake-model",
        sessionName: "test run",
      },
      base,
    );

    expect(config.host).toBe("127.0.0.1");
    expect(config.cwd).toBe(target);
    expect(config.extensions).toEqual([extension]);
    expect(config.sessionDir).toBe(join(base, "sessions"));
    expect(config.shutdownGraceMs).toBeGreaterThan(0);

    expect(buildPiArgs(config)).toEqual([
      "--mode",
      "rpc",
      "--session-dir",
      join(base, "sessions"),
      "--name",
      "test run",
      "--provider",
      "fake",
      "--model",
      "fake-model",
      "--extension",
      extension,
    ]);
    expect(buildPiArgs(config)).not.toContain("--no-session");
  });

  it("keeps pinned package specs as-is and rejects missing local paths", () => {
    const base = makeTempDir();
    const spec = "git:github.com/obra/superpowers@522986dabe61efd8bee711a6ffe30df679cf6195";
    const config = createBridgeConfig({ cwd: base, extensions: [spec, "npm:@example/pi-tools@1.0.0"] }, base);
    expect(config.extensions).toEqual([spec, "npm:@example/pi-tools@1.0.0"]);
    expect(() => createBridgeConfig({ cwd: base, extensions: ["./missing.ts"] }, base)).toThrow(
      ConfigError,
    );
  });

  it("refuses non-loopback hosts", () => {
    const base = makeTempDir();
    for (const host of ["0.0.0.0", "localhost", "::1", "192.168.1.2", "example.com"]) {
      expect(() => createBridgeConfig({ cwd: base, host }, base)).toThrow(ConfigError);
    }
  });

  it("rejects missing directories, invalid numbers and bad tokens", () => {
    const base = makeTempDir();
    expect(() => createBridgeConfig({ cwd: join(base, "missing") }, base)).toThrow(ConfigError);
    expect(() => createBridgeConfig({ cwd: base, port: 70000 }, base)).toThrow(ConfigError);
    expect(() => createBridgeConfig({ cwd: base, port: 1.5 }, base)).toThrow(ConfigError);
    expect(() => createBridgeConfig({ cwd: base, model: "--bad value" }, base)).toThrow(ConfigError);
    expect(() => createBridgeConfig({ cwd: base, sessionName: "bad\nname" }, base)).toThrow(
      ConfigError,
    );
  });

  it("parses argv with repeatable flags and --flag=value forms", () => {
    const base = makeTempDir();
    const ext = join(base, "ext.ts");
    writeFileSync(ext, "");
    const config = loadConfigFromArgv(
      [
        "--port=0",
        "--cwd",
        base,
        "--extension",
        ext,
        "--extension=git:github.com/obra/superpowers@abc123",
        "--session-name=console test",
        "--shutdown-grace-ms",
        "50",
      ],
      base,
    );
    expect(config.port).toBe(0);
    expect(config.extensions).toEqual([ext, "git:github.com/obra/superpowers@abc123"]);
    expect(config.sessionName).toBe("console test");
    expect(config.shutdownGraceMs).toBe(50);
    expect(() => loadConfigFromArgv(["--unknown"], base)).toThrow(ConfigError);
    expect(() => loadConfigFromArgv(["positional"], base)).toThrow(ConfigError);
    expect(() => loadConfigFromArgv(["--port", "abc"], base)).toThrow(ConfigError);
    expect(() => loadConfigFromArgv(["--port"], base)).toThrow(ConfigError);
  });

  it("resolves path-like piBin relative to baseDir", () => {
    const base = makeTempDir();
    const bin = join(base, "fake-pi");
    writeFileSync(bin, "#!/bin/sh\n");
    const config = createBridgeConfig({ cwd: base, piBin: "./fake-pi" }, base);
    expect(config.piBin).toBe(bin);
    expect(createBridgeConfig({ cwd: base, piBin: "pi" }, base).piBin).toBe("pi");
  });

  it("configures execution mode, explicit finish publishing, and companion detection", () => {
    const base = makeTempDir();
    const companionDir = join(base, "pi-extension");
    mkdirSync(companionDir);
    const companion = join(companionDir, "index.ts");
    writeFileSync(companion, "export default function () {}\n");

    const defaults = createBridgeConfig({ cwd: base }, base);
    expect(defaults.executionMode).toBe("inline");
    expect(defaults.finishPublishEnabled).toBe(false);
    expect(defaults.companionExtensionConfigured).toBe(false);
    expect(getUsage()).toContain("--allow-finish-publish");
    expect(getUsage()).toContain("--execution-mode");

    const companionConfig = createBridgeConfig(
      { cwd: base, executionMode: "subagent", finishPublishEnabled: true, extensions: [companion] },
      base,
    );
    expect(companionConfig.executionMode).toBe("subagent");
    expect(companionConfig.finishPublishEnabled).toBe(true);
    expect(companionConfig.companionExtensionConfigured).toBe(true);
    expect(() => createBridgeConfig({ cwd: base, executionMode: "detached" }, base)).toThrow(
      ConfigError,
    );

    const argvConfig = loadConfigFromArgv(
      ["--cwd", base, "--execution-mode", "subagent", "--allow-finish-publish", "--extension", companion],
      base,
    );
    expect(argvConfig.executionMode).toBe("subagent");
    expect(argvConfig.finishPublishEnabled).toBe(true);
    expect(argvConfig.companionExtensionConfigured).toBe(true);
  });
});
