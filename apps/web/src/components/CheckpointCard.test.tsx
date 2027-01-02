// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { CheckpointSummary } from "@agent-actions-console/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CheckpointCard } from "./CheckpointCard";

afterEach(() => cleanup());

const checkpoint: CheckpointSummary = {
  checkpointId: "11111111-1111-4111-8111-111111111111",
  sourceRunId: "22222222-2222-4222-8222-222222222222",
  repository: { owner: "acastillo9", name: "demo", id: 12345 },
  baseSha: "a".repeat(40),
  headSha: "b".repeat(40),
  branch: "feature/resume",
  sessionId: "session-1",
  sessionLeafId: "leaf-2",
  sessionFileName: "session.jsonl",
  model: "kimi-k3.1-pro",
  executionMode: "inline",
  protocolVersion: 1,
  versions: { bridge: "0.1.0", pi: "1.10.0", superpowers: "abc1234", companion: null },
  artifacts: [{ name: "session.jsonl", bytes: 120, sha256: "c".repeat(64) }],
  lineage: ["33333333-3333-4333-8333-333333333333"],
  committedChanges: true,
  trackedChanges: true,
  untrackedFiles: 2,
  messageCount: 4,
  pendingQuestion: "Which option should I implement? <script>alert(1)</script>",
  reason: "checkpoint_deadline",
  createdAt: "2026-12-20T00:00:00.000Z",
};

describe("CheckpointCard", () => {
  it("renders checkpoint metadata as text, requires admin resume, and sends an optional answer once", async () => {
    const onResume = vi.fn(async () => undefined);
    render(<CheckpointCard checkpoint={checkpoint} status="available" canResume onResume={onResume} />);
    expect(screen.getByTestId("checkpoint-card")).toBeTruthy();
    expect(screen.getByTestId("checkpoint-id").textContent).toBe(checkpoint.checkpointId);
    expect(screen.getByTestId("checkpoint-lineage").textContent).toContain(
      "33333333-3333-4333-8333-333333333333",
    );
    expect(screen.getByTestId("checkpoint-artifacts").textContent).toContain("1 encrypted artifact");
    expect(screen.getByTestId("checkpoint-pending-question").textContent).toContain(
      "<script>alert(1)</script>",
    );
    expect(document.querySelector("script")).toBeNull();
    fireEvent.change(screen.getByTestId("checkpoint-answer"), {
      target: { value: "Use option B" },
    });
    fireEvent.click(screen.getByTestId("checkpoint-resume-button"));
    await waitFor(() => expect(onResume).toHaveBeenCalledTimes(1));
    expect(onResume).toHaveBeenCalledWith("Use option B");
  });

  it("disables resume without admin role and reports resume errors", async () => {
    const { rerender } = render(
      <CheckpointCard checkpoint={checkpoint} status="available" canResume={false} />,
    );
    expect((screen.getByTestId("checkpoint-resume-button") as HTMLButtonElement).disabled).toBe(
      true,
    );
    const onResume = vi.fn(async () => {
      throw new Error("Resume dispatch denied");
    });
    rerender(
      <CheckpointCard checkpoint={checkpoint} status="available" canResume onResume={onResume} />,
    );
    fireEvent.click(screen.getByTestId("checkpoint-resume-button"));
    await waitFor(() => expect(onResume).toHaveBeenCalledTimes(1));
    expect(onResume).toHaveBeenCalledWith(undefined);
    expect(screen.getByTestId("checkpoint-resume-error").textContent).toContain(
      "Resume dispatch denied",
    );
  });

  it("renders a sibling CopyButton for checkpoint ID without altering checkpoint-id text and uses primary Resume styling", async () => {
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });

    const onResume = vi.fn(async () => undefined);
    const { container } = render(
      <CheckpointCard checkpoint={checkpoint} status="available" canResume onResume={onResume} />,
    );

    const statusBadge = screen.getByTestId("checkpoint-status");
    expect(statusBadge.textContent).toBe("available");
    expect(statusBadge.classList.contains("badge-paused")).toBe(true);

    const idEl = screen.getByTestId("checkpoint-id");
    expect(idEl.textContent).toBe(checkpoint.checkpointId);
    const copyBtn = screen.getByTestId("copy-checkpoint-id");
    expect(idEl.contains(copyBtn)).toBe(false);
    fireEvent.click(copyBtn);
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(checkpoint.checkpointId));

    const resumeBtn = screen.getByTestId("checkpoint-resume-button");
    expect(resumeBtn.classList.contains("primary-button")).toBe(true);
    expect(container.querySelector("img")).toBeNull();
  });

  it.each(["restored", "expired", "revoked", null])("prevents another resume for status %s", (status) => {
    const onResume = vi.fn();
    render(<CheckpointCard checkpoint={checkpoint} status={status} canResume onResume={onResume} />);
    const button = screen.getByTestId("checkpoint-resume-button") as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    fireEvent.click(button);
    expect(onResume).not.toHaveBeenCalled();
  });

  it("handles absent pending question, initial lineage, unknown repo, and trims whitespace-only answers", async () => {
    const onResume = vi.fn(async () => undefined);
    const { container } = render(
      <CheckpointCard
        checkpoint={{
          ...checkpoint,
          repository: null,
          lineage: [],
          pendingQuestion: null,
          reason: "operator_requested <img src=x onerror=alert(1)>",
          artifacts: [
            { name: "session.jsonl", bytes: 120, sha256: "c".repeat(64) },
            { name: "patch.diff", bytes: 64, sha256: "d".repeat(64) },
          ],
        }}
        status="available"
        canResume
        onResume={onResume}
      />,
    );

    expect(screen.getByTestId("checkpoint-status").textContent).toBe("available");
    expect(screen.getByTestId("checkpoint-lineage").textContent).toBe("initial run");
    expect(screen.getByTestId("checkpoint-artifacts").textContent).toContain("2 encrypted artifacts");
    expect(screen.queryByTestId("checkpoint-pending-question")).toBeNull();
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector("script")).toBeNull();

    fireEvent.change(screen.getByTestId("checkpoint-answer"), {
      target: { value: "   \n  " },
    });
    fireEvent.click(screen.getByTestId("checkpoint-resume-button"));
    await waitFor(() => expect(onResume).toHaveBeenCalledWith(undefined));
  });
});
