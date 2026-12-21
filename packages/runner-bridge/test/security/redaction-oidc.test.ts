import { describe, expect, it } from "vitest";
import {
  OidcTokenError,
  createRunnerOidcAuthProvider,
  redactError,
  redactText,
  redactValue,
  requestGitHubOidcToken,
} from "../../src/index.js";

describe("runner-side redaction canaries", () => {
  it("redacts configured env secrets and token/header/key patterns while bounding output", () => {
    const env = { PROVIDER_API_KEY: "runner-canary-secret-value" };
    const inputs = [
      "assistant says runner-canary-secret-value",
      "tool output ghp_abcdefghijklmnopqrstuvwxyz012345",
      "openai sk-abcdefghijklmnop123456",
      "bearer Bearer abcdefghijklmnop123456",
      "Authorization: Bearer bearer-secret-value",
      "cookie aac_operator_session=opaque-cookie-value",
      "runner session aac_rs_abcdefghijklmnopqrstuvwxyz0123456789",
      "jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature12345",
      "-----BEGIN PRIVATE KEY-----\nsecretkeymaterial\n-----END PRIVATE KEY-----",
    ];
    for (const input of inputs) {
      const redacted = redactText(input, 4_000, env);
      expect(redacted.text).toContain("[REDACTED]");
      expect(redacted.text).not.toContain("runner-canary-secret-value");
      expect(redacted.text).not.toContain("ghp_abcdefgh");
      expect(redacted.text).not.toContain("sk-abcdefgh");
      expect(redacted.text).not.toContain("Bearer bearer-secret-value");
      expect(redacted.text).not.toContain("opaque-cookie-value");
      expect(redacted.text).not.toContain("aac_rs_abcdefgh");
      expect(redacted.text).not.toContain("eyJhbGci");
      expect(redacted.text).not.toContain("secretkeymaterial");
    }
    const tool = redactValue({ text: "runner-canary-secret-value", nested: ["sk-abcdefghijklmnop"] }, 100, env);
    expect(tool).not.toContain("runner-canary-secret-value");
    expect(tool).not.toContain("sk-abcdefgh");
    expect(redactError(new Error("boom runner-canary-secret-value"), 100, env)).not.toContain(
      "runner-canary-secret-value",
    );
    expect(redactText("a".repeat(100), 20, env).text.length).toBeLessThanOrEqual(20);
  });
});

describe("GitHub OIDC token request and provider", () => {
  it("requests the configured audience with the request token only in headers and never echoes it", async () => {
    const seen: Array<{ url: string; authorization: string | undefined; accept: string | undefined }> = [];
    const jwt = "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ0ZXN0LWp3dCJ9.c2lnbmF0dXJl";
    const provider = createRunnerOidcAuthProvider({
      requestUrl: "http://127.0.0.1:1234/oidc?api-version=2.0",
      requestToken: "request-token-secret-value",
      audience: "agent-actions-console",
      fetchImpl: (async (input: string, init?: RequestInit) => {
        const headers = (init?.headers ?? {}) as Record<string, string>;
        seen.push({
          url: input,
          authorization: headers.Authorization,
          accept: headers.Accept,
        });
        return new Response(JSON.stringify({ value: jwt }), { status: 200 });
      }) as typeof fetch,
    });
    expect(provider).toBeDefined();
    const token = await provider?.(false);
    expect(token).toBe(jwt);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.url).toContain("audience=agent-actions-console");
    expect(seen[0]?.url).toContain("api-version=2.0");
    expect(seen[0]?.url).not.toContain("request-token-secret-value");
    expect(seen[0]?.authorization).toBe("Bearer request-token-secret-value");
    expect(seen[0]?.accept).toBe("application/json");
  });

  it("fails closed on insecure URLs, missing configuration, invalid responses, and never leaks request tokens", async () => {
    await expect(
      requestGitHubOidcToken(
        {
          requestUrl: "http://example.com/oidc",
          requestToken: "request-token-secret-value",
          audience: "aud",
        },
        (async () => {
          throw new Error("should not fetch");
        }) as typeof fetch,
      ),
    ).rejects.toBeInstanceOf(OidcTokenError);
    const errorText = await requestGitHubOidcToken(
      {
        requestUrl: "https://example.com/oidc",
        requestToken: "request-token-secret-value",
        audience: "aud",
      },
      (async () => new Response("denied", { status: 500 })) as typeof fetch,
    ).catch((error: unknown) => (error instanceof Error ? error.message : String(error)));
    expect(String(errorText)).not.toContain("request-token-secret-value");
    await expect(
      requestGitHubOidcToken(
        {
          requestUrl: "https://example.com/oidc",
          requestToken: "request-token-secret-value",
          audience: "aud",
        },
        (async () => new Response(JSON.stringify({ value: "not-a-jwt" }), { status: 200 })) as typeof fetch,
      ),
    ).rejects.toBeInstanceOf(OidcTokenError);
    expect(() =>
      createRunnerOidcAuthProvider({
        requestUrl: "https://example.com/oidc",
        requestToken: "request-token-secret-value",
      }),
    ).toThrow(OidcTokenError);
    const staticProvider = createRunnerOidcAuthProvider({ staticToken: "static-oidc-token" });
    expect(await staticProvider?.(true)).toBe("static-oidc-token");
  });
});
