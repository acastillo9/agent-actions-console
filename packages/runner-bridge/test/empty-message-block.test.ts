import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { createBridgeConfig } from "../src/config.js";
import { LocalRun } from "../src/run.js";

const ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const fakePi = join(ROOT, "tests/fixtures/fake-pi.ts");
const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("LocalRun empty assistant block handling", () => {
  it("skips empty thinking_end and text_end blocks while still emitting non-empty blocks", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "aac-empty-block-"));
    tempDirs.push(tempDir);
    const config = createBridgeConfig(
      {
        cwd: tempDir,
        piBin: fakePi,
        sessionDir: join(tempDir, "sessions"),
        port: 0,
      },
      process.cwd(),
    );
    const run = new LocalRun({ config, env: {} });
    const internals = run as unknown as {
      handleMessageUpdate: (event: Record<string, unknown>) => void;
      handleMessageEnd: (event: Record<string, unknown>) => void;
    };

    // Tool-only turn with empty thinking_end / text_end must not emit message_block_completed.
    internals.handleMessageUpdate({
      type: "message_update",
      assistantMessageEvent: { type: "thinking_end", contentIndex: 0, content: "" },
    });
    internals.handleMessageUpdate({
      type: "message_update",
      assistantMessageEvent: { type: "text_end", contentIndex: 1, content: "" },
    });
    internals.handleMessageEnd({
      type: "message_end",
      message: { role: "assistant", content: [], stopReason: "toolUse" },
    });

    expect(
      run
        .eventsSnapshot()
        .filter((e) => e.type === "message_block_completed" || e.type === "message_completed"),
    ).toHaveLength(0);

    // Non-empty blocks still emit normally.
    internals.handleMessageUpdate({
      type: "message_update",
      assistantMessageEvent: { type: "thinking_end", contentIndex: 0, content: "Inspecting code" },
    });
    internals.handleMessageEnd({
      type: "message_end",
      message: {
        role: "assistant",
        content: [{ type: "thinking", thinking: "Inspecting code" }],
        stopReason: "toolUse",
      },
    });

    const emitted = run
      .eventsSnapshot()
      .filter((e) => e.type === "message_block_completed" || e.type === "message_completed");
    expect(emitted.map((e) => e.type)).toEqual(["message_block_completed", "message_completed"]);
  });
});
