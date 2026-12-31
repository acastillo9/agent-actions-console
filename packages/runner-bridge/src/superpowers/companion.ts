import {
  CompanionApprovalResultDetailsSchema,
  CompanionApprovalToolArgsSchema,
  CompanionPhaseResultDetailsSchema,
  CompanionPhaseToolArgsSchema,
  CompanionTodoWriteResultDetailsSchema,
  CompanionTodoWriteToolArgsSchema,
  CompanionVerificationResultDetailsSchema,
  CompanionVerificationToolArgsSchema,
  WORKFLOW_LIMITS,
  normalizeVerificationCommand,
  type ApprovalChoice,
  type ApprovalReportRecord,
  type FactoryGateName,
  type PhaseReportRecord,
  type TasksReportRecord,
  type TodoTaskItem,
  type VerificationReportRecord,
  type WorkflowReportPayload,
} from "@agent-actions-console/protocol";

export const COMPANION_TOOL_NAMES = [
  "report_superpowers_phase",
  "request_superpowers_approval",
  "report_verification",
  "todo_write",
] as const;
export type CompanionToolName = (typeof COMPANION_TOOL_NAMES)[number];

export function isCompanionToolName(name: string): name is CompanionToolName {
  return (COMPANION_TOOL_NAMES as readonly string[]).includes(name);
}

export type PendingCompanionCall =
  | {
      tool: "report_superpowers_phase";
      toolCallId: string;
      args: ReturnType<typeof CompanionPhaseToolArgsSchema.parse>;
    }
  | {
      tool: "request_superpowers_approval";
      toolCallId: string;
      args: ReturnType<typeof CompanionApprovalToolArgsSchema.parse>;
      pendingReport: ApprovalReportRecord;
      missingPrerequisites?: FactoryGateName[];
    }
  | {
      tool: "report_verification";
      toolCallId: string;
      args: ReturnType<typeof CompanionVerificationToolArgsSchema.parse>;
    }
  | {
      tool: "todo_write";
      toolCallId: string;
      args: ReturnType<typeof CompanionTodoWriteToolArgsSchema.parse>;
    };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function bounded(value: string, max: number): string {
  return value.length > max ? value.slice(0, max) : value;
}

function normalizedChoices(
  choices: ReturnType<typeof CompanionApprovalToolArgsSchema.parse>["choices"],
): ApprovalChoice[] {
  if (choices === undefined || choices.length === 0) {
    return [
      { label: "Approve", approved: true },
      { label: "Decline", approved: false },
    ];
  }
  return choices.map((choice) => ({
    label: bounded(choice.label, WORKFLOW_LIMITS.maxChoiceChars),
    approved: choice.approved === true,
  }));
}

export function parseCompanionToolStart(
  toolName: string,
  toolCallId: string,
  args: unknown,
): PendingCompanionCall | null {
  if (!isCompanionToolName(toolName)) return null;
  const normalizedCallId = bounded(toolCallId, WORKFLOW_LIMITS.maxToolCallIdChars);
  if (toolName === "report_superpowers_phase") {
    const parsed = CompanionPhaseToolArgsSchema.safeParse(args);
    if (!parsed.success) return null;
    return { tool: toolName, toolCallId: normalizedCallId, args: parsed.data };
  }
  if (toolName === "report_verification") {
    const parsed = CompanionVerificationToolArgsSchema.safeParse(args);
    if (!parsed.success) return null;
    return { tool: toolName, toolCallId: normalizedCallId, args: parsed.data };
  }
  if (toolName === "todo_write") {
    const parsed = CompanionTodoWriteToolArgsSchema.safeParse(args);
    if (!parsed.success) return null;
    return { tool: toolName, toolCallId: normalizedCallId, args: parsed.data };
  }
  const parsed = CompanionApprovalToolArgsSchema.safeParse(args);
  if (!parsed.success) return null;
  const dialog = parsed.data.dialog ?? (parsed.data.choices !== undefined ? "select" : "confirm");
  const choices = normalizedChoices(parsed.data.choices);
  const summary = bounded(parsed.data.summary, WORKFLOW_LIMITS.maxSummaryChars);
  const pendingReport: ApprovalReportRecord = {
    reportType: "approval",
    source: "reported",
    toolCallId: normalizedCallId,
    approvalId: bounded(`approval:${normalizedCallId}`, 256),
    approvalKind: parsed.data.kind,
    summary,
    ...(parsed.data.artifactPath !== undefined ? { artifactPath: parsed.data.artifactPath } : {}),
    choices,
    expectedDialog: dialog,
    outcome: null,
    selectedChoice: null,
    approved: null,
  };
  return {
    tool: toolName,
    toolCallId: normalizedCallId,
    args: parsed.data,
    pendingReport,
  };
}

