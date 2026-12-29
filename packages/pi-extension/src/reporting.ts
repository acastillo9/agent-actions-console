import type { PiExtensionApi, PiExtensionContext, PiToolResult } from "./types.ts";
import {
  APPROVAL_DIALOG_METHODS,
  ArgumentError,
  LIMITS,
  TASK_STATUSES,
  VERIFICATION_OUTCOMES,
  WORKFLOW_PHASES,
  WORKFLOW_PHASE_STATUSES,
  isRecord,
  optionalBoundedString,
  parseHttpsUrl,
  rejectUnknownKeys,
  requireBoundedString,
  requireEnum,
  validateRepoRelativePath,
  type WorkflowPhase,
  type WorkflowPhaseStatus,
  type WorkflowTaskStatus,
  type VerificationOutcome,
} from "./validation.ts";

export function textResult(text: string, details: unknown): PiToolResult {
  return { content: [{ type: "text", text }], details };
}

const phaseToolParameters = {
  type: "object",
  additionalProperties: false,
  properties: {
    phase: { type: "string", enum: WORKFLOW_PHASES },
    status: { type: "string", enum: WORKFLOW_PHASE_STATUSES },
    summary: { type: "string", maxLength: LIMITS.maxSummaryChars },
    artifactPath: { type: "string", maxLength: LIMITS.maxPathChars },
    pullRequestUrl: { type: "string", maxLength: 1_024 },
    branch: { type: "string", maxLength: 256 },
    commit: { type: "string", maxLength: 64 },
  },
  required: ["phase", "status"],
} as const;

const verificationToolParameters = {
  type: "object",
  additionalProperties: false,
  properties: {
    command: { type: "string", maxLength: LIMITS.maxCommandChars },
    suite: { type: "string", maxLength: LIMITS.maxSuiteChars },
    outcome: { type: "string", enum: VERIFICATION_OUTCOMES },
    evidence: { type: "string", maxLength: LIMITS.maxEvidenceChars },
    artifactPath: { type: "string", maxLength: LIMITS.maxPathChars },
  },
  required: ["command", "outcome"],
} as const;

const todoWriteToolParameters = {
  type: "object",
  additionalProperties: false,
  properties: {
    tasks: {
      type: "array",
      maxItems: LIMITS.maxTasks,
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          id: { type: "string", minLength: 1, maxLength: LIMITS.maxTaskIdChars },
          title: { type: "string", minLength: 1, maxLength: LIMITS.maxSummaryChars },
          status: { type: "string", enum: TASK_STATUSES },
          evidence: { type: "string", maxLength: LIMITS.maxEvidenceChars },
          artifactPath: { type: "string", maxLength: LIMITS.maxPathChars },
        },
        required: ["id", "title", "status"],
      },
    },
  },
  required: ["tasks"],
} as const;

export interface ParsedPhaseReportArgs {
  phase: WorkflowPhase;
  status: WorkflowPhaseStatus;
  summary: string | null;
  artifactPath?: string;
  pullRequestUrl?: string;
  branch?: string;
  commit?: string;
}

export function parsePhaseReportArgs(
  params: unknown,
  ctx: Pick<PiExtensionContext, "cwd">,
): ParsedPhaseReportArgs {
  if (!isRecord(params)) throw new ArgumentError("arguments must be an object");
  rejectUnknownKeys(params, [
    "phase",
    "status",
    "summary",
    "artifactPath",
    "pullRequestUrl",
    "branch",
    "commit",
  ]);
  const phase = requireEnum("phase", params.phase, WORKFLOW_PHASES);
  const status = requireEnum("status", params.status, WORKFLOW_PHASE_STATUSES);
  const summary = optionalBoundedString("summary", params.summary, LIMITS.maxSummaryChars, {
    allowEmpty: true,
  });
  const artifactPath = validateRepoRelativePath("artifactPath", params.artifactPath, ctx.cwd);
  const pullRequestUrl = parseHttpsUrl("pullRequestUrl", params.pullRequestUrl);
  const branch = optionalBoundedString("branch", params.branch, 256, { allowEmpty: true });
  const commit = optionalBoundedString("commit", params.commit, 64, { allowEmpty: true });
  if (commit !== undefined && !/^[0-9a-fA-F]{7,64}$/.test(commit)) {
    throw new ArgumentError("commit must be a 7-64 character hex SHA");
  }
  return {
    phase,
    status,
    summary: summary ?? null,
    ...(artifactPath !== undefined ? { artifactPath } : {}),
    ...(pullRequestUrl !== undefined ? { pullRequestUrl } : {}),
    ...(branch !== undefined ? { branch } : {}),
    ...(commit !== undefined ? { commit } : {}),
  };
}

