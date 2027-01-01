import { lookup } from "node:dns/promises";
import type { IncomingHttpHeaders } from "node:http";
import { request } from "node:https";
import { BlockList, isIPv4 } from "node:net";
import type { Readable } from "node:stream";

export interface Outbound {
  hostname: string;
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

export class EgressDenied extends Error {
  constructor(readonly reason: "address" | "limit" | "request") {
    super(reason);
  }
}

// Use A records only. In particular, never pass mapped IPv6, link-local or
// alternative numeric host representations to a second resolver.
const special = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
  ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24],
  ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24],
  ["203.0.113.0", 24], ["224.0.0.0", 3],
] as const) special.addSubnet(network, prefix);

export function publicAddress(addresses: string[]): string {
  if (!addresses[0] || addresses.some((ip) => !isIPv4(ip) || special.check(ip))) {
    throw new EgressDenied("address");
  }
  return addresses[0];
}

/** Pin the vetted address for this one connection. TLS still authenticates the configured DNS name. */
export const requestPublic: Exchange = async (out) => {
  const answers = await lookup(out.hostname, { family: 4, all: true });
  const address = publicAddress(answers.map((answer) => answer.address));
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