function extractDetails(result: unknown): unknown {
  if (!isRecord(result)) return result;
  if ("details" in result) return result.details;
  return result;
}

function approvalBase(
  pending: Extract<PendingCompanionCall, { tool: "request_superpowers_approval" }>,
): ApprovalReportRecord {
  return { ...pending.pendingReport, outcome: "error", selectedChoice: null, approved: false };
}

export function parseCompanionToolEnd(
  pending: PendingCompanionCall,
  result: unknown,
  isError: boolean,
): WorkflowReportPayload | null {
  if (pending.tool === "report_superpowers_phase") {
    if (isError) return null;
    const details = CompanionPhaseResultDetailsSchema.safeParse(extractDetails(result));
    if (details.success) {
      const report = details.data.report;
      const parsed: PhaseReportRecord = {
        reportType: "phase",
        source: "reported",
        toolCallId: pending.toolCallId,
        phase: report.phase,
        phaseStatus: report.status,
        summary:
          report.summary !== null
            ? bounded(report.summary, WORKFLOW_LIMITS.maxSummaryChars)
            : null,
        ...(report.artifactPath !== undefined ? { artifactPath: report.artifactPath } : {}),
        ...(report.pullRequestUrl !== undefined
          ? { pullRequestUrl: report.pullRequestUrl }
          : {}),
        ...(report.branch !== undefined ? { branch: report.branch } : {}),
        ...(report.commit !== undefined ? { commit: report.commit } : {}),
      };
      return parsed;
    }
    // Fallback for third-party/mocked hosts that skip details but successfully ack.
    const args = pending.args;
    return {
      reportType: "phase",
      source: "reported",
      toolCallId: pending.toolCallId,
      phase: args.phase,
      phaseStatus: args.status,
      summary:
        args.summary !== undefined ? bounded(args.summary, WORKFLOW_LIMITS.maxSummaryChars) : null,
      ...(args.artifactPath !== undefined ? { artifactPath: args.artifactPath } : {}),
      ...(args.pullRequestUrl !== undefined ? { pullRequestUrl: args.pullRequestUrl } : {}),
      ...(args.branch !== undefined ? { branch: args.branch } : {}),
      ...(args.commit !== undefined ? { commit: args.commit } : {}),
    };
  }

  if (pending.tool === "report_verification") {
    if (isError) return null;
    const details = CompanionVerificationResultDetailsSchema.safeParse(extractDetails(result));
    if (details.success) {
      const report = details.data.report;
      return {
        reportType: "verification",
        source: "reported",
        toolCallId: pending.toolCallId,
        command: bounded(report.command, WORKFLOW_LIMITS.maxCommandChars),
        suite:
          report.suite !== null ? bounded(report.suite, WORKFLOW_LIMITS.maxSuiteChars) : null,
        outcome: report.outcome,
        evidence: bounded(report.evidence, WORKFLOW_LIMITS.maxEvidenceChars),
        ...(report.artifactPath !== undefined ? { artifactPath: report.artifactPath } : {}),
        independentlyVerified: false,
      };
    }
    const args = pending.args;
    return {
      reportType: "verification",
      source: "reported",
      toolCallId: pending.toolCallId,
      command: bounded(args.command, WORKFLOW_LIMITS.maxCommandChars),
      suite: args.suite !== undefined ? bounded(args.suite, WORKFLOW_LIMITS.maxSuiteChars) : null,
      outcome: args.outcome,
      evidence: bounded(args.evidence, WORKFLOW_LIMITS.maxEvidenceChars),
      ...(args.artifactPath !== undefined ? { artifactPath: args.artifactPath } : {}),
      independentlyVerified: false,
    };
  }

  if (pending.tool === "todo_write") {
    if (isError) return null;
    const normalizeItems = (items: TodoTaskItem[]): TodoTaskItem[] =>
      items.slice(0, WORKFLOW_LIMITS.maxTasks).map((item) => ({
        id: bounded(item.id, 128),
        title: bounded(item.title, WORKFLOW_LIMITS.maxSummaryChars),
        status: item.status,
        ...(item.evidence !== undefined
          ? {
              evidence:
                item.evidence !== null
                  ? bounded(item.evidence, WORKFLOW_LIMITS.maxEvidenceChars)
                  : null,
            }
          : {}),
        ...(item.artifactPath !== undefined ? { artifactPath: item.artifactPath } : {}),
      }));
    const details = CompanionTodoWriteResultDetailsSchema.safeParse(extractDetails(result));
    const tasks = details.success
      ? normalizeItems(details.data.report.tasks)
      : normalizeItems(pending.args.tasks);
    const parsed: TasksReportRecord = {
      reportType: "tasks",
      source: "reported",
      toolCallId: pending.toolCallId,
      tasks,
    };
    return parsed;
  }

  // A blocked readiness check never opened a human approval request.
  if (pending.missingPrerequisites?.length) return null;
  if (isError) return approvalBase(pending);
  const details = CompanionApprovalResultDetailsSchema.safeParse(extractDetails(result));
  if (!details.success) return approvalBase(pending);
  const approval = details.data.approval;
  const approved = approval.approved === true && approval.outcome === "approved";
  const choices =
    approval.choices.length > 0
      ? approval.choices.map((choice) => ({
          label: bounded(choice.label, WORKFLOW_LIMITS.maxChoiceChars),
          approved: choice.approved === true,
        }))
      : pending.pendingReport.choices;
  return {
    reportType: "approval",
    source: "reported",
    toolCallId: pending.toolCallId,
    approvalId: pending.pendingReport.approvalId,
    approvalKind: approval.approvalKind,
    summary: bounded(approval.summary, WORKFLOW_LIMITS.maxSummaryChars),
    ...(approval.artifactPath !== undefined ? { artifactPath: approval.artifactPath } : {}),
    choices,
    expectedDialog: approval.dialog,
    outcome: approval.outcome,
    selectedChoice:
      approval.selectedChoice !== null
        ? bounded(approval.selectedChoice, WORKFLOW_LIMITS.maxChoiceChars)
        : null,
    approved,
    timedOut: approval.timedOut,
  };
}

