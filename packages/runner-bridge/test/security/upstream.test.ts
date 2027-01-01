import { beforeEach, describe, expect, it, vi } from "vitest";
import { requestPublic, type Outbound } from "../../src/sandbox/upstream.js";

const { lookup, resolve4, cancel, request } = vi.hoisted(() => ({
  lookup: vi.fn(), resolve4: vi.fn(), cancel: vi.fn(), request: vi.fn(),
}));
vi.mock("node:dns/promises", () => ({
  lookup,
  Resolver: class { resolve4 = resolve4; cancel = cancel; },
}));
vi.mock("node:https", () => ({ request }));

const read: Outbound = {
  endpoint: "control", hostname: "console.example.org", port: 443, method: "GET", path: "/healthz",
  headers: {}, signal: new AbortController().signal,
};
const token: Outbound = {
  ...read, endpoint: "copilot-token", hostname: "api.github.com", path: "/copilot_internal/v2/token",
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
    expect(resolve4).not.toHaveBeenCalled();
  });

  it("uses absolute DNS A queries for Copilot and pins the new public answer on each connection", async () => {
    lookup.mockResolvedValue([{ address: "10.2.3.4" }]);
    resolve4.mockResolvedValueOnce(["140.82.113.6"]).mockResolvedValueOnce(["140.82.114.6"]);
    await expect(requestPublic(token)).rejects.toThrow("fixture dial");
    await expect(requestPublic(token)).rejects.toThrow("fixture dial");
    expect(lookup).not.toHaveBeenCalled();
    expect(resolve4.mock.calls).toEqual([["api.github.com."], ["api.github.com."]]);
    expect(request.mock.calls.map(([options]) => options.hostname)).toEqual(["140.82.113.6", "140.82.114.6"]);
    expect(request).toHaveBeenCalledWith(expect.objectContaining({
      servername: "api.github.com", rejectUnauthorized: true, agent: false,
      headers: expect.objectContaining({ host: "api.github.com" }),
    }), expect.any(Function));
  });

  it.each([
    { addresses: [], issue: "empty" },
    { addresses: ["10.1.2.3"], issue: "private" },
    { addresses: ["127.0.0.1"], issue: "loopback" },
    { addresses: ["169.254.169.254"], issue: "link-local" },
    { addresses: ["100.64.0.1"], issue: "shared" },
    { addresses: ["198.18.0.1"], issue: "reserved" },
    { addresses: ["::ffff:1.1.1.1"], issue: "invalid" },
    { addresses: ["1.1.1.1", "10.2.3.4"], issue: "mixed" },
  ])("rejects $issue Copilot answers without fallback or an HTTPS request", async ({ addresses, issue }) => {
    resolve4.mockResolvedValueOnce(addresses).mockResolvedValue(["1.1.1.1"]);
    lookup.mockResolvedValue([{ address: "1.1.1.1" }]);
    await expect(requestPublic(token)).rejects.toMatchObject({
      reason: "address", detail: `copilot-token: ${issue}`,
    });
    expect(request).not.toHaveBeenCalled();
    expect(resolve4).toHaveBeenCalledTimes(1);
    expect(lookup).not.toHaveBeenCalled();
  });

  it("bounds a stalled DNS query and never includes the resolver error in diagnostics", async () => {
    const controller = new AbortController();
    resolve4.mockImplementationOnce(() => new Promise((_, reject) => {
      cancel.mockImplementationOnce(() => reject(new Error("resolver internal data")));
    }));
    const pending = requestPublic({ ...token, signal: controller.signal });
    controller.abort();
    await expect(pending).rejects.toMatchObject({ reason: "upstream", detail: "copilot-token: dns-error" });
    expect(cancel).toHaveBeenCalledOnce();
    expect(request).not.toHaveBeenCalled();
  });
});
