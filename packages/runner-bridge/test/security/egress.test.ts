import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { request, type IncomingHttpHeaders } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { connect } from "node:tls";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startEgress, type EgressConfig } from "../../src/sandbox/proxy.js";
import { publicAddress, requestPublic, type Exchange, type Outbound } from "../../src/sandbox/upstream.js";
import { dnsReply, githubAnswer } from "./dns-fixture.js";

const { resolve4, get } = vi.hoisted(() => ({ resolve4: vi.fn(), get: vi.fn() }));
vi.mock("node:dns/promises", () => ({
  lookup: vi.fn(),
  Resolver: class { resolve4 = resolve4; },
}));
vi.mock(import("node:https"), async (original) => ({
  ...await original(),
  get,
  request: () => { throw new Error("unexpected external request"); },
}));

const key = "fixture-opencode-key-12345678";
const refresh = "fixture-copilot-refresh-12345678";
const authJson = JSON.stringify({
  "opencode-go": { type: "api_key", key },
  "github-copilot": { type: "oauth", refresh, access: "old-access-token", expires: 1 },
});
const opencode = "opencode.ai";
const copilot = "api.individual.githubcopilot.com";
const inference = "/inference/go/openai/v1/chat/completions";
const config = { authJson, model: "opencode-go/kimi-k3.1-pro", publicUrl: "https://console.example.org" };
const cleanups: Array<() => void> = [];

beforeEach(() => {
  get.mockReset().mockImplementation(dnsReply(githubAnswer("140.82.113.6")));
});

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  resolve4.mockReset();
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "aac-eg-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function reply(chunks: string[], headers: IncomingHttpHeaders = {}, status = 200) {
  return {
    status, headers: { "content-type": "application/json", ...headers },
    body: Readable.from(chunks.map((s) => Buffer.from(s))),
  };
}

async function fixture(overrides: Partial<EgressConfig> = {}, exchange: Exchange = async () => reply(["ok"])) {
  const dir = tempDir();
  const calls: Outbound[] = [];
  const denials: string[] = [];
  const proxy = await startEgress(dir, { ...config, ...overrides }, (code, detail) => {
    denials.push(detail ? `${code}: ${detail}` : code);
  }, (call) => {
    calls.push(call);
    return exchange(call);
  });
  cleanups.push(proxy.close);
  const auth = readFileSync(join(dir, "auth.json"), "utf8");
  const [credential] = Object.values(JSON.parse(auth) as Record<string, { key: string }>);
  const bearer = `Bearer ${credential!.key}`;

  function send(
    hostname: string, path = "/healthz",
    options: { model?: string; method?: string; port?: number; headers?: Record<string, string> } = {},
  ): Promise<{ status: number; body: string; headers: IncomingHttpHeaders }> {
    const authority = `${hostname}:${options.port ?? 443}`;
    return new Promise((resolve, reject) => {
      const tunnel = request({
        method: "CONNECT", path: authority, socketPath: join(dir, "egress.sock"), headers: { host: authority },
      });
      tunnel.on("error", reject);
      tunnel.on("connect", (res, socket) => {
        if (res.statusCode !== 200) {
          socket.destroy();
          resolve({ status: res.statusCode!, body: "", headers: res.headers });
          return;
        }
        const req = request({
          createConnection: () => connect({ socket, servername: hostname, ca: readFileSync(join(dir, "cert.pem")) }),
          method: options.method ?? (options.model ? "POST" : "GET"), path,
          headers: { host: hostname, ...(options.model ? { authorization: bearer, "content-type": "application/json" } : {}), ...options.headers },
        }, (response) => {
          let body = "";
          response.setEncoding("utf8");
          response.on("data", (s) => { body += s; });
          response.on("end", () => resolve({ status: response.statusCode!, body, headers: response.headers }));
          response.on("error", reject);
        });
        req.on("error", reject);
        req.end(options.model ? JSON.stringify({ model: options.model }) : undefined);
      });
      tunnel.end();
    });
  }
  return { auth, bearer, calls, denials, send, preflight: proxy.preflight };
}

