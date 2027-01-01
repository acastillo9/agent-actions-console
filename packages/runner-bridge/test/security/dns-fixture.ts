import { EventEmitter } from "node:events";
import { Readable } from "node:stream";

export function githubAnswer(...addresses: string[]) {
  const record = { name: "api.github.com.", type: 1 };
  return {
    Status: 0, TC: false, Question: [record],
    Answer: addresses.map((data) => ({ ...record, data })),
  };
}

export function dnsReply(
  packet: unknown,
  options: { statusCode?: number; headers?: Record<string, string>; complete?: boolean } = {},
) {
  return (_options: unknown, respond: (response: Readable) => void) => {
    const bytes = Buffer.from(typeof packet === "string" ? packet : JSON.stringify(packet));
    respond(Object.assign(Readable.from([bytes]), {
      statusCode: options.statusCode ?? 200,
      headers: { "content-type": "application/dns-json", ...options.headers },
      complete: options.complete ?? true,
    }));
    return new EventEmitter();
  };
}
