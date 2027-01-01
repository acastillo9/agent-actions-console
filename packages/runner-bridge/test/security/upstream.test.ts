import { EventEmitter } from "node:events";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { requestPublic, resolvePublic, type Outbound } from "../../src/sandbox/upstream.js";
import { dnsReply, githubAnswer } from "./dns-fixture.js";

const { lookup, resolve4, cancel, get, request } = vi.hoisted(() => ({
  lookup: vi.fn(), resolve4: vi.fn(), cancel: vi.fn(), get: vi.fn(), request: vi.fn(),
}));
vi.mock("node:dns/promises", () => ({
  lookup,
  Resolver: class { resolve4 = resolve4; cancel = cancel; },
}));
vi.mock("node:https", () => ({ get, request }));

const read: Outbound = {
  endpoint: "control", hostname: "console.example.org", port: 443, method: "GET", path: "/healthz",
  headers: {}, signal: new AbortController().signal,
};
const token: Outbound = {
  ...read, endpoint: "copilot-token", hostname: "api.github.com", path: "/copilot_internal/v2/token",
  headers: { authorization: "Bearer fixture-refresh-only" },
};
const inference: Outbound = {
  ...read, endpoint: "copilot-individual", hostname: "api.individual.githubcopilot.com", method: "POST", path: "/responses",
};

function failConnect(code: string) {
  const req = new EventEmitter();
  queueMicrotask(() => req.emit("error", Object.assign(new Error("private network details"), { code })));
  return req;
}

