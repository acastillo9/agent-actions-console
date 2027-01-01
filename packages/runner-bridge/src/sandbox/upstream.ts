import { lookup, Resolver } from "node:dns/promises";
import type { IncomingHttpHeaders, IncomingMessage } from "node:http";
import { get, request } from "node:https";
import { BlockList, isIPv4 } from "node:net";
import type { Readable } from "node:stream";
import { z } from "zod";

export interface DnsTarget {
  endpoint: "copilot-token" | "copilot-individual" | "copilot-business" | "copilot-enterprise"
    | "opencode" | "control" | "registry";
  hostname: string;
}

export interface Outbound extends DnsTarget {
  port: number;
  method: "GET" | "HEAD" | "POST";
  path: string;
  headers: Record<string, string>;
  body?: Buffer;
  signal: AbortSignal;
}

export type Exchange = (request: Outbound) => Promise<{
  status: number;
  headers: IncomingHttpHeaders;
  body: Readable;
}>;

function subnets(...ranges: [string, number][]) {
  const list = new BlockList();
  for (const [network, prefix] of ranges) list.addSubnet(network, prefix);
  return list;
}

const networks = [
  ["private", subnets(["10.0.0.0", 8], ["172.16.0.0", 12], ["192.168.0.0", 16])],
  ["loopback", subnets(["127.0.0.0", 8])],
  ["shared", subnets(["100.64.0.0", 10])],
  ["link-local", subnets(["169.254.0.0", 16])],
  ["reserved", subnets(
    ["0.0.0.0", 8], ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24],
    ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 3],
  )],
] as const;

// Only fixed labels may appear in diagnostics. DNS errors can contain hostnames and addresses.
type DnsIssue = (typeof networks)[number][0] | "empty" | "invalid" | "mixed" | "dns-error";
export type DnsDetail = `${DnsTarget["endpoint"]}: ${DnsIssue}`;

export class EgressDenied extends Error {
  constructor(readonly reason: "address" | "limit" | "request" | "upstream", readonly detail?: DnsDetail) {
    super(detail ? `Sandbox DNS check failed (${detail})` : reason);
  }
}

function addressKind(ip: string) {
  if (!isIPv4(ip)) return "invalid";
  return networks.find(([, list]) => list.check(ip))?.[0] ?? "public";
}

export function publicAddress(addresses: string[], endpoint?: DnsTarget["endpoint"]): string {
  const [first, ...rest] = addresses;
  if (first === undefined) throw new EgressDenied("address", endpoint ? `${endpoint}: empty` : undefined);
  const kind = addressKind(first);
  const problem = rest.some((ip) => addressKind(ip) !== kind) ? "mixed" : kind;
  if (problem !== "public") {
    throw new EgressDenied("address", endpoint ? `${endpoint}: ${problem}` : undefined);
  }
  return first;
}

export const COPILOT_TOKEN_HOST = "api.github.com";
const resolverHost = "cloudflare-dns.com";
const githubA = z.object({
  name: z.enum([COPILOT_TOKEN_HOST, `${COPILOT_TOKEN_HOST}.`]), type: z.literal(1),
});
const githubDnsResponse = z.object({
  Status: z.literal(0), TC: z.literal(false), Question: z.tuple([githubA]),
  Answer: z.array(githubA.extend({ data: z.string() })).max(16),
});

// Some hosted runners map api.github.com to loopback even for absolute A queries.
// The host makes a fixed DNS-over-HTTPS query. No caller-supplied names, headers,
// credentials or redirect targets enter this request or become guest routes.
function queryTokenDns(address: "1.1.1.1" | "1.0.0.1", signal: AbortSignal): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    get({
      hostname: address, port: 443, servername: resolverHost, rejectUnauthorized: true,
      agent: false, signal, maxHeaderSize: 8 * 1024,
      path: `/dns-query?name=${COPILOT_TOKEN_HOST}&type=A`,
      headers: { host: resolverHost, accept: "application/dns-json", "accept-encoding": "identity" },
    }, resolve).once("error", reject);
  });
}

