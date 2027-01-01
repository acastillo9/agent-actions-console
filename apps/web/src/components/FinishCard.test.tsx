// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FinishCard } from "./FinishCard";
import { makeDialog, makeProjection } from "./workflowTestFixtures";

afterEach(() => cleanup());

function finishProjection(
  overrides: {
    finish?: Partial<ReturnType<typeof makeProjection>["finish"]>;
    approvals?: ReturnType<typeof makeProjection>["approvals"];
    currentPhase?: ReturnType<typeof makeProjection>["currentPhase"];
  } = {},
) {
  const base = makeProjection();
  return makeProjection({
    currentPhase: overrides.currentPhase ?? "finishing",
    finish: { ...base.finish, ...overrides.finish },
    approvals: overrides.approvals ?? [],
  });
}

function pendingFinishApproval(dialogRequestId: string) {
  return {
    id: "approval:finish",
    kind: "finish" as const,
    status: "pending" as const,
    summary: "Approve finish action",
    source: "reported" as const,
    choices: [
      { label: "Push branch and create pull request", approved: true },
      { label: "Keep branch (no push)", approved: false },
    ],
    selectedChoice: null,
    approved: null,
    toolCallId: "finish-tool",
    dialogRequestId,
    createdAt: "2026-12-20T00:00:00.000Z",
    updatedAt: "2026-12-20T00:00:00.000Z",
  };
}