function stallUntilAbort({ signal }: { signal: AbortSignal }) {
  const req = new EventEmitter();
  signal.addEventListener("abort", () => {
    req.emit("error", Object.assign(new Error("cancelled"), { code: "ABORT_ERR" }));
  }, { once: true });
  return req;
}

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

  it("uses the runner resolver for inference and keeps the fixed token lookup separate", async () => {
    resolve4.mockResolvedValueOnce(["140.82.113.21"]).mockResolvedValueOnce(["140.82.114.21"]);
    await expect(requestPublic(inference)).rejects.toThrow("fixture dial");
    await expect(requestPublic(inference)).rejects.toThrow("fixture dial");
    expect(lookup).not.toHaveBeenCalled();
    expect(get).not.toHaveBeenCalled();
    expect(resolve4.mock.calls).toEqual([[`${inference.hostname}.`], [`${inference.hostname}.`]]);
    expect(request.mock.calls.map(([options]) => options.hostname)).toEqual(["140.82.113.21", "140.82.114.21"]);
  });

  it("resolves only the GitHub token host over verified HTTPS even when runner DNS returns loopback", async () => {
    lookup.mockResolvedValue([{ address: "127.0.0.1" }]);
    resolve4.mockResolvedValue(["127.0.0.1"]);
    const first = githubAnswer("140.82.113.6");
    first.Question[0]!.name = "api.github.com";
    first.Answer[0]!.name = "api.github.com";
    get.mockImplementationOnce(dnsReply(first, { headers: { "content-type": "application/dns-json; charset=utf-8" } }))
      .mockImplementationOnce(dnsReply(githubAnswer("140.82.114.6", "140.82.113.5")));
    await expect(resolvePublic(token, token.signal)).resolves.toBe("140.82.113.6");
    expect(request).not.toHaveBeenCalled();
    await expect(requestPublic(token)).rejects.toThrow("fixture dial");
    expect(get).toHaveBeenCalledTimes(2);
    for (const [options] of get.mock.calls) {
      expect(options).toMatchObject({
        hostname: "1.1.1.1", port: 443, servername: "cloudflare-dns.com", agent: false, rejectUnauthorized: true,
        path: "/dns-query?name=api.github.com&type=A", signal: expect.any(AbortSignal),
      });
      expect(options.headers).toEqual({ host: "cloudflare-dns.com", accept: "application/dns-json", "accept-encoding": "identity" });
      expect(JSON.stringify(options)).not.toContain("fixture-refresh-only");
    }
    expect(lookup).not.toHaveBeenCalled();
    expect(resolve4).not.toHaveBeenCalled();
    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith(expect.objectContaining({
      hostname: "140.82.114.6", servername: "api.github.com", rejectUnauthorized: true, agent: false,
      method: "GET", path: token.path, headers: expect.objectContaining({ host: "api.github.com", ...token.headers }),
    }), expect.any(Function));
  });

  it("does not turn a token label or a registry hostname into a general DNS service", async () => {
    await expect(requestPublic({ ...token, hostname: "another.example.org" })).rejects.toThrow();
    lookup.mockResolvedValue([{ address: "127.0.0.1" }]);
    await expect(requestPublic({ ...read, endpoint: "registry", hostname: token.hostname }))
      .rejects.toMatchObject({ reason: "address", detail: "registry: loopback" });
    expect(get).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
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
  ])("rejects $issue public resolver answers without fallback or a token request", async ({ addresses, issue }) => {
    get.mockImplementationOnce(dnsReply(githubAnswer(...addresses)));
    resolve4.mockResolvedValue(["1.1.1.1"]);
    lookup.mockResolvedValue([{ address: "1.1.1.1" }]);
    await expect(requestPublic(token)).rejects.toMatchObject({
      reason: "address", detail: `copilot-token: ${issue}`,
    });
    expect(request).not.toHaveBeenCalled();
    expect(get).toHaveBeenCalledTimes(1);
    expect(resolve4).not.toHaveBeenCalled();
    expect(lookup).not.toHaveBeenCalled();
  });

  it("rejects redirects, non-DNS content, malformed and unbound DNS responses without retry or disclosure", async () => {
    const packet = githubAnswer("140.82.112.5");
    const other = { name: "another.example.org", type: 1, data: "140.82.112.5" };
    const refusals = [
      dnsReply(packet, { statusCode: 302, headers: { location: "https://another.example.org/" } }),
      dnsReply(packet, { statusCode: 403 }),
      dnsReply(packet, { headers: { "content-type": "text/plain" } }),
      dnsReply(packet, { headers: { "content-encoding": "gzip" } }),
      dnsReply(packet, { headers: { "content-length": "16385" } }),
      dnsReply(packet, { complete: false }),
      dnsReply("sensitive resolver failure"),
      dnsReply({ ...packet, padding: "x".repeat(16_384) }),
      dnsReply({ ...packet, Status: 3 }),
      dnsReply({ ...packet, TC: true }),
      dnsReply({ ...packet, Question: [other] }),
      dnsReply({ ...packet, Question: [...packet.Question, other] }),
      dnsReply({ ...packet, Question: [{ ...packet.Question[0], type: 28 }] }),
      dnsReply({ ...packet, Answer: [...packet.Answer, other] }),
      dnsReply({ ...packet, Answer: [{ ...packet.Answer[0], type: 5 }] }),
      dnsReply({ ...packet, Answer: [{ ...packet.Answer[0], data: 42 }] }),
      dnsReply({ ...packet, Answer: Array(17).fill(packet.Answer[0]) }),
    ];
    for (const reply of refusals) {
      get.mockImplementationOnce(reply);
      await expect(requestPublic(token)).rejects.toMatchObject({
        reason: "upstream", detail: "copilot-token: dns-error", message: "Sandbox DNS check failed (copilot-token: dns-error)",
      });
    }
    expect(get).toHaveBeenCalledTimes(refusals.length);
    expect(resolve4).not.toHaveBeenCalled();
    expect(lookup).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
  });

  it("uses the same verified DNS service at its second address if the first connection stalls", async () => {
    const first = new AbortController();
    const total = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      if (ms === 5_000) return total.signal;
      if (ms === 2_500) return first.signal;
      throw new Error("unexpected deadline");
    });
    try {
      get.mockImplementationOnce(stallUntilAbort).mockImplementationOnce(dnsReply(githubAnswer("140.82.113.6")));
      const pending = requestPublic(token);
      first.abort();
      await expect(pending).rejects.toThrow("fixture dial");
      expect(get.mock.calls.map(([options]) => options.hostname)).toEqual(["1.1.1.1", "1.0.0.1"]);
      expect(get.mock.calls[1]![0]).toMatchObject({
        servername: "cloudflare-dns.com", agent: false, rejectUnauthorized: true,
        headers: get.mock.calls[0]![0].headers, path: get.mock.calls[0]![0].path,
      });
      expect(timeout).toHaveBeenCalledTimes(2);
      expect(request).toHaveBeenCalledTimes(1);
    } finally {
      timeout.mockRestore();
    }
  });

  it("validates the full secondary answer and never retries the credentialed request", async () => {
    get.mockImplementationOnce(() => failConnect("ECONNRESET"))
      .mockImplementationOnce(dnsReply(githubAnswer("140.82.113.6", "127.0.0.1")));
    await expect(requestPublic(token)).rejects.toMatchObject({ reason: "address", detail: "copilot-token: mixed" });
    expect(get).toHaveBeenCalledTimes(2);
    expect(request).not.toHaveBeenCalled();
  });

  it("stops after both resolver addresses fail within the total deadline", async () => {
    get.mockImplementation(() => failConnect("ETIMEDOUT"));
    await expect(requestPublic(token)).rejects.toThrow(/^Sandbox DNS check failed \(copilot-token: dns-error\)$/);
    expect(get).toHaveBeenCalledTimes(2);
    expect(request).not.toHaveBeenCalled();
    expect(lookup).not.toHaveBeenCalled();
    expect(resolve4).not.toHaveBeenCalled();
  });

  it("fails closed on resolver TLS errors without logging transport details or trying another route", async () => {
    get.mockImplementationOnce(() => failConnect("ERR_TLS_CERT_ALTNAME_INVALID"));
    await expect(requestPublic(token)).rejects.toThrow(/^Sandbox DNS check failed \(copilot-token: dns-error\)$/);
    expect(get).toHaveBeenCalledTimes(1);
    expect(request).not.toHaveBeenCalled();
    expect(lookup).not.toHaveBeenCalled();
    expect(resolve4).not.toHaveBeenCalled();
  });

  it("bounds the token lookup and cancels it before any credentials can be sent", async () => {
    const controller = new AbortController();
    get.mockImplementationOnce(stallUntilAbort);
    const pending = requestPublic({ ...token, signal: controller.signal });
    controller.abort();
    await expect(pending).rejects.toMatchObject({ reason: "upstream", detail: "copilot-token: dns-error" });
    expect(get).toHaveBeenCalledOnce();
    expect(get.mock.calls[0]![0].signal.aborted).toBe(true);
    expect(request).not.toHaveBeenCalled();
  });

  it("bounds a stalled inference DNS query without exposing the resolver error", async () => {
    const controller = new AbortController();
    resolve4.mockImplementationOnce(() => new Promise((_, reject) => {
      cancel.mockImplementationOnce(() => reject(new Error("resolver internal data")));
    }));
    const pending = requestPublic({ ...inference, signal: controller.signal });
    controller.abort();
    await expect(pending).rejects.toMatchObject({ reason: "upstream", detail: "copilot-individual: dns-error" });
    expect(cancel).toHaveBeenCalledOnce();
    expect(request).not.toHaveBeenCalled();
  });
});