const transientConnectionErrors = new Set([
  "ETIMEDOUT", "ECONNRESET", "ECONNREFUSED", "EHOSTUNREACH", "ENETUNREACH", "EPIPE",
]);

async function tokenAddresses(signal: AbortSignal): Promise<string[]> {
  // Reserve half the five-second deadline for Cloudflare's second address. Only
  // retry transport failures before headers. Never retry a response or a token request.
  const primary = AbortSignal.any([signal, AbortSignal.timeout(2_500)]);
  let response: IncomingMessage;
  try {
    response = await queryTokenDns("1.1.1.1", primary);
  } catch (error) {
    signal.throwIfAborted();
    const code = error instanceof Error && "code" in error ? error.code : undefined;
    const timedOut = primary.aborted && code === "ABORT_ERR";
    const transient = typeof code === "string" && transientConnectionErrors.has(code);
    if (!timedOut && !transient) throw error;
    response = await queryTokenDns("1.0.0.1", signal);
  }
  const limit = 16 * 1024;
  const encoding = response.headers["content-encoding"];
  const type = response.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase();
  if (response.statusCode !== 200 || type !== "application/dns-json" ||
      (encoding && encoding !== "identity") || Number(response.headers["content-length"]) > limit) {
    response.destroy();
    throw new Error("Invalid DNS response");
  }
  const body = await readBounded(response, limit);
  signal.throwIfAborted();
  if (!response.complete) throw new Error("Incomplete DNS response");
  const result = githubDnsResponse.parse(JSON.parse(body.toString("utf8")));
  return result.Answer.map((record) => record.data);
}

async function copilotAddresses({ hostname, endpoint }: DnsTarget, signal: AbortSignal) {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(5_000)]);
  if (endpoint === "copilot-token") {
    if (hostname !== COPILOT_TOKEN_HOST) throw new Error("Invalid token endpoint");
    return tokenAddresses(deadline);
  }
  // Inference uses the runner's configured DNS servers. Cancellation is local to this request.
  const resolver = new Resolver({ timeout: 1_500, tries: 2 });
  const cancel = () => resolver.cancel();
  deadline.addEventListener("abort", cancel, { once: true });
  try {
    const addresses = await resolver.resolve4(`${hostname}.`);
    deadline.throwIfAborted();
    return addresses;
  } finally {
    deadline.removeEventListener("abort", cancel);
  }
}

export async function resolvePublic({ hostname, endpoint }: DnsTarget, signal: AbortSignal): Promise<string> {
  let addresses: string[];
  try {
    signal.throwIfAborted();
    addresses = endpoint.startsWith("copilot-")
      ? await copilotAddresses({ hostname, endpoint }, signal)
      : (await lookup(hostname, { family: 4, all: true })).map((answer) => answer.address);
  } catch {
    throw new EgressDenied("upstream", `${endpoint}: dns-error`);
  }
  // No fallback resolver, cached preflight address or partial acceptance of a mixed answer.
  return publicAddress(addresses, endpoint);
}

/** Pin the vetted address for this one connection. TLS still authenticates the configured DNS name. */
export const requestPublic: Exchange = async (out) => {
  const address = await resolvePublic(out, out.signal);
  out.signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const req = request({
      hostname: address, port: out.port, servername: out.hostname, rejectUnauthorized: true,
      agent: false, method: out.method, path: out.path, signal: out.signal,
      headers: {
        ...out.headers,
        host: out.port === 443 ? out.hostname : `${out.hostname}:${out.port}`,
        "accept-encoding": "identity",
        ...(out.body ? { "content-length": String(out.body.length) } : {}),
      },
    }, (res) => resolve({ status: res.statusCode ?? 502, headers: res.headers, body: res }));
    req.on("error", reject);
    req.setTimeout(300_000, () => req.destroy(new Error("Upstream timeout")));
    req.end(out.body);
  });
};

export async function readBounded(stream: Readable, limit: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of stream) {
    bytes += chunk.length;
    if (bytes > limit) throw new EgressDenied("limit");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, bytes);
}
