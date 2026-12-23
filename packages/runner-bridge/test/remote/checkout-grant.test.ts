import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PROTOCOL_VERSION } from "@agent-actions-console/protocol";
import {
  CheckoutGrantClientError,
  requestCheckoutGrant,
  runCheckoutGrantCli,
} from "../../src/remote/checkout-grant.js";

const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "aac-checkout-grant-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function grantEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    CONTROL_PLANE_URL: "https://console.example.com",
    CONTROL_PLANE_OIDC_AUDIENCE: "agent-actions-console",
    RUNNER_OIDC_TOKEN: "oidc-token-0123456789abcdefghijklmnopqrstuvwxyz",
    RUN_CONTROL_PLANE_RUN_ID: "11111111-1111-4111-8111-111111111111",
    RUN_CHECKOUT_NONCE: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQ",
    RUN_REPOSITORY_OWNER: "acastillo9",
    RUN_REPOSITORY_NAME: "lora-marketplace",
    RUN_REPOSITORY_ID: "98765",
    RUN_REF: "main",
    RUN_GITHUB_RUN_ID: "9001",
    RUN_GITHUB_RUN_ATTEMPT: "1",
    ...overrides,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("brokered target checkout grant client", () => {
  it("posts the bound target request with OIDC and validates the scoped response", async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({
        token: "inst-token-scoped-0123456789abcdef",
        expiresAt: "2026-12-22T12:00:00.000Z",
        repository: { owner: "acastillo9", name: "lora-marketplace", id: 98765 },
        permission: "contents:read",
      }),
    );
    const grant = await requestCheckoutGrant(
      grantEnv(),
      fetchMock as unknown as typeof fetch,
    );
    expect(grant.permission).toBe("contents:read");
    expect(grant.repository).toEqual({
      owner: "acastillo9",
      name: "lora-marketplace",
      id: 98765,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://console.example.com/api/runner/checkout-grant");
    expect(init.method).toBe("POST");
    expect((init.headers as Record<string, string>).Authorization).toBe(
      `Bearer ${grantEnv().RUNNER_OIDC_TOKEN}`,
    );
    expect(JSON.parse(String(init.body))).toEqual({
      protocolVersion: PROTOCOL_VERSION,
      controlPlaneRunId: "11111111-1111-4111-8111-111111111111",
      checkoutNonce: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQ",
      repository: { owner: "acastillo9", name: "lora-marketplace", id: 98765 },
      ref: "main",
      githubRunId: 9001,
      githubRunAttempt: 1,
    });
  });

  it("rejects mismatched target identity and never echoes a rejected response body", async () => {
    await expect(
      requestCheckoutGrant(
        grantEnv(),
        (async () =>
          jsonResponse({
            token: "inst-token-scoped-0123456789abcdef",
            expiresAt: "2026-12-22T12:00:00.000Z",
            repository: { owner: "acastillo9", name: "other", id: 98765 },
            permission: "contents:read",
          })) as unknown as typeof fetch,
      ),
    ).rejects.toThrow(/mismatch/i);

    await expect(
      requestCheckoutGrant(
        grantEnv(),
        (async () =>
          jsonResponse({ error: "INVALID_REGISTRATION", secret: "must-not-echo" }, 403)) as unknown as typeof fetch,
      ),
    ).rejects.toThrow(/HTTP 403 INVALID_REGISTRATION/);
    try {
      await requestCheckoutGrant(
        grantEnv(),
        (async () => jsonResponse({ error: "bad", detail: "must-not-echo" }, 500)) as unknown as typeof fetch,
      );
    } catch (error) {
      expect(error).toBeInstanceOf(CheckoutGrantClientError);
      expect(String(error)).not.toContain("must-not-echo");
    }
  });

  it("masks the token and writes only the masked token to GITHUB_OUTPUT", async () => {
    const output = join(tempDir(), "github-output");
    const token = "inst-token-scoped-0123456789abcdef";
    const writes: string[] = [];
    const stdout = vi
      .spyOn(process.stdout, "write")
      .mockImplementation(((chunk: string | Uint8Array) => {
        writes.push(String(chunk));
        return true;
      }) as typeof process.stdout.write);
    try {
      await runCheckoutGrantCli(
        grantEnv({ GITHUB_OUTPUT: output }),
        (async () =>
          jsonResponse({
            token,
            expiresAt: "2026-12-22T12:00:00.000Z",
            repository: { owner: "acastillo9", name: "lora-marketplace", id: 98765 },
            permission: "contents:read",
          })) as unknown as typeof fetch,
      );
    } finally {
      stdout.mockRestore();
    }
    expect(writes.join("")).toContain(`::add-mask::${token}`);
    expect(writes.join("")).toContain("Checkout grant issued");
    expect(writes.filter((line) => line.includes(token))).toHaveLength(1);
    const outputText = readFileSync(output, "utf8");
    expect(outputText).toContain(`token=${token}`);
    expect(outputText).toContain("expires_at=2026-12-22T12:00:00.000Z");
  });
});