describe("FinishCard", () => {
  it("matches detached CI options (no local merge) and local options without sending automatically", () => {
    const onRespondDialog = vi.fn();
    const onSendPrompt = vi.fn(() => true);
    render(
      <FinishCard
        projection={finishProjection({ currentPhase: "finishing" })}
        dialogs={[]}
        connected
        onRespondDialog={onRespondDialog}
        onSendPrompt={onSendPrompt}
      />,
    );
    expect(screen.getByTestId("finish-environment").textContent).toContain("detached CI");
    expect(screen.getByTestId("finish-option-merge_local").getAttribute("data-available")).toBe("false");
    expect(screen.getByTestId("finish-option-merge_local").textContent).toContain("detached CI");
    expect(screen.getByTestId("finish-option-push_pr").getAttribute("data-available")).toBe("false");
    expect(screen.getByTestId("finish-option-keep_branch").getAttribute("data-available")).toBe("true");
    expect(screen.getByTestId("finish-select-merge_local").hasAttribute("disabled")).toBe(true);
    expect(screen.getByTestId("finish-select-push_pr").hasAttribute("disabled")).toBe(true);
    expect(onRespondDialog).not.toHaveBeenCalled();
    expect(onSendPrompt).not.toHaveBeenCalled();
  });

  it("maps explicit fallback selection to exactly one prompt and nothing on unavailable choices", () => {
    const onSendPrompt = vi.fn((_message: string) => true);
    const projection = finishProjection({ currentPhase: "finishing" });
    projection.finish.branch = "feature/demo";
    render(
      <FinishCard
        projection={projection}
        dialogs={[]}
        connected
        onRespondDialog={vi.fn()}
        onSendPrompt={onSendPrompt}
      />,
    );
    const keep = screen.getByTestId("finish-select-keep_branch") as HTMLButtonElement;
    fireEvent.click(keep);
    expect(onSendPrompt).toHaveBeenCalledTimes(1);
    expect(onSendPrompt.mock.calls[0]?.[0]).toContain("Keep branch (no push)");
    expect(screen.getByTestId("finish-select-keep_branch").hasAttribute("disabled")).toBe(true);
    fireEvent.click(screen.getByTestId("finish-select-keep_branch"));
    expect(onSendPrompt).toHaveBeenCalledTimes(1);
    // Unavailable push/merge cannot be selected in detached read-only mode.
    fireEvent.click(screen.getByTestId("finish-select-push_pr"));
    fireEvent.click(screen.getByTestId("finish-select-merge_local"));
    expect(onSendPrompt).toHaveBeenCalledTimes(1);
  });

  it("offers pending select choices, blocks unavailable options, and sends exactly one dialog_response", () => {
    const onRespondDialog = vi.fn();
    const projection = finishProjection({
      approvals: [pendingFinishApproval("finish-dialog")],
      finish: {
        environment: "detached_ci",
        options: [
          { id: "push_pr", label: "Push branch and create pull request", available: true },
          { id: "keep_branch", label: "Keep branch (no push)", available: true },
          { id: "merge_local", label: "Merge locally (explicit)", available: false, reason: "detached CI" },
        ],
      },
    });
    const dialog = makeDialog({
      requestId: "finish-dialog",
      method: "select",
      title: "Finish approval",
      options: [
        "Push branch and create pull request",
        "Keep branch (no push)",
        "Merge locally (explicit)",
      ],
    });
    render(
      <FinishCard
        projection={projection}
        dialogs={[dialog]}
        connected
        onRespondDialog={onRespondDialog}
        onSendPrompt={vi.fn(() => true)}
      />,
    );
    expect(screen.getByTestId("finish-dialog-title").textContent).toBe("Finish approval");
    const merge = screen.getByTestId("finish-choice-2") as HTMLButtonElement;
    expect(merge.disabled).toBe(true);
    fireEvent.click(merge);
    expect(onRespondDialog).not.toHaveBeenCalled();

    const push = screen.getByTestId("finish-choice-0") as HTMLButtonElement;
    fireEvent.click(push);
    expect(onRespondDialog).toHaveBeenCalledTimes(1);
    expect(onRespondDialog).toHaveBeenCalledWith("finish-dialog", {
      value: "Push branch and create pull request",
    });
    expect(push.disabled).toBe(true);
    fireEvent.click(push);
    expect(onRespondDialog).toHaveBeenCalledTimes(1);
  });

  it("sends cancellation for finish dialog without pushing and shows no PR", () => {
    const onRespondDialog = vi.fn();
    const projection = finishProjection({
      approvals: [pendingFinishApproval("finish-cancel")],
    });
    const dialog = makeDialog({
      requestId: "finish-cancel",
      method: "select",
      options: ["Push branch and create pull request", "Keep branch (no push)"],
    });
    render(
      <FinishCard
        projection={projection}
        dialogs={[dialog]}
        connected
        onRespondDialog={onRespondDialog}
        onSendPrompt={vi.fn(() => true)}
      />,
    );
    fireEvent.click(screen.getByTestId("finish-cancel"));
    expect(onRespondDialog).toHaveBeenCalledTimes(1);
    expect(onRespondDialog).toHaveBeenCalledWith("finish-cancel", { cancelled: true });
    fireEvent.click(screen.getByTestId("finish-cancel"));
    expect(onRespondDialog).toHaveBeenCalledTimes(1);
  });

  it("keeps the factory finish question and artifact visible and allows declining a blocked decision", () => {
    const approval = {
      ...pendingFinishApproval("finish-confirm"),
      summary: "Keep this work for a second review?",
      artifactPath: "docs/superpowers/plans/implementation.md",
      choices: [{ label: "Proceed", approved: true }, { label: "Decline", approved: false }],
    };
    const projection = finishProjection({ approvals: [approval] });
    const onRespondDialog = vi.fn();
    const props = {
      projection, connected: true, onRespondDialog, onSendPrompt: vi.fn(() => true),
      publicationBindingRequired: true, finishBlockedReason: "Missing: review completion report.",
    };
    const dialog = makeDialog({
      requestId: "finish-confirm", method: "confirm", title: "Finish approval", message: approval.summary,
    });
    const { rerender } = render(<FinishCard {...props} dialogs={[dialog]} />);
    const panel = screen.getByTestId("finish-dialog-actions");
    expect(panel.textContent).toContain(approval.summary);
    expect(panel.textContent).toContain(approval.artifactPath);
    expect(screen.getByTestId("finish-confirm-approve").hasAttribute("disabled")).toBe(true);
    expect(screen.getByTestId("finish-confirm-decline").hasAttribute("disabled")).toBe(false);

    const select = makeDialog({ requestId: "finish-confirm", method: "select", options: ["Proceed", "Decline"] });
    rerender(<FinishCard {...props} dialogs={[select]} />);
    expect(screen.getByTestId("finish-choice-0").hasAttribute("disabled")).toBe(true);
    fireEvent.click(screen.getByTestId("finish-choice-1"));
    expect(onRespondDialog).toHaveBeenCalledExactlyOnceWith("finish-confirm", { value: "Decline" });
  });

  it("shows branch/commit/PR parked/deferred and only links https PR URLs", () => {
    const projection = finishProjection({
      currentPhase: "complete",
      finish: {
        selectedOption: "push_pr",
        selectedChoice: "Push branch and create pull request",
        approved: true,
        source: "reported",
        branch: "feature/demo",
        commit: "b".repeat(40),
        pullRequest: { url: "https://github.com/acme/target/pull/7" },
        parked: ["Minor naming nit"],
        deferred: ["Add examples"],
      },
      approvals: [],
    });
    const { rerender, container } = render(
      <FinishCard
        projection={projection}
        dialogs={[]}
        connected
        onRespondDialog={vi.fn()}
        onSendPrompt={vi.fn(() => true)}
      />,
    );
    expect(screen.getByTestId("finish-selected").textContent).toContain(
      "Push branch and create pull request",
    );
    expect(screen.getByTestId("finish-approved").textContent).toContain("yes");
    expect(screen.getByTestId("finish-branch").textContent).toContain("feature/demo");
    expect(screen.getByTestId("finish-commit").textContent).toContain("b".repeat(40));
    expect(screen.getByTestId("finish-pr-link").getAttribute("href")).toBe(
      "https://github.com/acme/target/pull/7",
    );
    expect(screen.getByTestId("finish-pr-link").getAttribute("rel")).toContain("noopener");
    expect(screen.getByTestId("finish-parked").textContent).toContain("Minor naming nit");
    expect(screen.getByTestId("finish-deferred").textContent).toContain("Add examples");

    const unsafe = finishProjection({
      currentPhase: "complete",
      finish: {
        selectedOption: "push_pr",
        selectedChoice: "Push branch and create pull request",
        approved: true,
        pullRequest: { url: "javascript:alert(1)" },
      },
    });
    rerender(
      <FinishCard
        projection={unsafe}
        dialogs={[]}
        connected
        onRespondDialog={vi.fn()}
        onSendPrompt={vi.fn(() => true)}
      />,
    );
    expect(container.querySelector("a")).toBeNull();
    expect(screen.getByTestId("finish-pr-unsafe").textContent).toBe("javascript:alert(1)");
  });

  it("renders nothing before a finish decision is in scope", () => {
    const { container } = render(
      <FinishCard
        projection={makeProjection()}
        dialogs={[]}
        connected
        onRespondDialog={vi.fn()}
        onSendPrompt={vi.fn(() => true)}
      />,
    );
    expect(container.textContent).toBe("");
  });
  it("shows the host-observed committed candidate preview and binds push_pr approval to request and candidate hash", () => {
    const onRespondDialog = vi.fn();
    const projection = finishProjection({
      approvals: [pendingFinishApproval("finish-publication")],
      finish: {
        environment: "detached_ci",
        options: [
          { id: "push_pr", label: "Push branch and create pull request", available: true },
          { id: "keep_branch", label: "Keep branch (no push)", available: true },
          { id: "merge_local", label: "Merge locally (explicit)", available: false, reason: "detached CI" },
        ],
      },
    });
    projection.verifications = [
      {
        id: "verification:1",
        command: "node --test",
        suite: null,
        outcome: "passed",
        evidence: "1 passed",
        source: "reported",
        independentlyVerified: false,
        timestamp: "2026-12-21T00:00:00.000Z",
      },
    ];
    const dialog = makeDialog({
      requestId: "finish-publication",
      method: "select",
      title: "Finish approval",
      options: ["Push branch and create pull request", "Keep branch (no push)"],
    });
    const requestId = "00000000-0000-4000-8000-000000000010";
    const candidateHash = "d".repeat(64);
    const publication = {
      requestId,
      runId: "00000000-0000-4000-8000-000000000001",
      repository: { owner: "acme", name: "target", id: 42 },
      state: "awaiting_approval" as const,
      publishable: true,
      issues: [],
      candidateHash,
      idempotencyKey: "e".repeat(64),
      approval: null,
      artifact: null,
      receipt: null,
      failure: null,
      externalRef: null,
      createdAt: "2026-12-21T00:00:00.000Z",
      updatedAt: "2026-12-21T00:00:00.000Z",
      candidate: {
        schemaVersion: 1 as const,
        runId: "00000000-0000-4000-8000-000000000001",
        repository: { owner: "acme", name: "target", id: 42 },
        baseRef: "refs/heads/main",
        baseSha: "a".repeat(40),
        branch: "feature/demo",
        headSha: "b".repeat(40),
        cleanTree: true,
        protectedPaths: [],
        diff: {
          files: [{ path: "feature.txt", status: "A" as const, additions: 1, deletions: 0 }],
          fileCount: 1,
          additions: 1,
          deletions: 0,
          preview: "<img src=x onerror=alert(1)> diff --git a/feature.txt b/feature.txt",
          previewTruncated: false,
        },
        capturedAt: "2026-12-21T00:00:00.000Z",
      },
    };
    const { rerender } = render(
      <FinishCard
        projection={projection}
        dialogs={[dialog]}
        connected
        onRespondDialog={onRespondDialog}
        onSendPrompt={vi.fn(() => true)}
        publication={publication}
        finishBlockedReason="Missing: execution completion report."
      />,
    );
    const blocked = screen.getByTestId("finish-choice-0") as HTMLButtonElement;
    expect(blocked.disabled).toBe(true);
    expect(blocked.title).toContain("execution completion report");
    expect((screen.getByTestId("finish-cancel") as HTMLButtonElement).disabled).toBe(false);
    rerender(
      <FinishCard
        projection={projection}
        dialogs={[dialog]}
        connected
        onRespondDialog={onRespondDialog}
        onSendPrompt={vi.fn(() => true)}
        publication={publication}
      />,
    );
    const preview = screen.getByTestId("publication-approval-preview");
    expect(preview.getAttribute("data-publication-request-id")).toBe(requestId);
    expect(preview.getAttribute("data-candidate-hash")).toBe(candidateHash);
    expect(screen.getByTestId("publication-preview-base").textContent).toContain("refs/heads/main");
    expect(screen.getByTestId("publication-preview-branch").textContent).toContain("feature/demo");
    expect(screen.getByTestId("publication-preview-head").textContent).toContain("b".repeat(40));
    expect(screen.getByTestId("publication-preview-diff-summary").textContent).toContain("+1 / -0");
    expect(screen.getByTestId("publication-preview-verification").textContent).toContain("node --test");
    expect(screen.getByTestId("publication-diff-preview").textContent).toContain("<img src=x");
    expect(preview.querySelector("img")).toBeNull();

    const push = screen.getByTestId("finish-choice-0") as HTMLButtonElement;
    expect(push.disabled).toBe(false);
    fireEvent.click(push);
    expect(onRespondDialog).toHaveBeenCalledTimes(1);
    expect(onRespondDialog).toHaveBeenCalledWith(
      "finish-publication",
      { value: "Push branch and create pull request" },
      { publicationRequestId: requestId, candidateHash },
    );
  });

  it("preserves a negative PR choice verbatim without a binding even when publication is blocked", () => {
    const decline = "Decline PR update";
    const approve = "Approve PR update";
    const approval = { ...pendingFinishApproval("update"), choices: [
      { label: approve, approved: true }, { label: decline, approved: false },
    ] };
    const dialog = makeDialog({ requestId: "update", method: "select", options: [approve, decline] });
    const onRespondDialog = vi.fn();
    render(<FinishCard followup connected projection={finishProjection({ approvals: [approval] })}
      dialogs={[dialog]} onRespondDialog={onRespondDialog} onSendPrompt={vi.fn()} finishBlockedReason="Missing: review." />);
    expect(screen.getByTestId("finish-choice-0").hasAttribute("disabled")).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: decline }));
    expect(onRespondDialog).toHaveBeenCalledExactlyOnceWith("update", { value: decline });
  });

  it("binds a fresh same-PR update to its incremental candidate without sending a fallback prompt", () => {
    const option = "Update existing pull request";
    const approval = pendingFinishApproval("update");
    const decline = "Decline PR update";
    approval.choices = [{ label: option, approved: true }, { label: decline, approved: false }];
    const projection = finishProjection({ approvals: [approval], finish: {
      options: [{ id: "push_pr", label: "Push branch and create pull request", available: true }],
    } });
    const props = {
      projection, connected: true, followup: true, canApproveUpdate: true, onRespondDialog: vi.fn(), onSendPrompt: vi.fn(),
      dialogs: [makeDialog({ requestId: "update", method: "select", options: [option, decline] })],
    };
    const runId = "00000000-0000-4000-8000-000000000001";
    const repository = { owner: "acme", name: "target", id: 42 };
    const base = { branch: "feature/demo", baseRef: "refs/heads/main", baseSha: "a".repeat(40) };
    const followup = { ...base, prNumber: 42, priorHeadSha: "b".repeat(40),
      parentRunId: "00000000-0000-4000-8000-000000000002", publicationReceiptId: "00000000-0000-4000-8000-000000000003" };
    const publication = {
      requestId: "00000000-0000-4000-8000-000000000004", runId, repository, state: "awaiting_approval" as const,
      publishable: true, issues: [], candidateHash: "d".repeat(64), idempotencyKey: "e".repeat(64),
      approval: null, artifact: null, receipt: null, failure: null, externalRef: null,
      createdAt: "2026-12-21T00:00:00.000Z", updatedAt: "2026-12-21T00:00:00.000Z",
      candidate: { schemaVersion: 1 as const, runId, repository, ...base, headSha: "c".repeat(40),
        cleanTree: true, protectedPaths: [], capturedAt: "2026-12-21T00:00:00.000Z",
        diff: { files: [], fileCount: 0, additions: 0, deletions: 0, preview: "", previewTruncated: false } },
    };
    const { rerender } = render(<FinishCard {...props} publication={publication} />);
    expect(screen.getByTestId("finish-choice-0").hasAttribute("disabled")).toBe(true);
    const update = { ...publication, candidate: { ...publication.candidate, followup } };
    rerender(<FinishCard {...props} publication={update} canApproveUpdate={false} />);
    expect(screen.getByTestId("finish-choice-0").hasAttribute("disabled")).toBe(true);
    for (const choices of [
      [],
      [...approval.choices, { label: option, approved: false }],
      [...approval.choices, { label: option, approved: true }],
    ]) {
      const ambiguous = { ...projection, approvals: [{ ...approval, choices }] };
      rerender(<FinishCard {...props} publication={update} projection={ambiguous} />);
      expect(screen.getByTestId("finish-choice-0").hasAttribute("disabled")).toBe(true);
      fireEvent.click(screen.getByTestId("finish-choice-0"));
    }
    const generic = makeDialog({ requestId: "update", method: "select", options: ["Approve"] });
    const genericApproval = { ...approval, choices: [{ label: "Approve", approved: true }] };
    rerender(<FinishCard {...props} publication={update} dialogs={[generic]}
      projection={{ ...projection, approvals: [genericApproval] }} />);
    expect(screen.getByTestId("finish-choice-0").hasAttribute("disabled")).toBe(true);
    const confirm = makeDialog({ requestId: "update", method: "confirm" });
    rerender(<FinishCard {...props} publication={update} dialogs={[confirm]} />);
    expect(screen.getByTestId("finish-confirm-approve").hasAttribute("disabled")).toBe(true);
    const onDecline = vi.fn();
    rerender(<FinishCard key="decline" {...props} publication={update} onRespondDialog={onDecline} />);
    fireEvent.click(screen.getByRole("button", { name: decline }));
    expect(onDecline).toHaveBeenCalledExactlyOnceWith("update", { value: decline });
    rerender(<FinishCard key="approve" {...props} publication={update} />);
    expect(screen.getByText(followup.priorHeadSha)).toBeTruthy();
    expect(screen.getByText(/independent.*approver/i)).toBeTruthy();
    expect(screen.queryByText(/create pull request/i)).toBeNull();
    expect(props.onRespondDialog).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Update existing pull request · PR #42" }));
    expect(props.onRespondDialog).toHaveBeenCalledExactlyOnceWith("update", { value: option }, {
      publicationRequestId: publication.requestId, candidateHash: publication.candidateHash,
    });
    expect(props.onSendPrompt).not.toHaveBeenCalled();
  });

  it("disables push_pr when the host candidate is missing, not publishable, or already decided", () => {
    const projection = finishProjection({
      approvals: [pendingFinishApproval("finish-publication")],
      finish: {
        environment: "detached_ci",
        options: [
          { id: "push_pr", label: "Push branch and create pull request", available: true },
          { id: "keep_branch", label: "Keep branch (no push)", available: true },
          { id: "merge_local", label: "Merge locally (explicit)", available: false, reason: "detached CI" },
        ],
      },
    });
    const dialog = makeDialog({
      requestId: "finish-publication",
      method: "select",
      title: "Finish approval",
      options: ["Push branch and create pull request", "Keep branch (no push)"],
    });
    const onRespondDialog = vi.fn();
    const { rerender } = render(
      <FinishCard
        projection={projection}
        dialogs={[dialog]}
        connected
        onRespondDialog={onRespondDialog}
        onSendPrompt={vi.fn(() => true)}
        publication={null}
      />,
    );
    expect(screen.getByTestId("publication-preview-waiting")).toBeTruthy();
    expect((screen.getByTestId("finish-choice-0") as HTMLButtonElement).disabled).toBe(true);
    const keep = screen.getByTestId("finish-choice-1") as HTMLButtonElement;
    expect(keep.disabled).toBe(false);
    fireEvent.click(keep);
    expect(onRespondDialog).toHaveBeenCalledWith("finish-publication", {
      value: "Keep branch (no push)",
    });

    const failed = {
      requestId: "00000000-0000-4000-8000-000000000010",
      runId: "00000000-0000-4000-8000-000000000001",
      repository: { owner: "acme", name: "target", id: 42 },
      state: "failed" as const,
      publishable: false,
      issues: [
        {
          code: "protected_path" as const,
          message: "Candidate modifies protected .github/workflows paths",
        },
      ],
      candidate: null,
      candidateHash: null,
      idempotencyKey: "e".repeat(64),
      approval: null,
      artifact: null,
      receipt: null,
      failure: {
        code: "protected_path" as const,
        message: "Candidate modifies protected workflow paths",
        retryable: false,
      },
      externalRef: null,
      createdAt: "2026-12-21T00:00:00.000Z",
      updatedAt: "2026-12-21T00:00:00.000Z",
    };
    rerender(
      <FinishCard
        projection={projection}
        dialogs={[dialog]}
        connected
        onRespondDialog={onRespondDialog}
        onSendPrompt={vi.fn(() => true)}
        publication={failed}
      />,
    );
    expect(screen.getByTestId("publication-preview-failure").textContent).toContain(
      "protected_path",
    );
    expect(screen.getByTestId("publication-preview-issues").textContent).toContain(
      "Candidate modifies protected",
    );
    expect((screen.getByTestId("finish-choice-0") as HTMLButtonElement).disabled).toBe(true);
  });


  it("keeps legacy detached-CI push_pr approval usable without hosted candidate binding", () => {
    const onRespondDialog = vi.fn();
    const projection = finishProjection({
      approvals: [pendingFinishApproval("finish-legacy")],
      finish: {
        environment: "detached_ci",
        options: [
          { id: "push_pr", label: "Push branch and create pull request", available: true },
          { id: "keep_branch", label: "Keep branch (no push)", available: true },
          { id: "merge_local", label: "Merge locally (explicit)", available: false, reason: "detached CI" },
        ],
      },
    });
    const dialog = makeDialog({
      requestId: "finish-legacy",
      method: "select",
      title: "Finish approval",
      options: ["Push branch and create pull request", "Keep branch (no push)"],
    });
    render(
      <FinishCard
        projection={projection}
        dialogs={[dialog]}
        connected
        onRespondDialog={onRespondDialog}
        onSendPrompt={vi.fn(() => true)}
        publication={null}
        publicationBindingRequired={false}
      />,
    );
    expect(screen.queryByTestId("publication-approval-preview")).toBeNull();
    const push = screen.getByTestId("finish-choice-0") as HTMLButtonElement;
    expect(push.disabled).toBe(false);
    fireEvent.click(push);
    expect(onRespondDialog).toHaveBeenCalledWith("finish-legacy", {
      value: "Push branch and create pull request",
    });
  });

  it("renders structured option availability pills, 2-column candidate metadata with sibling CopyButtons, protected-path callout, file status badges, and verification pills", () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });

    const projection = finishProjection({
      approvals: [pendingFinishApproval("finish-rich")],
      finish: {
        environment: "detached_ci",
        options: [
          { id: "push_pr", label: "Push branch and create pull request", available: true },
          { id: "keep_branch", label: "Keep branch (no push)", available: true },
          { id: "merge_local", label: "Merge locally (explicit)", available: false, reason: "detached CI" },
        ],
      },
    });
    projection.verifications = [
      {
        id: "v-pass",
        command: "pnpm test",
        suite: "unit",
        outcome: "passed",
        evidence: "12 passed",
        source: "observed",
        independentlyVerified: true,
        timestamp: "2026-12-21T00:00:00.000Z",
      },
      {
        id: "v-fail",
        command: "pnpm lint",
        suite: null,
        outcome: "failed",
        evidence: "1 error",
        source: "reported",
        independentlyVerified: false,
        timestamp: "2026-12-21T00:01:00.000Z",
      },
    ];
    const dialog = makeDialog({
      requestId: "finish-rich",
      method: "select",
      title: "Finish approval",
      options: ["Push branch and create pull request", "Keep branch (no push)"],
    });
    const publication = {
      requestId: "00000000-0000-4000-8000-000000000020",
      runId: "00000000-0000-4000-8000-000000000001",
      repository: { owner: "acme", name: "target", id: 42 },
      state: "awaiting_approval" as const,
      publishable: true,
      issues: [],
      candidateHash: "c".repeat(64),
      idempotencyKey: "e".repeat(64),
      approval: null,
      artifact: {
        name: "candidate.bundle" as const,
        bytes: 4096,
        sha256: "f".repeat(64),
      },
      receipt: null,
      failure: null,
      externalRef: null,
      createdAt: "2026-12-21T00:00:00.000Z",
      updatedAt: "2026-12-21T00:00:00.000Z",
      candidate: {
        schemaVersion: 1 as const,
        runId: "00000000-0000-4000-8000-000000000001",
        repository: { owner: "acme", name: "target", id: 42 },
        baseRef: "refs/heads/main",
        baseSha: "a".repeat(40),
        branch: "feature/aac-ui-gates-publication",
        headSha: "b".repeat(40),
        cleanTree: false,
        protectedPaths: [".github/workflows/deploy.yml"],
        diff: {
          files: [
            { path: "src/added.ts", status: "A" as const, additions: 10, deletions: 0 },
            { path: "src/mod.ts", status: "M" as const, additions: 4, deletions: 2 },
            { path: "src/old.ts", status: "D" as const, additions: 0, deletions: 5 },
            { path: "src/link.ts", status: "T" as const, additions: null, deletions: null },
          ],
          fileCount: 4,
          additions: 14,
          deletions: 7,
          preview: "diff --git a/src/added.ts b/src/added.ts\n+export const x = 1;",
          previewTruncated: true,
        },
        capturedAt: "2026-12-21T00:00:00.000Z",
      },
    };

    const { container } = render(
      <FinishCard
        projection={projection}
        dialogs={[dialog]}
        connected
        onRespondDialog={vi.fn()}
        onSendPrompt={vi.fn(() => true)}
        publication={publication}
      />,
    );

    expect(container.querySelector("img")).toBeNull();
    // Option availability pills
    expect(
      screen.getByTestId("finish-option-push_pr").querySelector(".badge-success"),
    ).not.toBeNull();
    expect(
      screen.getByTestId("finish-option-merge_local").querySelector(".badge-success"),
    ).toBeNull();

    // Candidate metadata grid + sibling CopyButtons
    const branchCell = screen.getByTestId("publication-preview-branch");
    const copyBranch = screen.getByTestId("copy-publication-branch");
    expect(branchCell.querySelector("code")?.contains(copyBranch)).toBe(false);
    fireEvent.click(copyBranch);
    expect(writeText).toHaveBeenCalledWith("feature/aac-ui-gates-publication");

    const headCell = screen.getByTestId("publication-preview-head");
    const copyHead = screen.getByTestId("copy-publication-head");
    expect(headCell.querySelector("code")?.contains(copyHead)).toBe(false);
    fireEvent.click(copyHead);
    expect(writeText).toHaveBeenCalledWith("b".repeat(40));

    // Clean worktree crimson pill when cleanTree === false
    const cleanPill = screen.getByTestId("publication-preview-clean-pill");
    expect(cleanPill.classList.contains("badge-danger")).toBe(true);
    expect(cleanPill.textContent).toContain("no");

    // Protected paths crimson danger callout
    const protectedBox = screen.getByTestId("publication-preview-protected");
    expect(protectedBox.classList.contains("publication-protected-alert")).toBe(true);
    expect(protectedBox.textContent).toContain(".github/workflows/deploy.yml");

    // Diff stat pills preserve +N / -N text contract
    const diffSummary = screen.getByTestId("publication-preview-diff-summary");
    expect(diffSummary.textContent).toContain("+14 / -7");
    expect(diffSummary.textContent).toContain("4 file(s)");
    expect(diffSummary.textContent).toContain("preview truncated");
    expect(diffSummary.querySelector(".badge-success")?.textContent).toBe("+14");
    expect(diffSummary.querySelector(".badge-danger")?.textContent).toBe("-7");

    // Colored A/M/D/T file badges
    const filesList = screen.getByTestId("publication-preview-files");
    expect(filesList.querySelector('[data-file-status="A"]')?.textContent).toBe("A");
    expect(filesList.querySelector('[data-file-status="M"]')?.textContent).toBe("M");
    expect(filesList.querySelector('[data-file-status="D"]')?.textContent).toBe("D");
    expect(filesList.querySelector('[data-file-status="T"]')?.textContent).toBe("T");

    // Verification evidence pills
    const verificationBox = screen.getByTestId("publication-preview-verification");
    expect(
      verificationBox.querySelector('[data-verification-outcome="passed"]')?.classList.contains(
        "badge-success",
      ),
    ).toBe(true);
    expect(
      verificationBox.querySelector('[data-verification-outcome="failed"]')?.classList.contains(
        "badge-danger",
      ),
    ).toBe(true);

    // Bundle metadata badge
    const bundle = screen.getByTestId("publication-preview-bundle");
    expect(bundle.textContent).toContain("4096 bytes");
    expect(bundle.textContent).toContain("f".repeat(16));

    // Action button hierarchy + exact choice text preserved
    const pushBtn = screen.getByTestId("finish-choice-0");
    const keepBtn = screen.getByTestId("finish-choice-1");
    const cancelBtn = screen.getByTestId("finish-cancel");
    expect(pushBtn.textContent).toBe("Push branch and create pull request");
    expect(pushBtn.classList.contains("primary-button")).toBe(true);
    expect(keepBtn.classList.contains("btn-secondary")).toBe(true);
    expect(cancelBtn.classList.contains("btn-ghost")).toBe(true);
  });

  it("syntax-tints diff preview purely as React text nodes with zero HTML or script injection", () => {
    const projection = finishProjection({
      approvals: [pendingFinishApproval("finish-diff")],
      finish: {
        environment: "detached_ci",
        options: [
          { id: "push_pr", label: "Push branch and create pull request", available: true },
          { id: "keep_branch", label: "Keep branch (no push)", available: true },
        ],
      },
    });
    const diffText = [
      "diff --git a/app.tsx b/app.tsx",
      "index 1234567..89abcdef 100644",
      "--- a/app.tsx",
      "+++ b/app.tsx",
      "@@ -1,3 +1,3 @@",
      " const safe = true;",
      '-const oldVal = "<script>alert(1)</script>";',
      '+const newVal = "<img src=x onerror=alert(1)>";',
      "--- SQL comment removed",
      "+++ count incremented",
    ].join("\n");
    const publication = {
      requestId: "00000000-0000-4000-8000-000000000021",
      runId: "00000000-0000-4000-8000-000000000001",
      repository: { owner: "acme", name: "target", id: 42 },
      state: "awaiting_approval" as const,
      publishable: true,
      issues: [],
      candidateHash: "d".repeat(64),
      idempotencyKey: "e".repeat(64),
      approval: null,
      artifact: null,
      receipt: null,
      failure: null,
      externalRef: null,
      createdAt: "2026-12-21T00:00:00.000Z",
      updatedAt: "2026-12-21T00:00:00.000Z",
      candidate: {
        schemaVersion: 1 as const,
        runId: "00000000-0000-4000-8000-000000000001",
        repository: { owner: "acme", name: "target", id: 42 },
        baseRef: "refs/heads/main",
        baseSha: "a".repeat(40),
        branch: "feature/safe-diff",
        headSha: "b".repeat(40),
        cleanTree: true,
        protectedPaths: [],
        diff: {
          files: [{ path: "app.tsx", status: "M" as const, additions: 1, deletions: 1 }],
          fileCount: 1,
          additions: 1,
          deletions: 1,
          preview: diffText,
          previewTruncated: false,
        },
        capturedAt: "2026-12-21T00:00:00.000Z",
      },
    };

    render(
      <FinishCard
        projection={projection}
        dialogs={[]}
        connected
        onRespondDialog={vi.fn()}
        onSendPrompt={vi.fn(() => true)}
        publication={publication}
      />,
    );

    const diffEl = screen.getByTestId("publication-diff-preview");
    expect(diffEl.querySelector("img")).toBeNull();
    expect(diffEl.querySelector("script")).toBeNull();
    expect(diffEl.textContent).toContain("<img src=x onerror=alert(1)>");
    expect(diffEl.textContent).toContain("<script>alert(1)</script>");

    const lineKinds = Array.from(diffEl.querySelectorAll("[data-diff-line]")).map((el) =>
      el.getAttribute("data-diff-line"),
    );
    expect(lineKinds).toEqual([
      "header", // diff --git
      "header", // index
      "header", // --- a/app.tsx (must NOT be del)
      "header", // +++ b/app.tsx (must NOT be add)
      "hunk", // @@ -1,3 +1,3 @@
      "context", // const safe = true;
      "del", // -const oldVal...
      "add", // +const newVal...
      "del", // --- SQL comment removed (deleted line starting with "-- ")
      "add", // +++ count incremented (added line starting with "++ ")
    ]);

    // Clean worktree emerald pill when cleanTree === true
    expect(screen.getByTestId("publication-preview-clean-pill").classList.contains("badge-success")).toBe(
      true,
    );
  });

  it("renders an emerald Verified PR Receipt banner with strict https:// link enforcement", () => {
    const projection = finishProjection({
      currentPhase: "complete",
      finish: {
        selectedOption: "push_pr",
        selectedChoice: "Push branch and create pull request",
        approved: true,
        source: "observed",
        branch: null,
        commit: null,
        pullRequest: null,
      },
    });
    const basePublication = {
      requestId: "00000000-0000-4000-8000-000000000022",
      runId: "00000000-0000-4000-8000-000000000001",
      repository: { owner: "acme", name: "target", id: 42 },
      state: "verified" as const,
      publishable: true,
      issues: [],
      candidateHash: "d".repeat(64),
      idempotencyKey: "e".repeat(64),
      approval: null,
      artifact: null,
      candidate: null,
      failure: null,
      externalRef: null,
      createdAt: "2026-12-21T00:00:00.000Z",
      updatedAt: "2026-12-21T00:00:00.000Z",
      receipt: {
        receiptId: "00000000-0000-4000-8000-000000000099",
        requestId: "00000000-0000-4000-8000-000000000022",
        runId: "00000000-0000-4000-8000-000000000001",
        repository: { owner: "acme", name: "target", id: 42 },
        baseRef: "refs/heads/main",
        baseSha: "a".repeat(40),
        branch: "feature/verified",
        headSha: "b".repeat(40),
        candidateHash: "d".repeat(64),
        idempotencyKey: "e".repeat(64),
        prNumber: 99,
        prUrl: "https://github.com/acme/target/pull/99",
        prState: "open" as const,
        verificationSource: "github_api" as const,
        verifiedAt: "2026-12-21T00:02:00.000Z",
      },
    };

    const { rerender } = render(
      <FinishCard
        projection={projection}
        dialogs={[]}
        connected
        onRespondDialog={vi.fn()}
        onSendPrompt={vi.fn(() => true)}
        publication={basePublication}
      />,
    );

    const receipt = screen.getByTestId("publication-preview-receipt");
    expect(receipt.classList.contains("publication-receipt-banner")).toBe(true);
    const link = receipt.querySelector("a");
    expect(link?.getAttribute("href")).toBe("https://github.com/acme/target/pull/99");
    expect(link?.getAttribute("rel")).toContain("noopener");
    expect(screen.getByTestId("finish-pr-source").classList.contains("badge-success")).toBe(true);
    expect(screen.getByTestId("finish-pr-link").getAttribute("href")).toBe(basePublication.receipt.prUrl);
    expect(screen.getByTestId("finish-branch").textContent).toContain(basePublication.receipt.branch);
    expect(screen.getByTestId("finish-commit").textContent).toContain(basePublication.receipt.headSha);

    rerender(
      <FinishCard
        projection={projection}
        dialogs={[]}
        connected
        onRespondDialog={vi.fn()}
        onSendPrompt={vi.fn(() => true)}
        publication={{
          ...basePublication,
          receipt: {
            ...basePublication.receipt,
            prUrl: "javascript:alert(1)",
          },
        }}
      />,
    );
    const unsafeReceipt = screen.getByTestId("publication-preview-receipt");
    expect(unsafeReceipt.querySelector("a")).toBeNull();
    expect(unsafeReceipt.textContent).toContain("javascript:alert(1)");
  });
});
