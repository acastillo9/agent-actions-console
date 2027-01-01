import { beforeEach, describe, expect, it, vi } from "vitest";
import { requestPublic, type Outbound } from "../../src/sandbox/upstream.js";

const { lookup, request } = vi.hoisted(() => ({ lookup: vi.fn(), request: vi.fn() }));
vi.mock("node:dns/promises", () => ({ lookup }));
vi.mock("node:https", () => ({ request }));

const read: Outbound = {
  hostname: "console.example.org", port: 443, method: "GET", path: "/healthz",
  headers: {}, signal: new AbortController().signal,
};

describe("sandbox upstream HTTPS", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    // Stop at the actual dial boundary. No DNS or HTTPS leaves the test.
    request.mockImplementation(() => { throw new Error("fixture dial"); });
  });

  it("authenticates the original name but connects only to the one verified address", async () => {
    lookup.mockResolvedValueOnce([{ address: "1.1.1.1" }]);
    await expect(requestPublic(read)).rejects.toThrow("fixture dial");
    expect(lookup).toHaveBeenCalledExactlyOnceWith(read.hostname, { family: 4, all: true });
    expect(request).toHaveBeenCalledWith(expect.objectContaining({
      agent: false, hostname: "1.1.1.1", port: 443, servername: read.hostname, rejectUnauthorized: true,
      headers: { host: read.hostname, "accept-encoding": "identity" },
    }), expect.any(Function));
  });

  it("checks every answer on every connection and never dials a private or mixed answer", async () => {
    lookup.mockResolvedValueOnce([{ address: "1.1.1.1" }])
      .mockResolvedValueOnce([{ address: "1.1.1.1" }, { address: "169.254.169.254" }])
      .mockResolvedValueOnce([{ address: "127.0.0.1" }]);
    await expect(requestPublic(read)).rejects.toThrow("fixture dial");
    await expect(requestPublic(read)).rejects.toMatchObject({ reason: "address" });
    await expect(requestPublic(read)).rejects.toMatchObject({ reason: "address" });
    expect(request).toHaveBeenCalledTimes(1);
  });
});
