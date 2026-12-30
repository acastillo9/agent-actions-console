// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { RunOrchestrationSnapshot } from "@agent-actions-console/protocol";
import { OrchestrationCard } from "./OrchestrationCard";

afterEach(() => cleanup());

function makeOrchestration(
  overrides: Partial<RunOrchestrationSnapshot> = {},
): RunOrchestrationSnapshot {
  return {
    schemaVersion: 1,
    startMode: "automatic",
    supervisionPolicy: "factory_v1",
    policyVersion: 1,
    bootstrapState: "prompt_accepted",
    bootstrapStartCommandId: "bootstrap:start:run-1",
    bootstrapPromptCommandId: "bootstrap:prompt:run-1",
    objectiveHash: "a".repeat(64),
    bootstrapError: null,
    factoryState: "waiting_for_approval",
    factoryStateReason: "approval_pending",
    gates: {
      bootstrap: "satisfied",
      designApproval: "pending",
      planApproval: "none",
      execution: "none",
      review: "none",
      verification: "none",
      finish: "none",
      finishOption: null,
      publication: "not_required",
    },
    verificationFailures: [],
    approvals: [],
    verificationException: null,
    createdAt: "2026-12-20T00:00:00.000Z",
    updatedAt: "2026-12-20T00:00:00.000Z",
    ...overrides,
  };
}

