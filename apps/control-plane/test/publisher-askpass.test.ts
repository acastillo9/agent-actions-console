import { execFileSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = resolve(process.cwd());
const scriptPath = resolve(ROOT, "apps/control-plane/scripts/publisher-askpass.sh");

describe("publisher Git askpass helper", () => {
  it("is executable, baked into the image source, and answers only via env token", () => {
    const mode = statSync(scriptPath).mode;
    expect(mode & 0o111).not.toBe(0);
    const source = readFileSync(scriptPath, "utf8");
    expect(source).toContain("AAC_PUBLISHER_TOKEN");
    expect(source).not.toMatch(/ghs_|github_pat_|ghp_/);

    const username = execFileSync(scriptPath, ["Username for 'https://github.com':"], {
      encoding: "utf8",
      env: { PATH: process.env.PATH, AAC_PUBLISHER_TOKEN: "test-token" },
    });
    expect(username).toBe("x-access-token");
    const password = execFileSync(scriptPath, ["Password for 'https://github.com':"], {
      encoding: "utf8",
      env: { PATH: process.env.PATH, AAC_PUBLISHER_TOKEN: "test-token" },
    });
    expect(password).toBe("test-token");
  });
});
