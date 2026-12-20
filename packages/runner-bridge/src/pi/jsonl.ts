import { EVENT_LIMITS } from "@agent-actions-console/protocol";

export type JsonlParseErrorKind =
  | "malformed_json"
  | "invalid_utf8"
  | "not_object"
  | "oversized_record"
  | "truncated";

export interface JsonlParseError {
  kind: JsonlParseErrorKind;
  message: string;
  lineBytes: number;
}

export type JsonlRecord = Record<string, unknown>;

export type JsonlDecodeResult =
  | { ok: true; record: JsonlRecord }
  | { ok: false; error: JsonlParseError };

const LF = 0x0a;
const CR = 0x0d;
const EMPTY = new Uint8Array(0);
const encoder = new TextEncoder();

function concatBytes(a: Uint8Array, b: Uint8Array): Uint8Array {
  if (a.byteLength === 0) return b;
  if (b.byteLength === 0) return a;
  const out = new Uint8Array(a.byteLength + b.byteLength);
  out.set(a, 0);
  out.set(b, a.byteLength);
  return out;
}

/**
 * Strict LF-delimited JSONL decoder.
 *
 * Splits only on byte 0x0A and strips at most one trailing CR (CRLF tolerance).
 * U+2028/U+2029 and all other Unicode content stay inside the current record.
 * Malformed records are reported and skipped without losing later records.
 */
export class StrictJsonlDecoder {
  private pending: Uint8Array = EMPTY;
  private discardingOversized = false;
  private readonly maxRecordBytes: number;
  private readonly decoder = new TextDecoder("utf-8", { fatal: true });

  constructor(maxRecordBytes: number = EVENT_LIMITS.maxRecordBytes) {
    this.maxRecordBytes = maxRecordBytes;
  }

  push(chunk: Uint8Array | string): JsonlDecodeResult[] {
    const results: JsonlDecodeResult[] = [];
    let data = typeof chunk === "string" ? encoder.encode(chunk) : chunk;
    if (data.byteLength === 0) return results;

    if (this.discardingOversized) {
      const lf = data.indexOf(LF);
      if (lf === -1) return results;
      this.discardingOversized = false;
      data = data.subarray(lf + 1);
      if (data.byteLength === 0) return results;
    }

    const combined = concatBytes(this.pending, data);
    let start = 0;

    for (;;) {
      const lf = combined.indexOf(LF, start);
      if (lf === -1) break;
      let line = combined.subarray(start, lf);
      if (line.byteLength > 0 && line[line.byteLength - 1] === CR) {
        line = line.subarray(0, line.byteLength - 1);
      }
      const result = this.parseLine(line);
      if (result !== null) results.push(result);
      start = lf + 1;
    }

    const rest = combined.subarray(start);
    if (rest.byteLength > this.maxRecordBytes) {
      results.push({
        ok: false,
        error: {
          kind: "oversized_record",
          message: `JSONL record exceeds ${this.maxRecordBytes} bytes`,
          lineBytes: rest.byteLength,
        },
      });
      this.pending = EMPTY;
      this.discardingOversized = true;
    } else {
      this.pending = rest.byteLength === 0 ? EMPTY : rest.slice();
    }

    return results;
  }

  finish(): JsonlDecodeResult[] {
    const results: JsonlDecodeResult[] = [];
    if (!this.discardingOversized && this.pending.byteLength > 0) {
      results.push({
        ok: false,
        error: {
          kind: "truncated",
          message: "Stream ended with an unterminated JSONL record",
          lineBytes: this.pending.byteLength,
        },
      });
    }
    this.pending = EMPTY;
    this.discardingOversized = false;
    return results;
  }

  private parseLine(line: Uint8Array): JsonlDecodeResult | null {
    if (line.byteLength === 0) return null;
    if (line.byteLength > this.maxRecordBytes) {
      return {
        ok: false,
        error: {
          kind: "oversized_record",
          message: `JSONL record exceeds ${this.maxRecordBytes} bytes`,
          lineBytes: line.byteLength,
        },
      };
    }

    let text: string;
    try {
      text = this.decoder.decode(line);
    } catch {
      return {
        ok: false,
        error: {
          kind: "invalid_utf8",
          message: "JSONL record is not valid UTF-8",
          lineBytes: line.byteLength,
        },
      };
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      const reason = error instanceof Error ? error.message : "invalid JSON";
      return {
        ok: false,
        error: {
          kind: "malformed_json",
          message: `Malformed JSONL record: ${reason}`,
          lineBytes: line.byteLength,
        },
      };
    }

    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return {
        ok: false,
        error: {
          kind: "not_object",
          message: "JSONL record must be a JSON object",
          lineBytes: line.byteLength,
        },
      };
    }

    return { ok: true, record: parsed as JsonlRecord };
  }
}

export function encodeJsonlRecord(record: unknown): string {
  const json = JSON.stringify(record);
  if (typeof json !== "string") {
    throw new TypeError("Record is not JSON-serializable");
  }
  // Escape Unicode line/paragraph separators so downstream text tools do not
  // accidentally treat them as record boundaries. They are valid inside JSON.
  const escaped = json.replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
  return `${escaped}\n`;
}
