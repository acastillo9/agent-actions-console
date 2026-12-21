import { describe, expect, it } from "vitest";
import extension, { evaluateToolCallSafety } from "../src/index.js";
import { createFakePi, mockContext } from "./helpers.js";

function setup() {
  const fake = createFakePi();
  extension(fake.api);
  return fake;
}

const ctx = mockContext();

describe("companion tool-call safety guard", () => {
  it("blocks destructive Git commands and automatic merges even with finish approval", async () => {
    const fake = setup();
    for (const command of [
      "git clean -fdx",
      "git reset --hard HEAD",
      "git checkout -- .",
      "git restore .",
      "git stash push",
      "git merge main",
      "git rebase main",
      "git switch main",
      "git branch -D feature",
      "git -C repo clean -fd",
      "gh pr merge 1 --merge",
      "git worktree remove ../other",
    ]) {
      const result = await fake.callToolCall(
        { type: "tool_call", toolCallId: "t1", toolName: "bash", input: { command } },
        ctx,
      );
      expect(result, command).toMatchObject({ block: true });
    }
  });

  it("blocks push and PR creation before explicit finish approval", async () => {
    const fake = setup();
    for (const command of [
      "git push -u origin feature",
      "git -C repo push origin HEAD:refs/heads/feature",
      "gh pr create --title demo --body body",
    ]) {
      const result = await fake.callToolCall(
        { type: "tool_call", toolCallId: "t1", toolName: "bash", input: { command } },
        ctx,
      );
      expect(result, command).toMatchObject({ block: true });
      expect((result as { reason: string }).reason).toContain("explicit operator approval");
    }
  });

  it("allows read-only commands and branch creation without approval", async () => {
    const fake = setup();
    for (const command of [
      "git status",
      "git diff --stat",
      "git log --oneline -5",
      "git switch -c feature/new",
      "node --test greeting.test.mjs",
      "gh pr view 1",
    ]) {
      const result = await fake.callToolCall(
        { type: "tool_call", toolCallId: "t1", toolName: "bash", input: { command } },
        ctx,
      );
      expect(result, command).toBeUndefined();
    }
  });

  it("allows push/PR only after an approved finish request and revokes on cancel/non-finish", async () => {
    const fake = setup();
    const finishArgs = {
      kind: "finish",
      summary: "Push branch and open PR",
      choices: [{ label: "Push branch and create pull request", approved: true }],
    };
    // Non-finish approval does not unlock publishing.
    const nonFinishCtx = mockContext();
    nonFinishCtx.ui.select.mockResolvedValueOnce("Security ok");
    await fake.callTool(
      "request_superpowers_approval",
      {
        kind: "security_sensitive",
        summary: "Allow network",
        choices: [{ label: "Security ok", approved: true }],
      },
      nonFinishCtx,
    );
    expect(
      await fake.callToolCall(
        { type: "tool_call", toolCallId: "t", toolName: "bash", input: { command: "git push origin x" } },
        ctx,
      ),
    ).toMatchObject({ block: true });

    // Approved finish unlocks push and PR creation.
    const approvedCtx = mockContext();
    approvedCtx.ui.select.mockResolvedValueOnce("Push branch and create pull request");
    await fake.callTool("request_superpowers_approval", finishArgs, approvedCtx);
    expect(
      await fake.callToolCall(
        { type: "tool_call", toolCallId: "t", toolName: "bash", input: { command: "git push origin x" } },
        ctx,
      ),
    ).toBeUndefined();
    expect(
      await fake.callToolCall(
        {
          type: "tool_call",
          toolCallId: "t",
          toolName: "bash",
          input: { command: "gh pr create --title x --body y" },
        },
        ctx,
      ),
    ).toBeUndefined();
    // Merge is still blocked even after approval.
    expect(
      await fake.callToolCall(
        { type: "tool_call", toolCallId: "t", toolName: "bash", input: { command: "git merge main" } },
        ctx,
      ),
    ).toMatchObject({ block: true });

    // A cancelled later finish approval revokes the publishing capability.
    const cancelledCtx = mockContext();
    cancelledCtx.ui.select.mockResolvedValueOnce(undefined);
    await fake.callTool("request_superpowers_approval", finishArgs, cancelledCtx);
    expect(
      await fake.callToolCall(
        { type: "tool_call", toolCallId: "t", toolName: "bash", input: { command: "git push origin x" } },
        ctx,
      ),
    ).toMatchObject({ block: true });
  });

  it("direct safety evaluation ignores non-shell tools and respects PowerShell commands", () => {
    const state = { finishApproved: false, finishSelection: null };
    expect(
      evaluateToolCallSafety({ toolName: "write", input: { path: "a", content: "git push" } }, state),
    ).toBeUndefined();
    expect(
      evaluateToolCallSafety({ toolName: "powershell", input: { command: "git reset --hard" } }, state),
    ).toMatchObject({ block: true });
  });
});
