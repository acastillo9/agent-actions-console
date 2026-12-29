import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildPiArgs, createBridgeConfig } from "../../src/config.js";
import { bridgeConfigWithRegistrationModel } from "../../src/remote/runner.js";

const tempDirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "aac-runner-model-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("remote runner model propagation", () => {
  it("passes the authoritative dispatched model to Pi even when --model was parsed as a remote field", () => {
    const base = createBridgeConfig(
      {
        cwd: tempDir(),
        piBin: "pi",
        sessionDir: join(tempDir(), "sessions"),
        port: 0,
      },
      process.cwd(),
    );
    expect(base.model).toBeUndefined();
    const effective = bridgeConfigWithRegistrationModel(base, "deepseek-v4.1-flash");
    expect(effective.model).toBe("deepseek-v4.1-flash");
    const args = buildPiArgs(effective);
    expect(args).toContain("--model");
    expect(args[args.indexOf("--model") + 1]).toBe("deepseek-v4.1-flash");
  });

  it("preserves a bridge model only when no registration model was supplied", () => {
    const base = createBridgeConfig(
      {
        cwd: tempDir(),
        piBin: "pi",
        sessionDir: join(tempDir(), "sessions"),
        port: 0,
        model: "kimi-k3.1-pro",
      },
      process.cwd(),
    );
    expect(bridgeConfigWithRegistrationModel(base, undefined)).toBe(base);
    const overridden = bridgeConfigWithRegistrationModel(base, "deepseek-v4.1-flash");
    expect(overridden.model).toBe("deepseek-v4.1-flash");
    expect(base.model).toBe("kimi-k3.1-pro");
  });

  it("propagates provider/model and thinkingLevel to Pi argv", () => {
    const base = createBridgeConfig(
      {
        cwd: tempDir(),
        piBin: "pi",
        sessionDir: join(tempDir(), "sessions"),
        port: 0,
      },
      process.cwd(),
    );
    const effective = bridgeConfigWithRegistrationModel(
      base,
      "github-copilot/gemini-4-neon",
      "xhigh",
    );
    expect(effective.model).toBe("github-copilot/gemini-4-neon");
    expect(effective.thinkingLevel).toBe("xhigh");
    const args = buildPiArgs(effective);
    expect(args[args.indexOf("--model") + 1]).toBe("github-copilot/gemini-4-neon");
    expect(args[args.indexOf("--thinking") + 1]).toBe("xhigh");
  });
});
