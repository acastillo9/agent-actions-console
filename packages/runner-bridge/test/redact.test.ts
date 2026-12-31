import { describe, expect, it } from "vitest";
import { collectEnvSecrets, redactError, redactText, redactValue } from "../src/redact.js";

describe("redaction", () => {
  it("redacts known env secrets and common token patterns", () => {
    const env = { MY_API_KEY: "super-secret-value-123", SAFE_VALUE: "not-secret" } as NodeJS.ProcessEnv;
    expect(collectEnvSecrets(env)).toEqual(["super-secret-value-123"]);

    const result = redactText(
      "key=super-secret-value-123 bearer Bearer abcdefghijklmnop sk-abcdefghijklmnop ghp_abcdefghijklmnopqrstuvwx",
      500,
      env,
    );
    expect(result.text).not.toContain("super-secret-value-123");
    expect(result.text).not.toContain("abcdefghijklmnop");
    expect(result.text).not.toContain("ghp_");
    expect(result.text).toContain("[REDACTED]");
    expect(result.truncated).toBe(false);
  });

  it("bounds output length exactly", () => {
    const result = redactText("z".repeat(500), 100, {});
    expect(result.text.length).toBe(100);
    expect(result.truncated).toBe(true);
    expect(result.text.endsWith("…[truncated]")).toBe(true);
  });

  it("hides database credentials in shell tool arguments without losing the test command", () => {
    const command = "TEST_DATABASE_URL=postgresql://fixture:db-retry-canary@localhost/test pnpm test";
    expect(redactValue({ command }, 500, {})).toBe(
      '{"command":"TEST_DATABASE_URL=postgresql://[REDACTED]@localhost/test pnpm test"}',
    );
  });

  it("redacts JSON values and errors", () => {
    const env = { DATA_TOKEN: "token-value-12345" } as NodeJS.ProcessEnv;
    expect(redactValue({ token: "token-value-12345", ok: true }, 100, env)).toBe(
      '{"token":"[REDACTED]","ok":true}',
    );
    expect(redactValue(undefined, 100, env)).toBe("undefined");
    expect(redactError(new Error("failed with token-value-12345"), 100, env)).toBe(
      "failed with [REDACTED]",
    );
  });
});
