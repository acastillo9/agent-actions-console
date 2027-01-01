import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { chmodSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createServer as createTlsServer } from "node:https";
import { Socket } from "node:net";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { providerFor } from "./provider.js";
import { EgressDenied, readBounded, requestPublic, resolvePublic, type DnsDetail, type Exchange, type Outbound } from "./upstream.js";

export interface EgressConfig {
  model?: string;
  authJson?: string;
  publicUrl?: string;
  registryHosts?: string;
}

export type Denial = "destination" | "request" | "address" | "limit" | "upstream";
export type DenialListener = (code: Denial, detail?: DnsDetail) => void;
type Route = { hostname: string; port: number } & (
  | { kind: "provider"; provider: ReturnType<typeof providerFor> }
  | { kind: "control"; healthPaths: string[] }
  | { kind: "registry" }
);

function routesFor(config: EgressConfig) {
  try {
    const provider = providerFor(config.model, config.authJson);
    const routes: Route[] = [{ kind: "provider", hostname: provider.hostname, port: 443, provider }];
    if (config.publicUrl !== undefined) {
      const url = new URL(config.publicUrl);
      if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash || url.port === "0") {
        throw new Error();
      }
      const base = url.pathname.replace(/\/+$/, "");
      routes.push({
        kind: "control", hostname: url.hostname, port: Number(url.port || 443),
        healthPaths: [`${base}/healthz`, `${base}/readyz`],
      });
    }
    if (config.registryHosts) {
      const names = config.registryHosts.split(",");
      if (names.length > 8) throw new Error();
      for (const name of names) routes.push({ kind: "registry", hostname: name.trim().toLowerCase(), port: 443 });
    }
    const seen = new Set<string>();
    for (const { hostname } of routes) {
      if (hostname.length > 253 || seen.has(hostname) || hostname.endsWith(".localhost") ||
          !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(hostname)) throw new Error();
      seen.add(hostname);
    }
    return { routes, auth: provider.auth, dnsTargets: provider.dnsTargets };
  } catch {
    // URL/JSON parser errors can include portions of their input.
    throw new Error("Invalid sandbox configuration");
  }
}

/** Only the short-lived public certificate is mounted in the namespace. */
function certificate(dir: string, routes: Route[]) {
  const path = join(dir, "tls.key");
  const cert = join(dir, "cert.pem");
  try {
    execFileSync("/usr/bin/openssl", [
      "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "1",
      "-subj", "/CN=aac-egress", "-addext", `subjectAltName=${routes.map((r) => `DNS:${r.hostname}`).join(",")}`,
      "-keyout", path, "-out", cert,
    ], { cwd: dir, env: { PATH: "/usr/bin:/bin" }, stdio: "ignore", timeout: 5000 });
    return { key: readFileSync(path), cert: readFileSync(cert) };
  } finally {
    rmSync(path, { force: true });
  }
}

function matchesHost(req: IncomingMessage, { hostname, port }: Route): boolean {
  const host = req.headers.host;
  return req.headersDistinct.host?.length === 1 && (host === `${hostname}:${port}` || (port === 443 && host === hostname));
}