export function parseVerificationReportArgs(
  params: unknown,
  ctx: Pick<PiExtensionContext, "cwd">,
): {
  command: string;
  suite: string | null;
  outcome: VerificationOutcome;
  evidence: string;
  artifactPath?: string;
} {
  if (!isRecord(params)) throw new ArgumentError("arguments must be an object");
  rejectUnknownKeys(params, ["command", "suite", "outcome", "evidence", "artifactPath"]);
  const command = requireBoundedString("command", params.command, LIMITS.maxCommandChars, {
    trim: true,
  });
  const suite = optionalBoundedString("suite", params.suite, LIMITS.maxSuiteChars, {
    trim: true,
  });
  const outcome = requireEnum("outcome", params.outcome, VERIFICATION_OUTCOMES);
  const evidence = optionalBoundedString("evidence", params.evidence, LIMITS.maxEvidenceChars, {
    allowEmpty: true,
  });
  const artifactPath = validateRepoRelativePath("artifactPath", params.artifactPath, ctx.cwd);
  return {
    command,
    suite: suite ?? null,
    outcome,
    evidence: evidence ?? "",
    ...(artifactPath !== undefined ? { artifactPath } : {}),
  };
}

export interface ParsedTodoTaskItem {
  id: string;
  title: string;
  status: WorkflowTaskStatus;
  evidence?: string;
  artifactPath?: string;
}

export function parseTodoWriteArgs(
  params: unknown,
  ctx: Pick<PiExtensionContext, "cwd">,
): { tasks: ParsedTodoTaskItem[] } {
  if (!isRecord(params)) throw new ArgumentError("arguments must be an object");
  rejectUnknownKeys(params, ["tasks"]);
  if (!Array.isArray(params.tasks)) throw new ArgumentError("tasks must be an array");
  if (params.tasks.length > LIMITS.maxTasks) {
    throw new ArgumentError(`tasks must contain at most ${LIMITS.maxTasks} entries`);
  }
  const seenIds = new Set<string>();
  const tasks: ParsedTodoTaskItem[] = [];
  for (const raw of params.tasks) {
    if (!isRecord(raw)) throw new ArgumentError("Each task must be an object");
    rejectUnknownKeys(raw, ["id", "title", "status", "evidence", "artifactPath"]);
    const id = requireBoundedString("task.id", raw.id, LIMITS.maxTaskIdChars, { trim: true });
    if (seenIds.has(id)) throw new ArgumentError(`Duplicate task id: ${id}`);
    seenIds.add(id);
    const title = requireBoundedString("task.title", raw.title, LIMITS.maxSummaryChars, {
      trim: true,
    });
    const status = requireEnum("task.status", raw.status, TASK_STATUSES);
    const evidence = optionalBoundedString("task.evidence", raw.evidence, LIMITS.maxEvidenceChars, {
      allowEmpty: true,
      trim: true,
    });
    const artifactPath = validateRepoRelativePath("task.artifactPath", raw.artifactPath, ctx.cwd);
    tasks.push({
      id,
      title,
      status,
      ...(evidence !== undefined && evidence.length > 0 ? { evidence } : {}),
      ...(artifactPath !== undefined ? { artifactPath } : {}),
    });
  }
  return { tasks };
}

