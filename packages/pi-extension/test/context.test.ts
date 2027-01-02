import { createApprovalState } from "../src/approvals.ts";
import { describe, expect, it } from "vitest";
import {
  COMPANION_INSTRUCTIONS,
  COMPANION_INSTRUCTIONS_MARKER,
  applyCompanionContext,
} from "../src/context.js";

function message(content: unknown, role = "user"): Record<string, unknown> {
  return { role, content, timestamp: 1 };
}

describe("companion context injection", () => {
  it("injects instructions once and preserves existing messages", () => {
    const messages = [message("hello"), message("assistant reply", "assistant")];
    const result = applyCompanionContext({ messages });
    expect(result).toBeDefined();
    expect(result!.messages).toHaveLength(3);
    const inserted = result!.messages[0] as { content: Array<{ text: string }> };
    expect(inserted.content[0]?.text).toContain(COMPANION_INSTRUCTIONS_MARKER);
    expect(inserted.content[0]?.text).toContain("request_superpowers_approval");
    expect(result!.messages.slice(1)).toEqual(messages);
    expect(messages).toHaveLength(2); // no in-place mutation
  });

  it("does not inject duplicates when the marker is present", () => {
    const messages = [message(COMPANION_INSTRUCTIONS)];
    expect(applyCompanionContext({ messages })).toBeUndefined();
    // Marker embedded alongside Superpowers bootstrap in a text block is detected.
    const combined = [
      message([
        { type: "text", text: "<EXTREMELY_IMPORTANT>superpowers bootstrap</EXTREMELY_IMPORTANT>" },
        { type: "text", text: `prefix ${COMPANION_INSTRUCTIONS_MARKER} suffix` },
      ]),
    ];
    expect(applyCompanionContext({ messages: combined })).toBeUndefined();
  });

  it("survives compaction by inserting after leading compaction summaries", () => {
    const compaction = message("summary of earlier turns", "compactionSummary");
    const bootstrap = message([
      { type: "text", text: "<EXTREMELY_IMPORTANT>superpowers:using-superpowers bootstrap for pi</EXTREMELY_IMPORTANT>" },
    ]);
    const messages = [compaction, bootstrap, message("new question")];
    const result = applyCompanionContext({ messages });
    expect(result).toBeDefined();
    expect(result!.messages[0]).toEqual(compaction);
    const injected = result!.messages[1] as { content: Array<{ text: string }> };
    expect(injected.content[0]?.text).toContain(COMPANION_INSTRUCTIONS_MARKER);
    expect(result!.messages[2]).toEqual(bootstrap);
    expect(result!.messages[3]).toEqual(messages[2]);
  });

  it("instructs honesty, explicit approvals, non-auto-approval, and finish safety", () => {
    expect(COMPANION_INSTRUCTIONS).toContain("report_superpowers_phase");
    expect(COMPANION_INSTRUCTIONS).toContain("report_verification");
    expect(COMPANION_INSTRUCTIONS).toContain("reuse its suite name");
    expect(COMPANION_INSTRUCTIONS).toContain("omit connection strings");
    expect(COMPANION_INSTRUCTIONS).toContain("request_superpowers_approval");
    expect(COMPANION_INSTRUCTIONS).toContain("todo_write");
    expect(COMPANION_INSTRUCTIONS).toContain("Cancellation, dismissal, or timeout is never approval");
    expect(COMPANION_INSTRUCTIONS).toContain("Never auto-approve");
    expect(COMPANION_INSTRUCTIONS).toContain("git clean/checkout/reset/stash");
    expect(COMPANION_INSTRUCTIONS).toContain("unreported phases remain unknown");
    expect(COMPANION_INSTRUCTIONS).toContain("factory_v1");
    expect(COMPANION_INSTRUCTIONS).toContain('report_superpowers_phase({"phase":"execution","status":"completed"})');
    expect(COMPANION_INSTRUCTIONS).toContain('report_superpowers_phase({"phase":"review","status":"completed"})');
    expect(COMPANION_INSTRUCTIONS).toContain("successful automatic bootstrap");
    expect(COMPANION_INSTRUCTIONS).toContain("Obtain fresh structured design and plan approvals");
    expect(COMPANION_INSTRUCTIONS).toContain("Prior approvals and exceptions do not carry over");
    expect(COMPANION_INSTRUCTIONS).toContain("workflow_incomplete");
    expect(COMPANION_INSTRUCTIONS).toContain("Never auto-generate approval responses");
    expect(COMPANION_INSTRUCTIONS).toContain(
      "ALWAYS present the full design or implementation plan in a visible assistant chat message",
    );
    expect(COMPANION_INSTRUCTIONS).toContain(
      "call request_superpowers_approval in the SAME assistant turn",
    );
    expect(COMPANION_INSTRUCTIONS).toContain(
      "never end a turn asking the operator to approve in plain chat text without calling request_superpowers_approval",
    );
  });
});

it("injects host-selected iteration instructions after compaction and enforces finish checks", () => {
  const env = { RUN_SUPERVISION_POLICY: "factory_pr_followup_v1", RUN_FINISH_PUBLISH_POLICY: "hosted" };
  expect(createApprovalState(env).factorySupervised).toBe(true);
  const event = { messages: [message("prior work", "compactionSummary"), message(COMPANION_INSTRUCTIONS)] };
  const result = applyCompanionContext(event, env);
  const injected = result!.messages[1] as { content: Array<{ text: string }> };
  const text = injected.content[0]?.text;
  expect(text).toContain("factory_pr_followup_v1");
  expect(text).toContain("Skip design and plan");
  expect(text).toContain("no verification exception");
  expect(text).toContain("independent human");
  expect(text).not.toContain("Push branch and create pull request");
  expect(applyCompanionContext(result!, env)).toBeUndefined();
  expect(COMPANION_INSTRUCTIONS).toContain("explicit structured design approval; explicit structured plan approval");
});
