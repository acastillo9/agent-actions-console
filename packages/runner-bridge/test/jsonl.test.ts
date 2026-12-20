import { describe, expect, it } from "vitest";
import { StrictJsonlDecoder, encodeJsonlRecord, type JsonlDecodeResult } from "../src/pi/jsonl.js";

function records(results: JsonlDecodeResult[]): Record<string, unknown>[] {
  return results.filter((result) => result.ok).map((result) => (result.ok ? result.record : {}));
}

function errors(results: JsonlDecodeResult[]) {
  return results.filter((result) => !result.ok).map((result) => (result.ok ? null : result.error));
}

const encoder = new TextEncoder();

describe("StrictJsonlDecoder", () => {
  it("handles arbitrary byte splits", () => {
    const payload = `${JSON.stringify({ type: "one", value: "hello" })}\n${JSON.stringify({
      type: "two",
      value: 2,
    })}\n`;
    const bytes = encoder.encode(payload);
    for (let split = 0; split <= bytes.length; split += 1) {
      const decoder = new StrictJsonlDecoder();
      const out = [
        ...decoder.push(bytes.subarray(0, split)),
        ...decoder.push(bytes.subarray(split)),
        ...decoder.finish(),
      ];
      expect(records(out)).toEqual([
        { type: "one", value: "hello" },
        { type: "two", value: 2 },
      ]);
      expect(errors(out)).toEqual([]);
    }
  });

  it("handles one-byte-at-a-time multibyte UTF-8", () => {
    const decoder = new StrictJsonlDecoder();
    const text = JSON.stringify({ text: "Hola Andrés 👋 世界" }) + "\n";
    const bytes = encoder.encode(text);
    const out: JsonlDecodeResult[] = [];
    for (const byte of bytes) out.push(...decoder.push(new Uint8Array([byte])));
    out.push(...decoder.finish());
    expect(records(out)).toEqual([{ text: "Hola Andrés 👋 世界" }]);
    expect(errors(out)).toEqual([]);
  });

  it("does not split on U+2028 or U+2029 inside JSON strings", () => {
    const decoder = new StrictJsonlDecoder();
    const payload = `${JSON.stringify({ text: "a\u2028b\u2029c" })}\n${JSON.stringify({ next: true })}\n`;
    const out = [...decoder.push(encoder.encode(payload)), ...decoder.finish()];
    expect(records(out)).toEqual([{ text: "a\u2028b\u2029c" }, { next: true }]);
    expect(errors(out)).toEqual([]);
  });

  it("preserves escaped embedded newlines and rejects raw embedded newlines as malformed lines", () => {
    const decoder = new StrictJsonlDecoder();
    const escaped = `${JSON.stringify({ text: "line1\nline2" })}\n`;
    expect(records(decoder.push(escaped))).toEqual([{ text: "line1\nline2" }]);

    const rawNewline = '{"text":"line1\nline2"}\n';
    const out = decoder.push(rawNewline);
    // Splitting only on LF means the raw newline breaks the JSON record, which is reported.
    expect(errors(out).length).toBeGreaterThan(0);
  });

  it("tolerates CRLF and strips one CR", () => {
    const decoder = new StrictJsonlDecoder();
    const out = [
      ...decoder.push('{"a":1}\r\n'),
      ...decoder.push('{"b":2}\r\n'),
      ...decoder.finish(),
    ];
    expect(records(out)).toEqual([{ a: 1 }, { b: 2 }]);
    expect(errors(out)).toEqual([]);
  });

  it("recovers after malformed JSON and non-object records", () => {
    const decoder = new StrictJsonlDecoder();
    const out = [
      ...decoder.push("not json\n"),
      ...decoder.push("[1,2,3]\n"),
      ...decoder.push('{"ok":true}\n'),
      ...decoder.finish(),
    ];
    expect(errors(out).map((error) => error?.kind)).toEqual(["malformed_json", "not_object"]);
    expect(records(out)).toEqual([{ ok: true }]);
  });

  it("reports invalid UTF-8 and continues", () => {
    const decoder = new StrictJsonlDecoder();
    const bad = new Uint8Array([0xff, 0xfe, 0x0a]);
    const out = [...decoder.push(bad), ...decoder.push('{"ok":1}\n')];
    expect(errors(out).map((error) => error?.kind)).toEqual(["invalid_utf8"]);
    expect(records(out)).toEqual([{ ok: 1 }]);
  });

  it("drops oversized records without losing later records", () => {
    const decoder = new StrictJsonlDecoder(64);
    const big = encoder.encode(`{"big":"${"x".repeat(200)}"}\n`);
    const out: JsonlDecodeResult[] = [];
    // Feed in chunks so the decoder has to discard an oversized partial record.
    for (let i = 0; i < big.length; i += 16) {
      out.push(...decoder.push(big.subarray(i, i + 16)));
    }
    out.push(...decoder.push('{"ok":2}\n'));
    out.push(...decoder.finish());
    expect(errors(out).map((error) => error?.kind)).toEqual(["oversized_record"]);
    expect(records(out)).toEqual([{ ok: 2 }]);
  });

  it("ignores blank lines and reports unterminated trailing records on finish", () => {
    const decoder = new StrictJsonlDecoder();
    const out = [...decoder.push('\n\r\n{"a":1}\n{"partial":'), ...decoder.finish()];
    expect(records(out)).toEqual([{ a: 1 }]);
    expect(errors(out).map((error) => error?.kind)).toEqual(["truncated"]);
    expect(decoder.finish()).toEqual([]);
  });

  it("encodes strict LF records and escapes Unicode line separators", () => {
    const line = encodeJsonlRecord({ text: "a\u2028b\u2029c", newline: "x\ny" });
    expect(line.endsWith("\n")).toBe(true);
    expect(line.indexOf("\n")).toBe(line.length - 1);
    expect(line).toContain("\\u2028");
    expect(line).toContain("\\u2029");
    expect(line).toContain("\\n");
    expect(JSON.parse(line.trim())).toEqual({ text: "a\u2028b\u2029c", newline: "x\ny" });
    expect(() => encodeJsonlRecord(undefined)).toThrow(TypeError);
  });
});
