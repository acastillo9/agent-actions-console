import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CompanionApprovalResultDetailsSchema, FACTORY_FINISH_CHECK_TITLE } from "@agent-actions-console/protocol";
import extension, { createApprovalState } from "../src/index.js";
import { ArgumentError } from "../src/validation.js";
import { createFakePi, mockContext } from "./helpers.js";

beforeEach(() => {
  // Plain RPC fixtures have no factory readiness responder. Supervised cases opt in below.
  vi.stubEnv("RUN_SUPERVISION_POLICY", "legacy");
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

function setup() {
  const fake = createFakePi();
  extension(fake.api);
  return fake;
}

const baseArgs = {
  kind: "design" as const,
  summary: "Approve the design",
  choices: [
    { label: "Approve design", approved: true },
    { label: "Request changes" },
  ],
};

describe("request_superpowers_approval tool", () => {
  it("requires actual passing verification instead of suggesting exceptions for PR updates", async () => {
    vi.stubEnv("RUN_SUPERVISION_POLICY", "factory_pr_followup_v1");
    const fake = setup();
    const ctx = mockContext();
    ctx.ui.input.mockResolvedValueOnce("missing:verification");
    const blocked = await fake.callTool("request_superpowers_approval", {
      ...baseArgs, kind: "finish", choices: [{ label: "Keep branch (no push)", approved: false }],
    }, ctx);
    expect(blocked.content[0]?.text).toContain("report_verification");
    expect(blocked.content[0]?.text).not.toContain("exception");
  });

  it("returns the missing factory reports to the agent before opening a human finish dialog", async () => {
    vi.stubEnv("RUN_SUPERVISION_POLICY", "factory_v1");
    const fake = setup();
    const ctx = mockContext();
    const finish = { ...baseArgs, kind: "finish", summary: "Choose finish",
      choices: [{ label: "Keep branch (no push)", approved: false }] };
    ctx.ui.input.mockResolvedValueOnce("missing:execution,review,verification");
    const blocked = await fake.callTool("request_superpowers_approval", finish, ctx);
    expect(ctx.ui.input).toHaveBeenCalledWith(
      FACTORY_FINISH_CHECK_TITLE, "call-1", expect.objectContaining({ timeout: 5_000 }),
    );
    expect(ctx.ui.select).not.toHaveBeenCalled();
    expect(ctx.ui.confirm).not.toHaveBeenCalled();
    expect(blocked.details).toMatchObject({ approval: { approved: false, outcome: "error" } });
    expect(blocked.content[0]?.text).toContain('report_superpowers_phase({"phase":"execution","status":"completed"})');
    expect(blocked.content[0]?.text).toContain('report_superpowers_phase({"phase":"review","status":"completed"})');
    expect(blocked.content[0]?.text).toContain("report_verification");

    for (const response of [undefined, "Approve", "missing:invalid"]) {
      ctx.ui.input.mockResolvedValueOnce(response);
      const invalid = await fake.callTool("request_superpowers_approval", finish, ctx);
      expect(invalid.details).toMatchObject({ approval: { approved: false } });
      expect(ctx.ui.select).not.toHaveBeenCalled();
    }

    ctx.ui.input.mockResolvedValueOnce("ready");
    ctx.ui.select.mockResolvedValueOnce("Keep branch (no push)");
    const answered = await fake.callTool("request_superpowers_approval", finish, ctx);
    expect(ctx.ui.select).toHaveBeenCalledTimes(1);
    expect(answered.details).toMatchObject({ approval: { approved: false, outcome: "answered" } });
    await fake.callTool("request_superpowers_approval", baseArgs, ctx);
    expect(ctx.ui.input).toHaveBeenCalledTimes(5);
  });

  it("validates arguments, choices, dialogs, and timeout bounds", async () => {
    const fake = setup();
    const ctx = mockContext();
    for (const params of [
      { kind: "invalid", summary: "x" },
      { kind: "design", summary: "" },
      { kind: "design", summary: "x", choices: [] },
      {
        kind: "design",
        summary: "x",
        choices: Array.from({ length: 9 }, (_, index) => ({ label: `c${index}` })),
      },
      {
        kind: "design",
        summary: "x",
        choices: [
          { label: "dup", approved: true },
          { label: "dup" },
        ],
      },
      { kind: "design", summary: "x", dialog: "select" },
      { kind: "design", summary: "x", dialog: "not-a-dialog" },
      { kind: "design", summary: "x", timeoutMs: -1 },
      { kind: "design", summary: "x", timeoutMs: 600_001 },
      { kind: "design", summary: "x", artifactPath: "../escape" },
    ]) {
      await expect(
        fake.callTool("request_superpowers_approval", params, ctx),
      ).rejects.toThrow(ArgumentError);
    }
  });

  it("selects through ctx.ui.select and approves only explicit approved choices", async () => {
    const fake = setup();
    const ctx = mockContext();
    ctx.ui.select.mockResolvedValueOnce("Approve design");
    const approved = await fake.callTool("request_superpowers_approval", baseArgs, ctx);
    expect(ctx.ui.select).toHaveBeenCalledTimes(1);
    const [title, options, opts] = ctx.ui.select.mock.calls[0] as unknown as [
      string,
      string[],
      { timeout?: number; signal?: AbortSignal; blockedKind?: string },
    ];
    expect(title).toContain("Design approval");
    expect(options).toEqual(["Approve design", "Request changes"]);
    expect(opts.signal).toBeInstanceOf(AbortSignal);
    const parsed = CompanionApprovalResultDetailsSchema.safeParse(approved.details);
    expect(parsed.success).toBe(true);
    expect(parsed.data).toMatchObject({
      kind: "approval",
      approval: {
        approvalKind: "design",
        dialog: "select",
        outcome: "approved",
        selectedChoice: "Approve design",
        approved: true,
        cancelled: false,
        timedOut: false,
      },
    });
    expect(approved.content[0]?.text).toContain("approved");
    const registeredTool = fake.tools.get("request_superpowers_approval");
    expect(registeredTool?.description).toContain("visible assistant chat message");
    expect(registeredTool?.description).toContain("same assistant turn");
    expect(registeredTool?.promptGuidelines?.join("\n")).toContain("visible assistant chat message");
    expect(registeredTool?.promptGuidelines?.join("\n")).toContain("same assistant turn");

    ctx.ui.select.mockResolvedValueOnce("Request changes");
    const answered = await fake.callTool("request_superpowers_approval", baseArgs, ctx);
    const answeredDetails = CompanionApprovalResultDetailsSchema.parse(answered.details);
    expect(answeredDetails.approval).toMatchObject({
      outcome: "answered",
      selectedChoice: "Request changes",
      approved: false,
    });
  });

  it("treats cancellation as non-approval for select, confirm, input, and editor", async () => {
    const fake = setup();
    for (const dialog of ["select", "confirm", "input", "editor"] as const) {
      const ctx = mockContext();
      ctx.ui.select.mockResolvedValue(undefined);
      ctx.ui.confirm.mockResolvedValue(false);
      ctx.ui.input.mockResolvedValue(undefined);
      ctx.ui.editor.mockResolvedValue(undefined);
      const result = await fake.callTool(
        "request_superpowers_approval",
        {
          kind: "plan",
          summary: "Approve plan",
          dialog,
          ...(dialog === "select" ? { choices: baseArgs.choices } : {}),
        },
        ctx,
      );
      const details = CompanionApprovalResultDetailsSchema.parse(result.details);
      expect(details.approval).toMatchObject({
        dialog,
        approved: false,
        timedOut: false,
      });
      expect(["cancelled", "declined"]).toContain(details.approval.outcome);
      if (dialog === "select") expect(ctx.ui.select).toHaveBeenCalledTimes(1);
      if (dialog === "confirm") expect(ctx.ui.confirm).toHaveBeenCalledTimes(1);
      if (dialog === "input") expect(ctx.ui.input).toHaveBeenCalledTimes(1);
      if (dialog === "editor") expect(ctx.ui.editor).toHaveBeenCalledTimes(1);
    }
  });

  it("confirm true approves, confirm false declines, and input/editor answers never approve", async () => {
    const fake = setup();
    const confirmed = mockContext();
    confirmed.ui.confirm.mockResolvedValueOnce(true);
    const yes = await fake.callTool(
      "request_superpowers_approval",
      { kind: "finish", summary: "Approve finish" },
      confirmed,
    );
    const yesDetails = CompanionApprovalResultDetailsSchema.parse(yes.details);
    expect(yesDetails.approval).toMatchObject({
      approvalKind: "finish",
      dialog: "confirm",
      outcome: "approved",
      approved: true,
    });

    const declined = mockContext();
    declined.ui.confirm.mockResolvedValueOnce(false);
    const no = await fake.callTool(
      "request_superpowers_approval",
      { kind: "finish", summary: "Approve finish" },
      declined,
    );
    expect(CompanionApprovalResultDetailsSchema.parse(no.details).approval).toMatchObject({
      outcome: "declined",
      approved: false,
    });

    const edited = mockContext();
    edited.ui.editor.mockResolvedValueOnce("Please change the greeting");
    const feedback = await fake.callTool(
      "request_superpowers_approval",
      { kind: "design", summary: "Feedback", dialog: "editor" },
      edited,
    );
    expect(CompanionApprovalResultDetailsSchema.parse(feedback.details).approval).toMatchObject({
      dialog: "editor",
      outcome: "answered",
      approved: false,
      selectedChoice: "Please change the greeting",
    });
  });

  it("passes timeout/signal and treats timeout as expired non-approval", async () => {
    vi.useFakeTimers();
    const fake = setup();
    const ctx = mockContext();
    const observed: { timeout?: number; signal?: AbortSignal } = {};
    ctx.ui.select.mockImplementation(
      (_title: string, _options: string[], opts?: { timeout?: number; signal?: AbortSignal }) =>
        new Promise((resolve) => {
          observed.timeout = opts?.timeout;
          observed.signal = opts?.signal;
          opts?.signal?.addEventListener("abort", () => resolve(undefined));
        }),
    );
    const promise = fake.callTool(
      "request_superpowers_approval",
      { ...baseArgs, timeoutMs: 1_000 },
      ctx,
    );
    await vi.advanceTimersByTimeAsync(1_000);
    const result = await promise;
    expect(observed.timeout).toBe(1_000);
    expect(observed.signal?.aborted).toBe(true);
    const details = CompanionApprovalResultDetailsSchema.parse(result.details);
    expect(details.approval).toMatchObject({
      outcome: "expired",
      approved: false,
      timedOut: true,
      selectedChoice: null,
    });
  });

  it("never auto-approves without dialog-capable UI/mode", async () => {
    const fake = setup();
    for (const ctx of [
      mockContext({ hasUI: false }),
      mockContext({ mode: "json", hasUI: false }),
      mockContext({ mode: "print", hasUI: false }),
    ]) {
      const result = await fake.callTool("request_superpowers_approval", baseArgs, ctx);
      expect(ctx.ui.select).not.toHaveBeenCalled();
      expect(ctx.ui.confirm).not.toHaveBeenCalled();
      expect(CompanionApprovalResultDetailsSchema.parse(result.details).approval).toMatchObject({
        outcome: "cancelled",
        approved: false,
        cancelled: true,
      });
    }
  });

  it("preserves finish approval state across approved/cancelled calls and validates finish choice mapping", async () => {
    const fake = setup();
    const state = createApprovalState();
    void state;
    const ctx = mockContext();
    ctx.ui.select.mockResolvedValueOnce("Approve finish");
    const tool = fake.tools.get("request_superpowers_approval")!;
    await tool.execute(
      "call-finish",
      { kind: "finish", summary: "Finish", choices: [{ label: "Approve finish", approved: true }] },
      undefined,
      undefined,
      ctx,
    );
    // After approval, a cancelled finish request must not leave an approval valid.
    const ctx2 = mockContext();
    ctx2.ui.select.mockResolvedValueOnce(undefined);
    const cancelled = await tool.execute(
      "call-finish-2",
      { kind: "finish", summary: "Finish again", choices: [{ label: "Approve finish", approved: true }] },
      undefined,
      undefined,
      ctx2,
    );
    expect(CompanionApprovalResultDetailsSchema.parse(cancelled.details).approval).toMatchObject({
      outcome: "cancelled",
      approved: false,
    });
  });
});