export function registerReportingTools(pi: PiExtensionApi): void {
  pi.registerTool({
    name: "report_superpowers_phase",
    label: "Report Superpowers phase",
    description:
      "Report the current Superpowers workflow phase, status, and a short summary. " +
      "This is an agent-reported status acknowledgement, not proof of completion or approval. " +
      "Optionally reference a safe repo-relative artifact path. Never report approval from a document.",
    promptSnippet:
      "Report Superpowers phase transitions honestly with report_superpowers_phase (acknowledgement only).",
    promptGuidelines: [
      "Call report_superpowers_phase at each Superpowers transition or when blocked; it only records agent-reported status.",
      "A design or plan file existing is not approval; use request_superpowers_approval for explicit decisions.",
    ],
    parameters: phaseToolParameters,
    executionMode: "sequential",
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const parsed = parsePhaseReportArgs(params, ctx);
      const report = {
        phase: parsed.phase,
        status: parsed.status,
        summary: parsed.summary,
        ...(parsed.artifactPath !== undefined ? { artifactPath: parsed.artifactPath } : {}),
        ...(parsed.pullRequestUrl !== undefined
          ? { pullRequestUrl: parsed.pullRequestUrl }
          : {}),
        ...(parsed.branch !== undefined ? { branch: parsed.branch } : {}),
        ...(parsed.commit !== undefined ? { commit: parsed.commit } : {}),
      };
      return textResult(
        `Acknowledged agent-reported phase ${parsed.phase} (${parsed.status}). ` +
          "This acknowledgement is not independent verification or approval.",
        {
          kind: "phase_report",
          acknowledged: true,
          report,
        },
      );
    },
  });

  pi.registerTool({
    name: "report_verification",
    label: "Report verification",
    description:
      "Report an agent-run verification command/suite, its outcome, and evidence. " +
      "This is labeled agent-reported unless the host independently observed the command result. " +
      "Never report a failing or unrun test as passed.",
    promptSnippet:
      "Report verification outcomes with report_verification; results are agent-reported evidence.",
    promptGuidelines: [
      "Call report_verification after running tests or checks with the exact command, outcome, and concise evidence.",
      "report_verification is labeled agent-reported and does not make unrelated or failed checks green.",
    ],
    parameters: verificationToolParameters,
    executionMode: "sequential",
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const parsed = parseVerificationReportArgs(params, ctx);
      const report = {
        command: parsed.command,
        suite: parsed.suite,
        outcome: parsed.outcome,
        evidence: parsed.evidence,
        ...(parsed.artifactPath !== undefined ? { artifactPath: parsed.artifactPath } : {}),
      };
      return textResult(
        `Recorded agent-reported verification: ${parsed.command} → ${parsed.outcome}. ` +
          "This report is not independently verified by the dashboard.",
        {
          kind: "verification_report",
          independentlyVerified: false,
          report,
        },
      );
    },
  });

  pi.registerTool({
    name: "todo_write",
    label: "Update task checklist",
    description:
      "Update the session's in-memory task checklist for the operator dashboard Tasks tab without " +
      "writing extra plan/TODO files to the repository. Pass the full ordered task list on each " +
      "update. Reported tasks are agent-reported progress, not proof of verification or approval.",
    promptSnippet:
      "Track live implementation/review tasks in memory with todo_write (agent-reported progress).",
    promptGuidelines: [
      "Use todo_write to publish and update your planned tasks (pending, in_progress, completed, parked, deferred) so the console Tasks tab stays current without dirtying the repository.",
      "Always pass the complete ordered list of tasks with stable ids; todo_write is agent-reported progress, not proof of passing verification.",
    ],
    parameters: todoWriteToolParameters,
    executionMode: "sequential",
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const parsed = parseTodoWriteArgs(params, ctx);
      let completed = 0;
      let inProgress = 0;
      let pending = 0;
      for (const task of parsed.tasks) {
        if (task.status === "completed") completed += 1;
        else if (task.status === "in_progress") inProgress += 1;
        else if (task.status === "pending") pending += 1;
      }
      return textResult(
        `Updated agent-reported task list (${parsed.tasks.length} task${
          parsed.tasks.length === 1 ? "" : "s"
        }: ${completed} completed, ${inProgress} in_progress, ${pending} pending). ` +
          "Task status is agent-reported progress, not independent verification.",
        {
          kind: "tasks_report",
          acknowledged: true,
          report: {
            tasks: parsed.tasks,
          },
        },
      );
    },
  });
}

// Keep these references exercised so the imported constants stay aligned with
// the pinned RPC dialog set.
void APPROVAL_DIALOG_METHODS;