describe("host egress policy", () => {
  it("only dials a pinned public IPv4 address and rejects mixed or non-public DNS answers", () => {
    expect(publicAddress(["1.1.1.1", "8.8.8.8"])).toBe("1.1.1.1");
    expect(() => publicAddress([])).toThrow();
    for (const ip of [
      "0.0.0.0", "10.1.2.3", "100.64.1.2", "127.8.1.2", "169.254.169.254", "172.16.1.1", "172.31.255.254",
      "192.168.0.1", "198.18.0.1", "224.0.0.1", "255.255.255.255", "::1", "fd00::1", "::ffff:127.0.0.1",
    ]) expect(() => publicAddress(["1.1.1.1", ip])).toThrow();
  });

  it("fails closed on invalid credentials and ambiguous or non-HTTPS destinations without echoing input", async () => {
    for (const invalid of [
      { authJson: `invalid-${key}` }, { authJson: "{}" }, { model: "other/model" },
      { authJson: JSON.stringify({ "opencode-go": { type: "api_key", key: `!${key}` } }) },
      { publicUrl: "http://console.example.org" }, { publicUrl: `https://user:${key}@example.org` },
      { registryHosts: "*.example.org" }, { registryHosts: "localhost" }, { registryHosts: "127.0.0.1" },
      { registryHosts: "registry.example.org:444" }, { registryHosts: "opencode.ai" },
    ]) {
      await expect(startEgress(tempDir(), { ...config, ...invalid }, () => {})).rejects.toThrow(/^Invalid sandbox configuration$/);
    }
  });

  it("injects only on a matching model POST, preserves SSE and scrubs split credentials and response headers", async () => {
    const f = await fixture({}, async () => reply([
      `data: ☀ ${key.slice(0, 4)}`, key.slice(4), ` ${key}\n\ndata: [DONE]\n\n`,
    ], { "content-type": "text/event-stream; charset=utf-8", "set-cookie": [`key=${key}`], "x-debug": key }));
    await f.preflight(new AbortController().signal);
    expect(resolve4).not.toHaveBeenCalled();
    expect(get).not.toHaveBeenCalled();
    expect(Object.keys(JSON.parse(f.auth))).toEqual(["opencode-go"]);
    expect(f.auth).not.toContain(key);
    expect(f.auth).not.toContain(refresh);
    const response = await f.send(opencode, inference, {
      model: "kimi-k3.1-pro", headers: { "x-opencode-session": "session", cookie: "drop", "x-api-key": "drop" },
    });
    expect(response.status).toBe(200);
    expect(response.body).toBe("data: ☀ [REDACTED] [REDACTED]\n\ndata: [DONE]\n\n");
    expect(JSON.stringify(response)).not.toContain(key);
    expect(response.headers["content-type"]).toBe("text/event-stream");
    expect(f.calls[0]).toMatchObject({
      hostname: opencode, path: inference, headers: { authorization: `Bearer ${key}`, "x-opencode-session": "session" },
    });
    expect(JSON.stringify(f.calls[0]!.headers)).not.toContain("drop");
  });

  it("does not dial for unlisted endpoints, mismatched authorities, missing decoys or a different model", async () => {
    const f = await fixture();
    for (const host of ["example.org", "opencode.ai.example.org", "127.0.0.1", "10.2.3.4", "169.254.169.254", "[::1]", copilot]) {
      expect((await f.send(host)).status).toBe(403);
    }
    const model = "kimi-k3.1-pro";
    const rejected: Parameters<typeof f.send>[2][] = [
      { model, port: 8443 }, { model, headers: { host: "example.org" } }, { model, headers: { authorization: "Bearer bogus" } },
      { model: "unlisted" }, {},
    ];
    for (const options of rejected) expect((await f.send(opencode, inference, options)).status).toBe(403);
    expect((await f.send(opencode, `/other?private=${key}`, { model })).status).toBe(403);
    expect(f.calls).toHaveLength(0);
    expect(f.denials).toContain("destination");
    expect(f.denials).toContain("request");
    expect(f.denials.every((code) => ["destination", "request"].includes(code))).toBe(true);
  });

  it("only allows public health reads and explicitly enabled registry reads without credentials", async () => {
    const f = await fixture({ registryHosts: "registry.npmjs.org" });
    const headers = { authorization: f.bearer, cookie: "private" };
    expect((await f.send("console.example.org", "/healthz", { headers })).status).toBe(200);
    expect((await f.send("registry.npmjs.org", "/pkg", { headers })).status).toBe(200);
    expect((await f.send("registry.npmjs.org", "/pkg", { method: "PUT" })).status).toBe(403);
    expect((await f.send("console.example.org", "/api/runs")).status).toBe(403);
    expect(f.calls).toHaveLength(2);
    for (const call of f.calls) {
      expect(call.headers.authorization).toBeUndefined();
      expect(call.headers.cookie).toBeUndefined();
    }
  });

  it("refreshes Copilot on the host, reuses the access token, and keeps both tokens out of Pi", async () => {
    const token = "fixture-access;proxy-ep=proxy.business.githubcopilot.com;end";
    const f = await fixture({ model: "github-copilot/gpt-6.3-astra" }, async (call) =>
      call.hostname === "api.github.com"
        ? reply([JSON.stringify({ token, expires_at: Math.floor(Date.now() / 1000) + 1800 })])
        : reply([token, refresh]));
    expect(f.auth).not.toContain("refresh");
    expect(f.auth).not.toContain("old-access");
    expect((await f.send("api.github.com", "/copilot_internal/v2/token")).status).toBe(403);
    expect((await f.send("cloudflare-dns.com", "/dns-query?name=api.github.com&type=A")).status).toBe(403);
    expect((await f.send("1.1.1.1")).status).toBe(403);
    expect(get).not.toHaveBeenCalled();
    for (let i = 0; i < 2; i++) {
      const response = await f.send(copilot, "/responses", { model: "gpt-6.3-astra" });
      expect(response.body).toBe("[REDACTED][REDACTED]");
    }
    expect(f.calls).toHaveLength(3);
    expect(f.calls[0]).toMatchObject({
      hostname: "api.github.com", path: "/copilot_internal/v2/token", headers: { authorization: `Bearer ${refresh}` },
    });
    expect(f.calls[1]).toMatchObject({ hostname: "api.business.githubcopilot.com", headers: { authorization: `Bearer ${token}` } });
  });

  it("preflights the Copilot routes without sending credentials or a model request", async () => {
    resolve4.mockImplementation(async (name: string) => name === "api.github.com." ? ["127.0.0.1"] : ["140.82.112.21"]);
    const f = await fixture({ model: "github-copilot/gpt-6.3-astra" });
    await f.preflight(new AbortController().signal);
    expect(get).toHaveBeenCalledOnce();
    expect(resolve4).toHaveBeenCalledExactlyOnceWith(`${copilot}.`);
    expect(f.calls).toHaveLength(0);
    expect(f.denials).toEqual([]);
  });

  it("checks only the selected inference host for a Copilot API key and reports a safe preflight failure", async () => {
    resolve4.mockRejectedValueOnce(new Error(`private DNS message ${key}`));
    const f = await fixture({
      model: "github-copilot/gemini-4-neon",
      authJson: JSON.stringify({ "github-copilot": { type: "api_key", key } }),
    });
    await expect(f.preflight(new AbortController().signal)).rejects.toThrow(/^Sandbox DNS check failed \(copilot-individual: dns-error\)$/);
    expect(resolve4).toHaveBeenCalledExactlyOnceWith(`${copilot}.`);
    expect(get).not.toHaveBeenCalled();
    expect(f.denials).toEqual(["upstream: copilot-individual: dns-error"]);
    expect(f.calls).toHaveLength(0);
  });

  it("reports a blocked token exchange separately and stops before inference", async () => {
    get.mockImplementationOnce(dnsReply(githubAnswer("10.2.3.4")));
    const f = await fixture({ model: "github-copilot/gpt-6.3-astra" }, requestPublic);
    await expect(f.preflight(new AbortController().signal)).rejects.toThrow(/copilot-token: private/);
    expect(f.calls).toHaveLength(0);
    expect(f.denials).toEqual(["address: copilot-token: private"]);
  });

  it("revalidates token DNS after preflight and keeps an address refusal out of the response body", async () => {
    resolve4.mockResolvedValue(["140.82.112.21"]);
    const f = await fixture({ model: "github-copilot/gpt-6.3-astra" }, requestPublic);
    await f.preflight(new AbortController().signal);
    get.mockImplementationOnce(dnsReply(githubAnswer("127.0.0.1")));
    const result = await f.send(copilot, "/responses", { model: "gpt-6.3-astra" });
    expect(result).toMatchObject({ status: 403, body: "" });
    expect(f.calls).toHaveLength(1);
    expect(get).toHaveBeenCalledTimes(2);
    expect(f.denials).toEqual(["address: copilot-token: loopback"]);
  });

  it("checks the cached plan host and distinguishes a provider 403 from a DNS refusal", async () => {
    const access = "fixture-token;proxy-ep=proxy.enterprise.githubcopilot.com;end";
    resolve4.mockResolvedValue(["140.82.112.21"]);
    const f = await fixture({
      model: "github-copilot/gpt-6.3-astra",
      authJson: JSON.stringify({ "github-copilot": { type: "oauth", refresh, access, expires: Date.now() + 360_000 } }),
    }, async () => reply([access], {}, 403));
    await f.preflight(new AbortController().signal);
    expect(get).toHaveBeenCalledOnce();
    expect(resolve4).toHaveBeenCalledExactlyOnceWith("api.enterprise.githubcopilot.com.");
    expect(await f.send(copilot, "/responses", { model: "gpt-6.3-astra" })).toMatchObject({ status: 403, body: "" });
    expect(f.calls[0]).toMatchObject({ hostname: "api.enterprise.githubcopilot.com", endpoint: "copilot-enterprise" });
    expect(f.denials).toEqual([]);
  });

  it("rechecks the inference host selected on refresh even after a successful DNS check", async () => {
    resolve4.mockResolvedValue(["140.82.112.21"]);
    const token = "fixture-token;proxy-ep=proxy.business.githubcopilot.com;end";
    const f = await fixture({ model: "github-copilot/gpt-6.3-astra" }, async (call) =>
      call.hostname === "api.github.com"
        ? reply([JSON.stringify({ token, expires_at: Math.floor(Date.now() / 1000) + 1800 })])
        : requestPublic(call));
    await f.preflight(new AbortController().signal);
    resolve4.mockResolvedValueOnce(["140.82.112.21", "169.254.169.254"]);
    const result = await f.send(copilot, "/responses", { model: "gpt-6.3-astra" });
    expect(result).toMatchObject({ status: 403, body: "" });
    expect(resolve4).toHaveBeenLastCalledWith("api.business.githubcopilot.com.");
    expect(f.denials).toEqual(["address: copilot-business: mixed"]);
  });

  it("rejects arbitrary Copilot endpoints and never relays redirects, encoded bodies or upstream errors", async () => {
    const f = await fixture({ model: "github-copilot/gemini-4-neon" }, async () => reply([
      JSON.stringify({ token: "token;proxy-ep=proxy.unlisted.org;", expires_at: Date.now() / 1000 + 1800 }),
    ]));
    expect((await f.send(copilot, "/chat/completions", { model: "gemini-4-neon" })).status).toBe(502);
    expect(f.calls).toHaveLength(1);
    const responses = [reply([key], { location: "https://unlisted.org" }, 307), reply([key], { "content-encoding": "gzip" })];
    const g = await fixture({}, async () => {
      const result = responses.shift();
      if (!result) throw new Error(key);
      return result;
    });
    for (let i = 0; i < 3; i++) {
      const response = await g.send(opencode, inference, { model: "kimi-k3.1-pro" });
      expect(response.status).toBe(502);
      expect(JSON.stringify(response)).not.toContain(key);
    }
    expect(g.calls).toHaveLength(3);
    expect(g.denials.join()).not.toContain(key);
  });
});
