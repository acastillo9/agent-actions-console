import type { PiExtensionApi, PiExtensionContext, PiToolResult } from "./types.ts";
import {
  APPROVAL_DIALOG_METHODS,
  ArgumentError,
  LIMITS,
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
}

// Keep these references exercised so the imported constants stay aligned with
// the pinned RPC dialog set.
void APPROVAL_DIALOG_METHODS;
