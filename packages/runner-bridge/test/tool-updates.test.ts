import { tmpdir } from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createBridgeConfig } from "../src/config.js";
import { LocalRun } from "../src/run.js";

function stream(env: NodeJS.ProcessEnv = {}) {
  vi.useFakeTimers();
  const config = createBridgeConfig({ cwd: tmpdir(), sessionDir: tmpdir() }, process.cwd());
  const run = new LocalRun({ config, env });
  const pi = run as unknown as { onPiEvent(event: Record<string, unknown>): void };
  const emit = (action: string, toolCallId: string, value?: unknown) =>
    pi.onPiEvent({
      type: `tool_execution_${action}`,
      toolName: "stream",
      toolCallId,
      partialResult: value,
      result: value,
    });
  const updates = () => run.eventsSnapshot().filter((event) => event.type === "tool_update");
  return { run, emit, updates };
}

afterEach(() => { vi.useRealTimers(); });

describe("LocalRun streaming tool previews", () => {
  it("samples independently before sequencing and releases the throttle on end", () => {
    const { run, emit, updates } = stream();
    emit("start", "a");
    emit("start", "b");
    emit("update", "a", "first");
    vi.advanceTimersByTime(499);
    emit("update", "a", "ignored");
    emit("update", "b", "parallel");
    vi.advanceTimersByTime(1);
    emit("update", "a", "next");
    expect(updates().map((event) => event.payload.toolCallId)).toEqual(["a", "b", "a"]);
    emit("update", "a", "not queued");
    const result = "complete result ".repeat(360);
    emit("end", "a", result);
    emit("start", "a");
    emit("update", "a", "new call");
    vi.advanceTimersByTime(1_000);
    expect(updates().map((event) => event.payload.partialResult)).toEqual([
      "first", "parallel", "next", "new call",
    ]);
    const events = run.eventsSnapshot();
    expect(events.find((event) => event.type === "tool_end")?.payload.result).toBe(result);
    expect(events.map((event) => event.sequence)).toEqual(events.map((_, i) => i + 1));
  });

  it("redacts before taking a Unicode-safe, JSON byte-bounded tail of cumulative output", () => {
    const secret = "synthetic-secret-" + "sensitive".repeat(300);
    const { emit, updates } = stream({ TEST_TOKEN: secret });
    emit("update", "a", "old".repeat(5_000) + secret + " latest");
    emit("update", "b", { text: '💬\n"\\'.repeat(1_000) + " tail" });
    for (const event of updates()) {
      const preview = String(event.payload.partialResult);
      expect(Buffer.byteLength(JSON.stringify(preview))).toBeLessThanOrEqual(1_024);
      expect(preview).toContain("[truncated]");
      expect(preview).not.toContain("sensitive");
      expect(Buffer.from(preview).toString("utf8")).toBe(preview);
    }
    expect(String(updates()[0]?.payload.partialResult).endsWith("[REDACTED] latest")).toBe(true);
    expect(String(updates()[1]?.payload.partialResult).endsWith(' tail"}')).toBe(true);
  });

  it("redacts configured quotes, backslashes and newlines in structured tails before truncation", () => {
    const escaped = 'demo"value\\example\ncanary';
    const crossing = `prefix\n${"boundary-canary".repeat(150)}`;
    const { emit, updates } = stream({ DEMO_KEY: escaped, DEMO_SECRET: crossing });
    emit("update", "joined", { content: [{ text: "p".repeat(13_000) + crossing + " " + escaped + " done" }] });
    const preview = String(updates()[0]?.payload.partialResult);
    expect(preview).not.toContain("canary");
    expect(preview).toContain("[REDACTED] [REDACTED] done");
    expect(Buffer.byteLength(JSON.stringify(preview))).toBeLessThanOrEqual(1024);
  });

  it("cuts serialized burst update bytes by at least 75% without losing the final result", () => {
    const { run, emit, updates } = stream();
    let output = "";
    let legacyBytes = 0;
    emit("start", "streaming");
    for (let i = 0; i < 100; i++) {
      output += "abcdefghij".repeat(10);
      legacyBytes += Buffer.byteLength(output);
      emit("update", "streaming", output);
      vi.advanceTimersByTime(25);
    }
    emit("end", "streaming", output);
    expect(Buffer.byteLength(JSON.stringify(updates())) * 4).toBeLessThanOrEqual(legacyBytes);
    expect(updates()).toHaveLength(5);
    expect(run.eventsSnapshot().at(-1)).toMatchObject({ type: "tool_end", payload: { result: output } });
  });
});