const TEST_COMMAND_RE =
  /(?:^|[;&|]\s*)(?:node\s+--test\b|(?:pnpm|npm|yarn|bun)\s+(?:run\s+)?test\b|vitest\b|pytest\b|cargo\s+test\b|go\s+test\b|make\s+test\b)/i;

/** Recognizes only explicit test-runner commands for observed verification. */
export function detectObservedVerification(
  toolName: string,
  args: unknown,
): { command: string } | null {
  if (toolName !== "bash" && toolName !== "powershell") return null;
  if (!isRecord(args)) return null;
  const raw =
    typeof args.command === "string"
      ? args.command
      : typeof args.cmd === "string"
        ? args.cmd
        : null;
  if (raw === null) return null;
  const input = raw.trim();
  if (input.length === 0 || input.length > WORKFLOW_LIMITS.maxCommandChars) return null;
  const command = toolName === "bash" ? normalizeVerificationCommand(input) : input;
  // A shell pipeline or fallback can succeed even when the test process failed.
  if (command !== input && /[;&|<>`\r\n()]/.test(command)) return null;
  if (!TEST_COMMAND_RE.test(command)) return null;
  return { command };
}

export function makeObservedVerificationReport(
  toolName: string,
  toolCallId: string,
  command: string,
  isError: boolean,
): VerificationReportRecord {
  return {
    reportType: "verification",
    source: "observed",
    toolCallId: bounded(toolCallId, WORKFLOW_LIMITS.maxToolCallIdChars),
    command: bounded(command, WORKFLOW_LIMITS.maxCommandChars),
    suite: null,
    outcome: isError ? "failed" : "passed",
    evidence: bounded(
      `Pi ${toolName} tool result isError=${isError} (host-observed tool result, not a test log)`,
      WORKFLOW_LIMITS.maxEvidenceChars,
    ),
    independentlyVerified: true,
  };
}

export function detectCapabilityTool(toolName: string): "subagent" | "task" | null {
  const lower = toolName.toLowerCase();
  if (lower === "subagent" || lower.startsWith("subagent_")) return "subagent";
  if (
    lower === "task" ||
    lower === "todo" ||
    lower === "todo_write" ||
    lower === "todowrite" ||
    lower.startsWith("task_")
  ) {
    return "task";
  }
  return null;
}