describe("OrchestrationCard", () => {
  it("renders start mode, host state, gates, and durable decisions as text", () => {
    render(
      <OrchestrationCard
        orchestration={makeOrchestration({
          approvals: [
            {
              id: "33333333-3333-4333-8333-333333333333",
              runId: "11111111-1111-4111-8111-111111111111",
              kind: "design",
              outcome: "approved",
              approved: true,
              selectedChoice: "Approve <script>alert(1)</script>",
              structuredApprovalId: "approval:tc-1",
              dialogRequestId: "d-1",
              toolCallId: "tc-1",
              summary: "Approve design",
              artifactPath: "docs/superpowers/specs/design.md",
              candidateRevision: "spec:rev-1",
              actorType: "operator",
              actorId: "42",
              actorLogin: "reviewer",
              actorRole: "approver",
              timedOut: false,
              recordedAt: "2026-12-20T00:00:01.000Z",
            },
          ],
          gates: {
            bootstrap: "satisfied",
            designApproval: "approved",
            planApproval: "approved",
            execution: "completed",
            review: "completed",
            verification: "exception",
            finish: "selected",
            finishOption: "keep_branch",
            publication: "not_required",
          },
          verificationFailures: ["node --test failing.test.ts"],
          verificationException: {
            id: "44444444-4444-4444-8444-444444444444",
            runId: "11111111-1111-4111-8111-111111111111",
            reason: "Flaky fixture approved by maintainer",
            actorType: "operator",
            actorId: "7",
            actorLogin: "maintainer",
            actorRole: "approver",
            candidateRevision: "main@abc123",
            createdAt: "2026-12-20T00:00:02.000Z",
          },
        })}
      />,
    );
    const card = screen.getByTestId("orchestration-card");
    expect(card.getAttribute("data-start-mode")).toBe("automatic");
    expect(card.getAttribute("data-factory-state")).toBe("waiting_for_approval");
    expect(screen.getByTestId("orchestration-start-mode").textContent).toBe("automatic");
    expect(screen.getByTestId("orchestration-supervision-policy").textContent).toBe("factory_v1");
    expect(screen.getByTestId("orchestration-gate-verification").getAttribute("data-state")).toBe(
      "exception",
    );
    expect(screen.getByTestId("orchestration-verification-exception").textContent).toContain(
      "Authorized verification exception",
    );
    expect(screen.getByTestId("orchestration-verification-exception").textContent).toContain(
      "Flaky fixture approved by maintainer",
    );
    expect(screen.getByTestId("orchestration-verification-failures").textContent).toContain(
      "node --test failing.test.ts",
    );
    expect(screen.getByTestId("orchestration-approval-record").textContent).toContain(
      "Approve <script>alert(1)</script>",
    );
    expect(card.querySelector("script")).toBeNull();
    expect(document.body.textContent).not.toContain("dangerouslySetInnerHTML");
  });

  it("renders nothing when no orchestration snapshot is present", () => {
    const { container } = render(<OrchestrationCard orchestration={null} />);
    expect(container.textContent).toBe("");
  });

  it("maps every gate state in the 7-gate readiness matrix to semantic tones", () => {
    const { rerender } = render(
      <OrchestrationCard
        orchestration={makeOrchestration({
          factoryState: "completed",
          gates: {
            bootstrap: "satisfied",
            designApproval: "approved",
            planApproval: "pending",
            execution: "completed",
            review: "none",
            verification: "exception",
            finish: "not_approved",
            finishOption: "push_pr",
            publication: "verified",
          },
        })}
      />,
    );

    const gatesList = screen.getByTestId("orchestration-gates");
    expect(gatesList.classList.contains("orchestration-gate-matrix")).toBe(true);
    expect(screen.getByTestId("orchestration-gate-bootstrap").getAttribute("data-tone")).toBe("success");
    expect(screen.getByTestId("orchestration-gate-designApproval").getAttribute("data-tone")).toBe("success");
    expect(screen.getByTestId("orchestration-gate-planApproval").getAttribute("data-tone")).toBe("warning");
    expect(screen.getByTestId("orchestration-gate-execution").getAttribute("data-tone")).toBe("success");
    expect(screen.getByTestId("orchestration-gate-review").getAttribute("data-tone")).toBe("muted");
    expect(screen.getByTestId("orchestration-gate-verification").getAttribute("data-tone")).toBe("exception");
    expect(screen.getByTestId("orchestration-gate-finish").getAttribute("data-tone")).toBe("danger");
    expect(screen.getByTestId("orchestration-publication-state").getAttribute("data-tone")).toBe("success");
    expect(screen.getByTestId("orchestration-factory-state").classList.contains("badge-success")).toBe(true);
    expect(screen.getByTestId("copy-orchestration-objective-hash")).toBeTruthy();

    rerender(
      <OrchestrationCard
        orchestration={makeOrchestration({
          factoryState: "failed",
          bootstrapState: "failed",
          bootstrapError: "start command rejected <img src=x onerror=alert(1)>",
          gates: {
            bootstrap: "failed",
            designApproval: "not_approved",
            planApproval: "none",
            execution: "pending",
            review: "completed",
            verification: "passed",
            finish: "selected",
            finishOption: "keep_branch",
            publication: "failed",
          },
        })}
      />,
    );

    expect(screen.getByTestId("orchestration-gate-bootstrap").getAttribute("data-tone")).toBe("danger");
    expect(screen.getByTestId("orchestration-gate-designApproval").getAttribute("data-tone")).toBe("danger");
    expect(screen.getByTestId("orchestration-gate-execution").getAttribute("data-tone")).toBe("warning");
    expect(screen.getByTestId("orchestration-gate-verification").getAttribute("data-tone")).toBe("success");
    expect(screen.getByTestId("orchestration-gate-finish").getAttribute("data-tone")).toBe("success");
    expect(screen.getByTestId("orchestration-publication-state").getAttribute("data-tone")).toBe("danger");
    expect(screen.getByTestId("orchestration-factory-state").classList.contains("badge-danger")).toBe(true);
    expect(screen.getByTestId("orchestration-bootstrap-error").getAttribute("role")).toBe("alert");
    expect(screen.getByTestId("orchestration-bootstrap-error").textContent).toContain(
      "<img src=x onerror=alert(1)>",
    );
    expect(screen.getByTestId("orchestration-card").querySelector("img")).toBeNull();
  });

  it("renders non-approved durable decisions and hostile text safely without DOM injection", () => {
    render(
      <OrchestrationCard
        orchestration={makeOrchestration({
          factoryState: "checkpointed",
          factoryStateReason: "<b>paused</b>",
          objectiveHash: null,
          gates: {
            bootstrap: "skipped_resume",
            designApproval: "none",
            planApproval: "none",
            execution: "none",
            review: "none",
            verification: "failed",
            finish: "none",
            finishOption: null,
            publication: "pending",
          },
          verificationFailures: ["<script>alert(2)</script> pnpm test"],
          approvals: [
            {
              id: "55555555-5555-4555-8555-555555555555",
              runId: "11111111-1111-4111-8111-111111111111",
              kind: "finish",
              outcome: "declined",
              approved: false,
              selectedChoice: "Keep branch (no push)",
              structuredApprovalId: "approval:tc-2",
              dialogRequestId: "d-2",
              toolCallId: "tc-2",
              summary: "Finish",
              artifactPath: null,
              candidateRevision: "abc1234",
              actorType: "operator",
              actorId: "9",
              actorLogin: "approver1",
              actorRole: "approver",
              timedOut: false,
              recordedAt: "2026-12-20T00:01:00.000Z",
            },
          ],
        })}
      />,
    );

    const card = screen.getByTestId("orchestration-card");
    expect(screen.getByTestId("orchestration-factory-state").classList.contains("badge-paused")).toBe(true);
    expect(screen.getByTestId("orchestration-gate-bootstrap").getAttribute("data-tone")).toBe("muted");
    expect(screen.getByTestId("orchestration-gate-verification").getAttribute("data-tone")).toBe("danger");
    expect(screen.getByTestId("orchestration-publication-state").getAttribute("data-tone")).toBe("warning");
    expect(screen.getByTestId("orchestration-finish-option").textContent).toContain("not selected");
    expect(screen.queryByTestId("orchestration-objective-hash")).toBeNull();
    const record = screen.getByTestId("orchestration-approval-record");
    expect(record.getAttribute("data-kind")).toBe("finish");
    expect(record.getAttribute("data-outcome")).toBe("declined");
    expect(record.getAttribute("data-approved")).toBe("false");
    expect(record.textContent).toContain("(not approval)");
    expect(record.textContent).toContain("approver1 (approver)");
    expect(card.querySelector("script")).toBeNull();
    expect(card.querySelector("img")).toBeNull();
    expect(card.querySelector("b")).toBeNull();
  });
});
