import { lookup, Resolver } from "node:dns/promises";
import type { IncomingHttpHeaders } from "node:http";
import { request } from "node:https";
import { BlockList, isIPv4 } from "node:net";
import type { Readable } from "node:stream";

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

// Query the fixed Copilot name as an absolute DNS name, without OS host aliases
// or search suffixes. Each request owns its resolver so cancellation is local.
async function copilotAddresses(hostname: string, signal: AbortSignal) {
  const resolver = new Resolver({ timeout: 1_500, tries: 2 });
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(5_000)]);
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
      ? await copilotAddresses(hostname, signal)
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