async function outbound(route: Route, req: IncomingMessage, exchange: Exchange, signal: AbortSignal) {
  const { hostname, port } = route;
  const { method, url: path } = req;
  if (!matchesHost(req, route) || !path?.startsWith("/") || path.startsWith("//") || /[\\#]/.test(path)) {
    throw new EgressDenied("request");
  }
  // Reconstruct the request. Never relay client framing, forwarding headers,
  // cookies, alternate auth headers or an absolute-form request target.
  const headers: Record<string, string> = {};
  if (req.headers.accept) headers.accept = req.headers.accept;
  if (route.kind !== "provider") {
    if ((method !== "GET" && method !== "HEAD") || (route.kind === "control" && !route.healthPaths.includes(path))) {
      throw new EgressDenied("request");
    }
    const call: Outbound = { endpoint: route.kind, hostname, port, path, method, headers, signal };
    return { call, secrets: [] };
  }
  const { provider } = route;
  if (method !== "POST" || path !== provider.path || req.headersDistinct.authorization?.length !== 1 ||
      req.headers.authorization !== `Bearer ${provider.decoy}` || req.headers["content-encoding"] ||
      req.headers["content-type"]?.split(";")[0] !== "application/json") {
    throw new EgressDenied("request");
  }
  const limit = 16 * 1024 * 1024;
  if (Number(req.headers["content-length"]) > limit) throw new EgressDenied("limit");
  const body = await readBounded(req, limit);
  try {
    if (JSON.parse(body.toString("utf8"))?.model !== provider.id) throw new Error();
  } catch {
    throw new EgressDenied("request");
  }
  headers["content-type"] = "application/json";
  for (const name of ["x-opencode-session", "x-initiator", "openai-intent", "copilot-vision-request", "x-client-request-id"]) {
    const value = req.headers[name];
    if (typeof value === "string") headers[name] = value;
  }
  const auth = await provider.authorize(exchange, signal);
  const call: Outbound = {
    ...auth.target, port, path, method, headers: { ...headers, ...auth.headers }, body, signal,
  };
  return { call, secrets: auth.secrets };
}

/** Keep a bounded suffix across chunks. A credential cannot contain a newline,
 * so complete SSE lines can be released immediately. Latin-1 preserves every byte. */
async function* scrub(source: AsyncIterable<Buffer>, secrets: string[]) {
  const patterns = [...new Set(secrets.flatMap((s) => [s, encodeURIComponent(s)]))].sort((a, b) => b.length - a.length);
  const hold = (patterns[0]?.length ?? 1) - 1;
  let pending = "";
  let bytes = 0;
  for await (const chunk of source) {
    bytes += chunk.length;
    if (bytes > 128 * 1024 * 1024) throw new EgressDenied("limit");
    if (!patterns.length) {
      yield chunk;
      continue;
    }
    pending += chunk.toString("latin1");
    for (const value of patterns) pending = pending.replaceAll(value, "[REDACTED]");
    const end = Math.max(pending.lastIndexOf("\n") + 1, pending.length - hold);
    if (end > 0) yield Buffer.from(pending.slice(0, end), "latin1");
    pending = pending.slice(end);
  }
  if (pending) yield Buffer.from(pending, "latin1");
}

async function forward(route: Route, req: IncomingMessage, res: ServerResponse, exchange: Exchange) {
  const controller = new AbortController();
  res.once("close", () => {
    if (!res.writableFinished) controller.abort();
  });
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15 * 60_000)]);
  const { call, secrets } = await outbound(route, req, exchange, signal);
  const { status, headers, body } = await exchange(call);
  const encoding = headers["content-encoding"];
  if (status < 200 || status >= 300 || (encoding && encoding !== "identity")) {
    body.destroy();
    // No redirects, opaque compression, upstream error text, cookies, trailers
    // or reason phrases cross the boundary. Preserve retry semantics on 4xx/5xx.
    if (status >= 400 && status < 600) {
      res.writeHead(status).end();
      return;
    }
    throw new Error("Invalid upstream response");
  }
  const type = headers["content-type"]?.split(";")[0];
  const contentType = type === "text/event-stream" ? type
    : type?.endsWith("json") ? "application/json" : "application/octet-stream";
  res.writeHead(status, { "content-type": contentType });
  await pipeline(body, (source) => scrub(source, secrets), res, { signal });
}

/** A CONNECT is terminated here, never spliced into an opaque TCP tunnel. Each
 * TLS listener is bound to the CONNECT authority for the entire connection. */
export async function startEgress(
  dir: string, config: EgressConfig, onDenied: DenialListener, exchange: Exchange = requestPublic,
) {
  const { routes, auth, dnsTargets } = routesFor(config);
  const preflight = async (signal: AbortSignal) => {
    for (const target of dnsTargets) {
      try {
        await resolvePublic(target, signal);
      } catch (error) {
        if (!(error instanceof EgressDenied)) throw new Error("Sandbox DNS check failed");
        onDenied(error.reason, error.detail);
        throw error;
      }
    }
  };
  const tls = certificate(dir, routes);
  writeFileSync(join(dir, "auth.json"), auth, { mode: 0o600, flag: "wx" });
  const sockets = new Set<Socket>();
  const server = createServer((_req, res) => {
    onDenied("destination");
    res.writeHead(403, { connection: "close" }).end();
  });
  server.maxConnections = 32;
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.setTimeout(30_000, () => socket.destroy());
  });
  const targets = new Map(routes.map((route) => {
    const target = createTlsServer({ ...tls, handshakeTimeout: 10_000, requestTimeout: 30_000 }, (req, res) => {
      void forward(route, req, res, exchange).catch((error: unknown) => {
        const code = error instanceof EgressDenied ? error.reason : "upstream";
        onDenied(code, error instanceof EgressDenied ? error.detail : undefined);
        if (res.headersSent) res.destroy();
        else res.writeHead(code === "upstream" ? 502 : 403, { connection: "close" }).end();
      });
    });
    target.maxRequestsPerSocket = 1;
    target.setTimeout(300_000);
    const authority: string = `${route.hostname}:${route.port}`;
    return [authority, { target, route }] as const;
  }));
  server.on("connect", (req, socket, head) => {
    const match = targets.get(req.url ?? "");
    if (!match || !matchesHost(req, match.route)) {
      onDenied("destination");
      socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      return;
    }
    if (socket instanceof Socket) socket.setTimeout(0);
    socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    if (head.length) socket.unshift(head);
    match.target.emit("connection", socket);
  });
  const close = () => {
    server.close();
    for (const socket of sockets) socket.destroy();
  };
  const socketPath = join(dir, "egress.sock");
  try {
    server.listen(socketPath);
    await once(server, "listening");
    chmodSync(socketPath, 0o600);
    return { close, preflight };
  } catch (error) {
    close();
    throw error;
  }
}
