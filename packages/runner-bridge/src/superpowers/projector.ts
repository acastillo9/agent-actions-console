import { createHash } from "node:crypto";
import {
  ARTIFACT_LIMITS,
  WORKFLOW_LIMITS,
  WORKFLOW_PHASES,
  isSafeRepoRelativePath,
  verificationKey,
  type ApprovalChoice,
  type ApprovalDialogMethod,
  type ApprovalOutcome,
  type BridgeEvent,
  type EvidenceSource,
  type FinishOption,
  type FinishOptionId,
  type TodoTaskItem,
  type WorkflowApprovalProjection,
  type WorkflowArtifactSnapshot,
  type WorkflowCapabilities,
  type WorkflowConflict,
  type WorkflowExecutionProjection,
  type WorkflowFinding,
  type WorkflowFinishProjection,
  type WorkflowPhase,
  type WorkflowPhaseProjection,
  type WorkflowPhaseStatus,
  type WorkflowProjectionSnapshot,
  type WorkflowReportPayload,
  type WorkflowTask,
  type WorkflowVerification,
} from "@agent-actions-console/protocol";
import { parseLedgerMarkdown } from "./ledger-parser.js";
import { parsePlanMarkdown } from "./plan-parser.js";

export const WORKFLOW_EPOCH = "1970-01-01T00:00:00.000Z";

const DIALOG_METHODS = new Set<ApprovalDialogMethod>(["select", "confirm", "input", "editor"]);

const EVIDENCE_RANK: Record<EvidenceSource, number> = {
  unknown: 0,
  inferred: 1,
  observed: 2,
  reported: 3,
};

export function defaultWorkflowCapabilities(
  input: Partial<WorkflowCapabilities> = {},
): WorkflowCapabilities {
  return {
    detachedCi: input.detachedCi ?? false,
    finishPublishEnabled: input.finishPublishEnabled ?? false,
    executionMode: input.executionMode ?? "inline",
    companionConfigured: input.companionConfigured ?? false,
    subagentAvailable: input.subagentAvailable ?? false,
    taskToolAvailable: input.taskToolAvailable ?? false,
  };
}

function bounded(value: string, max: number): string {
  return value.length > max ? value.slice(0, max) : value;
}

function cloneChoices(choices: ApprovalChoice[]): ApprovalChoice[] {
  return choices.map((choice) => ({ label: choice.label, approved: choice.approved }));
}

function clonePhase(entry: WorkflowPhaseProjection): WorkflowPhaseProjection {
  return { ...entry };
}

function verificationKeyId(
  source: EvidenceSource,
  command: string,
  suite: string | null,
): string {
  const key = verificationKey(command, suite);
  return `verification:${source}:${createHash("sha256").update(key).digest("hex")}`;
}

interface ApprovalInternal {
  id: string;
  kind: WorkflowApprovalProjection["kind"];
  summary: string;
  artifactPath?: string;
  choices: ApprovalChoice[];
  toolCallId?: string;
  expectedDialog?: ApprovalDialogMethod;
  createdAt: string;
  updatedAt: string;
  sourceEventSequence?: number;
  reportedOutcome: ApprovalOutcome | null;
  reportedApproved: boolean | null;
  reportedSelected: string | null;
  dialogRequestId?: string;
  dialogResolution: "answered" | "cancelled" | "expired" | null;
  terminalNonApproval: "cancelled" | "expired" | null;
}

interface VerificationInternal {
  record: WorkflowVerification;
  sequence: number;
}

function finishOptionsFor(capabilities: WorkflowCapabilities): FinishOption[] {
  const detached = capabilities.detachedCi;
  const options: FinishOption[] = [];
  options.push({
    id: "push_pr",
    label: "Push branch and create pull request",
    available: capabilities.finishPublishEnabled,
    ...(capabilities.finishPublishEnabled
      ? {}
      : {
          reason: detached
            ? "Push/PR publishing is disabled for this detached CI run (read-only permissions)."
            : "Push/PR publishing is disabled unless explicitly enabled for this run.",
        }),
  });
  options.push({
    id: "keep_branch",
    label: "Keep branch (no push)",
    available: true,
    ...(detached
      ? { reason: "Runs in an ephemeral detached CI workspace; keeping the branch creates no remote branch." }
      : {}),
  });
  options.push({
    id: "merge_local",
    label: "Merge locally (explicit)",
    available: !detached,
    ...(detached ? { reason: "Detached CI checkout has no local branch to merge into." } : {}),
  });
  return options;
}

export function inferFinishOptionId(choice: string | null): FinishOptionId | null {
  if (choice === null) return null;
  if (/merge/i.test(choice)) return "merge_local";
  if (/keep|as[- ]is|no push|branch only/i.test(choice)) return "keep_branch";
  if (/push|pull\s*request|\bpr\b|publish|create\s+pr/i.test(choice)) return "push_pr";
  return null;
}

function approvalProjectionPhase(kind: WorkflowApprovalProjection["kind"]): WorkflowPhase | null {
  switch (kind) {
    case "design":
      return "design_review";
    case "plan":
      return "plan_review";
    case "finish":
      return "finishing";
    case "security_sensitive":
      return null;
  }
}

/**
 * Pure, deterministic projection over durable bridge events. Raw events and
 * workflow reports/artifacts remain the audit source; projections can always
 * be rebuilt without rewriting history. Phases/evidence never reuse run or
 * transport statuses.
 */
export function buildWorkflowProjection(
  events: BridgeEvent[],
  capabilitiesInput: Partial<WorkflowCapabilities> = {},
): WorkflowProjectionSnapshot {
  const capabilities = defaultWorkflowCapabilities(capabilitiesInput);
  const ordered = [...events]
    .filter((event) => event.sequence > 0)
    .sort((a, b) => a.sequence - b.sequence);

  let lastRelevantTimestamp = WORKFLOW_EPOCH;
  let lastSequence = 0;
  let currentPhase: WorkflowPhase = "unknown";
  let currentPhaseSource: EvidenceSource = "unknown";
  let currentRank = 0;
  let currentSequence = 0;

  const phases = new Map<WorkflowPhase, WorkflowPhaseProjection>();
  for (const phase of WORKFLOW_PHASES) {
    phases.set(phase, {
      phase,
      status: "unknown",
      summary: null,
      source: "unknown",
      updatedAt: WORKFLOW_EPOCH,
    });
  }

  const conflicts: WorkflowConflict[] = [];
  const notes: string[] = [];
  const addConflict = (id: string, summary: string, sourceSequences: number[]): void => {
    if (conflicts.length >= WORKFLOW_LIMITS.maxConflicts) return;
    if (conflicts.some((conflict) => conflict.id === id)) return;
    conflicts.push({
      id: bounded(id, 512),
      summary: bounded(summary, WORKFLOW_LIMITS.maxConflictSummaryChars),
      sourceSequences: sourceSequences.slice(0, 20),
    });
  };
  const addNote = (note: string): void => {
    const clipped = bounded(note, WORKFLOW_LIMITS.maxEvidenceChars);
    if (!notes.includes(clipped) && notes.length < WORKFLOW_LIMITS.maxNotes) notes.push(clipped);
  };

  const setCurrent = (
    phase: WorkflowPhase,
    source: EvidenceSource,
    sequence: number,
  ): void => {
    if (phase === "unknown") return;
    const rank = EVIDENCE_RANK[source];
    if (rank > currentRank || (rank === currentRank && sequence >= currentSequence)) {
      currentPhase = phase;
      currentPhaseSource = source;
      currentRank = rank;
      currentSequence = sequence;
    }
  };

  const applyPhase = (
    phase: WorkflowPhase,
    status: WorkflowPhaseStatus,
    summary: string | null,
    source: EvidenceSource,
    sequence: number,
    timestamp: string,
    extra: { artifactPath?: string; sourceToolCallId?: string } = {},
  ): void => {
    const existing = phases.get(phase);
    if (!existing) return;
    if (source === "inferred" && (existing.source === "reported" || existing.source === "observed")) {
      return;
    }
    if (
      source === "reported" &&
      existing.source === "reported" &&
      existing.status === "completed" &&
      status !== "completed"
    ) {
      addConflict(
        `phase-conflict:${phase}:${sequence}`,
        `Conflicting phase reports for ${phase}: completed (sequence ${existing.sourceEventSequence ?? "?"}) then ${status} (sequence ${sequence}); latest report kept`,
        [existing.sourceEventSequence ?? 0, sequence],
      );
    }
    phases.set(phase, {
      phase,
      status,
      summary: summary !== null ? bounded(summary, WORKFLOW_LIMITS.maxSummaryChars) : null,
      source,
      ...(extra.artifactPath !== undefined && isSafeRepoRelativePath(extra.artifactPath)
        ? { artifactPath: extra.artifactPath }
        : {}),
      sourceEventSequence: sequence,
      ...(extra.sourceToolCallId !== undefined
        ? { sourceToolCallId: extra.sourceToolCallId }
        : {}),
      updatedAt: timestamp,
    });
    if (status === "active" || status === "waiting_for_approval" || status === "blocked") {
      setCurrent(phase, source, sequence);
    } else if (status === "completed") {
      setCurrent(phase === "complete" ? "complete" : phase, source, sequence);
    }
  };

  const approvals = new Map<string, ApprovalInternal>();
  const pendingApprovalIds: string[] = [];
  const artifactSnapshots = new Map<string, WorkflowArtifactSnapshot>();
  let latestArtifactSequence = 0;
  let artifactLimit: WorkflowProjectionSnapshot["artifactLimit"] = null;
  const verificationInternals = new Map<string, VerificationInternal>();
  let latestReportedTasks: { tasks: TodoTaskItem[]; sequence: number } | null = null;
  let latestBranchReport: { branch: string | null; sequence: number; source: EvidenceSource } | null = null;
  let latestCommitReport: { commit: string | null; sequence: number; source: EvidenceSource } | null = null;
  let latestPullRequestReport: { url: string | null; sequence: number } | null = null;
  let latestDiffGitRef: {
    branch: string | null;
    commit: string | null;
    sequence: number;
  } | null = null;
  let subagentAvailable = capabilities.subagentAvailable;
  let taskToolAvailable = capabilities.taskToolAvailable;

  const processApprovalReport = (
    report: Extract<WorkflowReportPayload, { reportType: "approval" }>,
    event: Extract<BridgeEvent, { type: "workflow_report" }>,
  ): void => {
    let record = approvals.get(report.approvalId);
    if (!record) {
      record = {
        id: report.approvalId,
        kind: report.approvalKind,
        summary: report.summary,
        ...(report.artifactPath !== undefined ? { artifactPath: report.artifactPath } : {}),
        choices: cloneChoices(report.choices),
        ...(report.expectedDialog !== undefined ? { expectedDialog: report.expectedDialog } : {}),
        createdAt: event.timestamp,
        updatedAt: event.timestamp,
        sourceEventSequence: event.sequence,
        reportedOutcome: report.outcome,
        reportedApproved: report.approved,
        reportedSelected: report.selectedChoice,
        dialogResolution: null,
        terminalNonApproval: null,
      };
      record.toolCallId = report.toolCallId;
      approvals.set(record.id, record);
      if (record.reportedOutcome === null || record.reportedOutcome === "pending") {
        pendingApprovalIds.push(record.id);
      }
      if (record.reportedOutcome === "cancelled" || record.reportedOutcome === "expired") {
        record.terminalNonApproval = record.reportedOutcome;
      }
    } else {
      record.kind = report.approvalKind;
      record.summary = report.summary;
      if (report.artifactPath !== undefined) record.artifactPath = report.artifactPath;
      if (report.choices.length > 0) record.choices = cloneChoices(report.choices);
      if (report.expectedDialog !== undefined) record.expectedDialog = report.expectedDialog;
      record.toolCallId = report.toolCallId;
      record.updatedAt = event.timestamp;
      record.sourceEventSequence = event.sequence;
      if (report.outcome !== null) {
        record.reportedOutcome = report.outcome;
        record.reportedApproved = report.approved;
        record.reportedSelected = report.selectedChoice;
        if (record.reportedOutcome === "cancelled" || record.reportedOutcome === "expired") {
          record.terminalNonApproval = record.reportedOutcome;
        }
        if (record.reportedOutcome === "approved" && record.terminalNonApproval !== null) {
          addConflict(
            `approval-conflict:${record.id}:${event.sequence}`,
            `Approval ${record.id} reported approved after ${record.terminalNonApproval}; non-approval kept`,
            [record.sourceEventSequence ?? 0, event.sequence],
          );
        }
        const pendingIndex = pendingApprovalIds.indexOf(record.id);
        if (pendingIndex >= 0 && record.reportedOutcome !== "pending") {
          pendingApprovalIds.splice(pendingIndex, 1);
        }
      }
    }

    const phase = approvalProjectionPhase(record.kind);
    if (phase !== null) {
      if (report.outcome === null || report.outcome === "pending") {
        applyPhase(
          phase,
          "waiting_for_approval",
          `Awaiting operator ${record.kind} approval: ${record.summary}`,
          "reported",
          event.sequence,
          event.timestamp,
          { sourceToolCallId: report.toolCallId },
        );
      } else if (report.outcome === "approved" && report.approved === true) {
        if (record.kind === "finish") {
          applyPhase(
            phase,
            "active",
            `Finish choice approved: ${record.reportedSelected ?? record.summary}`,
            "reported",
            event.sequence,
            event.timestamp,
            { sourceToolCallId: report.toolCallId },
          );
        } else {
          applyPhase(
            phase,
            "completed",
            `Operator approved ${record.kind}: ${record.summary}`,
            "reported",
            event.sequence,
            event.timestamp,
            { sourceToolCallId: report.toolCallId },
          );
        }
      } else if (
        report.outcome === "declined" ||
        report.outcome === "cancelled" ||
        report.outcome === "expired" ||
        report.outcome === "answered"
      ) {
        applyPhase(
          phase,
          "active",
          `Approval not granted (${report.outcome}): ${record.summary}`,
          "reported",
          event.sequence,
          event.timestamp,
          { sourceToolCallId: report.toolCallId },
        );
      }
    }
  };

  for (const event of ordered) {
    if (event.sequence <= lastSequence) continue;
    lastSequence = event.sequence;

    switch (event.type) {
      case "workflow_report": {
        lastRelevantTimestamp = event.timestamp;
        const report = event.payload;
        if (report.reportType === "phase") {
          if (report.phase === "blocked") {
            applyPhase("blocked", "blocked", report.summary, report.source, event.sequence, event.timestamp, {
              ...(report.artifactPath !== undefined ? { artifactPath: report.artifactPath } : {}),
              sourceToolCallId: report.toolCallId,
            });
            setCurrent("blocked", report.source, event.sequence);
          } else {
            applyPhase(
              report.phase,
              report.phaseStatus,
              report.summary,
              report.source,
              event.sequence,
              event.timestamp,
              {
                ...(report.artifactPath !== undefined ? { artifactPath: report.artifactPath } : {}),
                sourceToolCallId: report.toolCallId,
              },
            );
          }
          if (report.pullRequestUrl !== undefined) {
            latestPullRequestReport = {
              url: report.pullRequestUrl,
              sequence: event.sequence,
            };
          }
          if (report.branch !== undefined) {
            latestBranchReport = {
              branch: report.branch,
              sequence: event.sequence,
              source: report.source,
            };
          }
          if (report.commit !== undefined) {
            latestCommitReport = {
              commit: report.commit,
              sequence: event.sequence,
              source: report.source,
            };
          }
        } else if (report.reportType === "approval") {
          processApprovalReport(report, event);
        } else if (report.reportType === "tasks") {
          latestReportedTasks = {
            tasks: report.tasks.slice(0, WORKFLOW_LIMITS.maxTasks),
            sequence: event.sequence,
          };
          taskToolAvailable = true;
        } else if (report.reportType === "verification") {
          const id = verificationKeyId(report.source, report.command, report.suite);
          const existing = verificationInternals.get(id);
          const record: WorkflowVerification = {
            id,
            command: bounded(report.command, WORKFLOW_LIMITS.maxCommandChars),
            suite: report.suite !== null ? bounded(report.suite, WORKFLOW_LIMITS.maxSuiteChars) : null,
            outcome: report.outcome,
            evidence: bounded(report.evidence, WORKFLOW_LIMITS.maxEvidenceChars),
            source: report.source,
            independentlyVerified:
              report.source === "observed" ? true : report.independentlyVerified,
            ...(report.artifactPath !== undefined
              ? { artifactPath: report.artifactPath }
              : {}),
            timestamp: event.timestamp,
          };
          if (existing && existing.record.outcome !== record.outcome) {
            addConflict(
              `verification-change:${id}:${event.sequence}`,
              `Verification "${record.command}" changed from ${existing.record.outcome} (${existing.record.source}) to ${record.outcome} (${record.source})`,
              [existing.sequence, event.sequence],
            );
          }
          // An inconclusive retry cannot erase failure evidence from the projection.
          if (existing?.record.outcome !== "failed" || record.outcome !== "unknown") {
            verificationInternals.set(id, { record, sequence: event.sequence });
          }
        }
        break;
      }
      case "workflow_artifact": {
        lastRelevantTimestamp = event.timestamp;
        const snapshot = event.payload;
        if (!isSafeRepoRelativePath(snapshot.path)) break;
        artifactSnapshots.set(snapshot.path, snapshot);
        latestArtifactSequence = event.sequence;
        if (snapshot.collection !== undefined) {
          artifactLimit = { ...snapshot.collection };
        }
        if (snapshot.kind === "diff" && snapshot.gitRef !== undefined) {
          latestDiffGitRef = {
            branch: snapshot.gitRef.branch,
            commit: snapshot.gitRef.commit,
            sequence: event.sequence,
          };
        }
        if (snapshot.content !== null) {
          if (snapshot.kind === "spec") {
            applyPhase(
              "design_review",
              "active",
              `Design/spec artifact observed: ${snapshot.path} (artifact existence is not approval)`,
              "inferred",
              event.sequence,
              event.timestamp,
              { artifactPath: snapshot.path },
            );
          } else if (snapshot.kind === "plan") {
            applyPhase(
              "plan_review",
              "active",
              `Plan artifact observed: ${snapshot.path} (plan creation is not approval)`,
              "inferred",
              event.sequence,
              event.timestamp,
              { artifactPath: snapshot.path },
            );
          } else if (snapshot.kind === "ledger") {
            const parsed = parseLedgerMarkdown(snapshot.content);
            const completed = parsed.entries.filter((entry) => entry.type === "complete").length;
            if (completed > 0) {
              applyPhase(
                "execution",
                "active",
                `SDD ledger records ${completed} completed task(s) in ${snapshot.path} (evidence, not proof)`,
                "inferred",
                event.sequence,
                event.timestamp,
                { artifactPath: snapshot.path },
              );
            }
          } else if (snapshot.kind === "review") {
            applyPhase(
              "review",
              "active",
              `Review artifact observed: ${snapshot.path}`,
              "inferred",
              event.sequence,
              event.timestamp,
              { artifactPath: snapshot.path },
            );
          }
        }
        break;
      }
      case "extension_ui_request": {
        const payload = event.payload;
        if (!DIALOG_METHODS.has(payload.method as ApprovalDialogMethod)) break;
        lastRelevantTimestamp = event.timestamp;
        const method = payload.method as ApprovalDialogMethod;
        const candidateId = pendingApprovalIds.find((id) => {
          const approval = approvals.get(id);
          if (!approval || approval.dialogRequestId !== undefined) return false;
          return approval.expectedDialog === undefined || approval.expectedDialog === method;
        });
        if (candidateId !== undefined) {
          const approval = approvals.get(candidateId);
          if (approval) {
            approval.dialogRequestId = payload.requestId;
            approval.expectedDialog = method;
            approval.updatedAt = event.timestamp;
            approval.sourceEventSequence = event.sequence;
            const index = pendingApprovalIds.indexOf(candidateId);
            if (index >= 0) pendingApprovalIds.splice(index, 1);
          }
        }
        break;
      }
      case "dialog_resolved": {
        lastRelevantTimestamp = event.timestamp;
        const requestId = event.payload.requestId;
        const resolution = event.payload.resolution;
        for (const approval of approvals.values()) {
          if (approval.dialogRequestId !== requestId) continue;
          approval.dialogResolution = resolution;
          approval.updatedAt = event.timestamp;
          approval.sourceEventSequence = event.sequence;
          if (resolution === "cancelled" || resolution === "expired") {
            approval.terminalNonApproval = resolution;
          }
          if (resolution === "cancelled") {
            const phase = approvalProjectionPhase(approval.kind);
            if (phase !== null) {
              applyPhase(
                phase,
                "active",
                `Approval dialog cancelled (not approved): ${approval.summary}`,
                "reported",
                event.sequence,
                event.timestamp,
                approval.toolCallId !== undefined
                  ? { sourceToolCallId: approval.toolCallId }
                  : {},
              );
            }
          } else if (resolution === "expired") {
            const phase = approvalProjectionPhase(approval.kind);
            if (phase !== null) {
              applyPhase(
                phase,
                "active",
                `Approval dialog expired (not approved): ${approval.summary}`,
                "reported",
                event.sequence,
                event.timestamp,
                approval.toolCallId !== undefined
                  ? { sourceToolCallId: approval.toolCallId }
                  : {},
              );
            }
          }
          break;
        }
        break;
      }
      case "tool_start": {
        const name = event.payload.toolName.toLowerCase();
        let changed = false;
        if (name === "subagent" || name.startsWith("subagent_")) {
          if (!subagentAvailable) {
            subagentAvailable = true;
            changed = true;
          }
        }
        if (
          name === "task" ||
          name === "todo" ||
          name === "todo_write" ||
          name === "todowrite" ||
          name.startsWith("task_")
        ) {
          if (!taskToolAvailable) {
            taskToolAvailable = true;
            changed = true;
          }
        }
        if (changed) lastRelevantTimestamp = event.timestamp;
        break;
      }
      default:
        break;
    }
  }

  // ------------------------------------------------------------------
  // Tasks, findings, verification derived from latest durable artifacts
  // ------------------------------------------------------------------
  const tasks: WorkflowTask[] = [];
  const findings: WorkflowFinding[] = [];
  const artifactEntries = [...artifactSnapshots.values()].sort((a, b) =>
    a.path.localeCompare(b.path),
  );

  // Plans first so ledger completion/evidence lines update the matching plan task
  // rather than creating ordering-dependent duplicate rows.
  for (const snapshot of artifactEntries) {
    if (snapshot.content === null) continue;
    if (snapshot.kind !== "plan") continue;
    const parsed = parsePlanMarkdown(snapshot.content, snapshot.path);
    for (const task of parsed.tasks) {
      if (tasks.length >= WORKFLOW_LIMITS.maxTasks) break;
      tasks.push(task);
    }
    if (parsed.malformedCheckboxLines > 0) {
      addNote(
        `Plan ${snapshot.path}: ${parsed.malformedCheckboxLines} malformed checkbox line(s) ignored; raw artifact preserved.`,
      );
    }
    if (parsed.truncated) {
      addNote(`Plan ${snapshot.path}: task count truncated at ${WORKFLOW_LIMITS.maxTasksPerPlan}.`);
    }
  }

  for (const snapshot of artifactEntries) {
    if (snapshot.content === null) continue;
    if (snapshot.kind !== "ledger") continue;
    const parsed = parseLedgerMarkdown(snapshot.content);
    if (parsed.malformedLines > 0) {
      addNote(
        `Ledger ${snapshot.path}: ${parsed.malformedLines} malformed ledger line(s) ignored; raw artifact preserved.`,
      );
    }
    if (parsed.truncated) {
      addNote(`Ledger ${snapshot.path}: entries truncated.`);
    }
    for (const entry of parsed.entries) {
      if (entry.type === "complete") {
        const existing =
          tasks.find((task) => task.taskNumber === entry.taskNumber) ??
          tasks.find((task) => task.id === `${snapshot.path}:L${entry.line}`);
        if (existing) {
          existing.status = "completed";
          existing.source = "inferred";
          existing.evidence = entry.raw;
        } else if (tasks.length < WORKFLOW_LIMITS.maxTasks) {
          tasks.push({
            id: `${snapshot.path}:L${entry.line}`,
            taskNumber: entry.taskNumber,
            title: `Task ${entry.taskNumber} complete (ledger)`,
            status: "completed",
            source: "inferred",
            artifactPath: snapshot.path,
            line: entry.line,
            evidence: entry.raw,
          });
        }
        if (entry.tests !== null && findings.length < WORKFLOW_LIMITS.maxFindings) {
          const exitMatch = /(?:→|->)\s*exit\s+(\d+)/i.exec(entry.tests);
          if (exitMatch?.[1] !== undefined) {
            const exitCode = Number(exitMatch[1]);
            const commandMatch = /^(.+?)\s*(?:→|->)/.exec(entry.tests);
            const command = (commandMatch?.[1] ?? `Task ${entry.taskNumber} tests`).trim();
            const outcome = exitCode === 0 ? "passed" : "failed";
            const id = verificationKeyId("inferred", command, null);
            verificationInternals.set(id, {
              record: {
                id,
                command: bounded(command, WORKFLOW_LIMITS.maxCommandChars),
                suite: null,
                outcome,
                evidence: bounded(entry.raw, WORKFLOW_LIMITS.maxEvidenceChars),
                source: "inferred",
                independentlyVerified: false,
                artifactPath: snapshot.path,
                timestamp: snapshot.observedAt,
              },
              sequence: latestArtifactSequence,
            });
          }
        }
      } else if (entry.type === "ruling" && findings.length < WORKFLOW_LIMITS.maxFindings) {
        findings.push({
          id: `${snapshot.path}:L${entry.line}:ruling`,
          summary: entry.summary,
          status: "ruled",
          source: "inferred",
          artifactPath: snapshot.path,
          line: entry.line,
        });
      } else if (entry.type === "parked" && findings.length < WORKFLOW_LIMITS.maxFindings) {
        findings.push({
          id: `${snapshot.path}:L${entry.line}:parked`,
          summary: entry.summary,
          status: "parked",
          source: "inferred",
          artifactPath: snapshot.path,
          line: entry.line,
        });
      } else if (entry.type === "deferred" && findings.length < WORKFLOW_LIMITS.maxFindings) {
        findings.push({
          id: `${snapshot.path}:L${entry.line}:deferred`,
          summary: entry.summary,
          status: "deferred",
          severity: "minor",
          source: "inferred",
          artifactPath: snapshot.path,
          line: entry.line,
        });
      }
    }
  }

  if (latestReportedTasks !== null && latestReportedTasks.tasks.length > 0) {
    const existingNormalizedTitles = new Set(
      tasks.map((task) => task.title.trim().toLowerCase()),
    );
    const hasArtifactTasks = tasks.length > 0;
    for (const [index, item] of latestReportedTasks.tasks.entries()) {
      if (tasks.length >= WORKFLOW_LIMITS.maxTasks) break;
      const normalizedTitle = item.title.trim().toLowerCase();
      if (hasArtifactTasks && existingNormalizedTitles.has(normalizedTitle)) {
        const match = tasks.find((task) => task.title.trim().toLowerCase() === normalizedTitle);
        if (match && match.source !== "observed" && match.status === "pending" && item.status !== "pending") {
          match.status = item.status;
          match.checked = item.status === "completed";
          if (item.evidence !== undefined && item.evidence !== null && !match.evidence) {
            match.evidence = bounded(item.evidence, WORKFLOW_LIMITS.maxEvidenceChars);
          }
        }
        continue;
      }
      existingNormalizedTitles.add(normalizedTitle);
      tasks.push({
        id: bounded(`todo:${item.id}`, 512),
        ...(!hasArtifactTasks ? { taskNumber: index + 1 } : {}),
        title: bounded(item.title, WORKFLOW_LIMITS.maxSummaryChars),
        status: item.status,
        source: "reported",
        checked: item.status === "completed",
        ...(item.artifactPath !== undefined ? { artifactPath: item.artifactPath } : {}),
        ...(item.evidence !== undefined && item.evidence !== null
          ? { evidence: bounded(item.evidence, WORKFLOW_LIMITS.maxEvidenceChars) }
          : {}),
      });
    }
  }

  // Conflicting verification outcomes for the same command/suite are retained
  // honestly instead of letting an unrelated or later claim hide a failure.
  const verificationList = [...verificationInternals.values()].sort(
    (a, b) =>
      a.record.timestamp.localeCompare(b.record.timestamp) || a.sequence - b.sequence,
  );
  const byCommand = new Map<string, VerificationInternal[]>();
  for (const item of verificationList) {
    const key = verificationKey(item.record.command, item.record.suite);
    const group = byCommand.get(key) ?? [];
    group.push(item);
    byCommand.set(key, group);
  }
  for (const group of byCommand.values()) {
    const outcomes = new Set(group.map((item) => item.record.outcome));
    if (outcomes.size > 1) {
      const first = group[0]!;
      addConflict(
        `verification-conflict:${first.record.id}`,
        `Verification records for "${first.record.command}" disagree: ${group
          .map((item) => `${item.record.outcome} (${item.record.source})`)
          .join(", ")}`,
        group.map((item) => item.sequence),
      );
    }
  }

  // ------------------------------------------------------------------
  // Finalize approvals with strict dialog + report agreement
  // ------------------------------------------------------------------
  const approvalProjections: WorkflowApprovalProjection[] = [];
  const approvalList = [...approvals.values()].slice(-WORKFLOW_LIMITS.maxApprovals);
  for (const approval of approvalList) {
    let status: ApprovalOutcome;
    let approved: boolean | null;
    let selectedChoice: string | null = approval.reportedSelected;
    if (approval.terminalNonApproval !== null) {
      status = approval.terminalNonApproval;
      approved = false;
      selectedChoice = null;
    } else if (
      approval.dialogResolution === "cancelled" ||
      approval.dialogResolution === "expired"
    ) {
      status = approval.dialogResolution;
      approved = false;
      selectedChoice = null;
    } else if (
      approval.reportedOutcome === "cancelled" ||
      approval.reportedOutcome === "expired"
    ) {
      status = approval.reportedOutcome;
      approved = false;
      selectedChoice = null;
    } else if (approval.reportedOutcome === "approved") {
      if (
        approval.reportedApproved === true &&
        approval.dialogRequestId !== undefined &&
        approval.dialogResolution === "answered"
      ) {
        status = "approved";
        approved = true;
      } else {
        status = "unknown";
        approved = false;
        addConflict(
          `approval-unverified:${approval.id}`,
          `Approval ${approval.id} reported approved without an observed answered dialog; treated as unapproved`,
          approval.sourceEventSequence !== undefined ? [approval.sourceEventSequence] : [],
        );
      }
    } else if (approval.reportedOutcome === "declined") {
      status = "declined";
      approved = false;
    } else if (approval.reportedOutcome === "answered") {
      status = "answered";
      approved = false;
    } else if (approval.reportedOutcome === "error") {
      status = "error";
      approved = false;
    } else if (approval.reportedOutcome === "unknown") {
      status = "unknown";
      approved = false;
    } else if (approval.dialogResolution === "answered") {
      status = "answered";
      approved = false;
    } else {
      status = "pending";
      approved = null;
      selectedChoice = null;
    }
    approvalProjections.push({
      id: approval.id,
      kind: approval.kind,
      status,
      summary: bounded(approval.summary, WORKFLOW_LIMITS.maxSummaryChars),
      source: "reported",
      ...(approval.artifactPath !== undefined ? { artifactPath: approval.artifactPath } : {}),
      choices: cloneChoices(approval.choices),
      selectedChoice:
        selectedChoice !== null ? selectedChoice.slice(0, WORKFLOW_LIMITS.maxChoiceChars) : null,
      approved,
      ...(approval.toolCallId !== undefined ? { toolCallId: approval.toolCallId } : {}),
      ...(approval.dialogRequestId !== undefined
        ? { dialogRequestId: approval.dialogRequestId }
        : {}),
      ...(approval.sourceEventSequence !== undefined
        ? { sourceEventSequence: approval.sourceEventSequence }
        : {}),
      createdAt: approval.createdAt,
      updatedAt: approval.updatedAt,
    });
  }

  // ------------------------------------------------------------------
  // Execution mode and finish projections
  // ------------------------------------------------------------------
  const execution: WorkflowExecutionProjection = {
    selectedMode:
      capabilities.executionMode === "subagent" && subagentAvailable ? "subagent" : "inline",
    source: "observed",
    subagentAvailable,
    taskToolAvailable,
    notes: [],
  };
  if (capabilities.executionMode === "subagent" && !subagentAvailable) {
    execution.notes.push(
      "Requested subagent execution mode, but no subagent tool is available; using inline executing-plans.",
    );
  } else if (!subagentAvailable) {
    execution.notes.push(
      "No subagent tool detected; inline executing-plans is the available baseline.",
    );
  }
  if (!taskToolAvailable) {
    execution.notes.push(
      "No task/todo tool detected; plan checkboxes and SDD ledger lines are parsed as evidence, not proof.",
    );
  }
  if (capabilities.companionConfigured) {
    execution.notes.push(
      "Companion reporting extension configured; unreported phases remain unknown.",
    );
  } else {
    execution.notes.push(
      "Companion reporting extension not configured; phases rely on observed events or stay unknown.",
    );
  }

  const finishOptions = finishOptionsFor(capabilities);
  const finishApprovals = approvalProjections.filter((approval) => approval.kind === "finish");
  const latestFinish = finishApprovals.at(-1) ?? null;
  const selectedChoice = latestFinish?.selectedChoice ?? null;
  let selectedOption = inferFinishOptionId(selectedChoice);
  let finishApproved: boolean | null = latestFinish
    ? latestFinish.approved === true
      ? true
      : latestFinish.approved === null
        ? null
        : false
    : null;
  if (selectedOption !== null) {
    const option = finishOptions.find((candidate) => candidate.id === selectedOption);
    if (option && !option.available) {
      if (finishApproved === true) {
        addConflict(
          `finish-unavailable:${latestFinish?.id ?? "finish"}`,
          `Finish option ${selectedOption} was selected but is unavailable in this environment (${option.reason ?? "unavailable"})`,
          latestFinish?.sourceEventSequence !== undefined ? [latestFinish.sourceEventSequence] : [],
        );
      }
      finishApproved = false;
    }
  } else if (latestFinish && latestFinish.status === "approved") {
    selectedOption = null;
  }

  let branch: string | null = null;
  let branchSource: EvidenceSource = "unknown";
  if (latestBranchReport !== null && latestBranchReport.branch !== null) {
    branch = latestBranchReport.branch;
    branchSource = latestBranchReport.source;
  }
  if (latestDiffGitRef !== null) {
    if (
      latestDiffGitRef.branch !== null &&
      (latestBranchReport === null || latestDiffGitRef.sequence >= latestBranchReport.sequence)
    ) {
      branch = latestDiffGitRef.branch;
      branchSource = "observed";
    }
  }
  let commit: string | null = null;
  if (latestCommitReport !== null && latestCommitReport.commit !== null) {
    commit = latestCommitReport.commit;
  }
  if (latestDiffGitRef !== null) {
    if (
      latestDiffGitRef.commit !== null &&
      (latestCommitReport === null || latestDiffGitRef.sequence >= latestCommitReport.sequence)
    ) {
      commit = latestDiffGitRef.commit;
      branchSource = branchSource === "reported" && branch !== null ? "reported" : "observed";
    }
  }
  const pullRequest =
    latestPullRequestReport !== null && latestPullRequestReport.url !== null
      ? {
          url: latestPullRequestReport.url,
          verified: false,
          source: "reported" as const,
        }
      : null;
  const finishSource: EvidenceSource =
    latestFinish !== null ? "reported" : branch !== null || commit !== null ? branchSource : "unknown";

  const parked = findings
    .filter((finding) => finding.status === "parked")
    .slice(0, WORKFLOW_LIMITS.maxFindings)
    .map((finding) => finding.summary);
  const deferred = findings
    .filter((finding) => finding.status === "deferred")
    .slice(0, WORKFLOW_LIMITS.maxFindings)
    .map((finding) => finding.summary);

  const finish: WorkflowFinishProjection = {
    environment: capabilities.detachedCi ? "detached_ci" : "local",
    options: finishOptions,
    selectedOption,
    selectedChoice,
    source: finishSource,
    approved: finishApproved,
    branch,
    commit,
    pullRequest,
    parked,
    deferred,
    updatedAt: lastRelevantTimestamp,
  };

  let projectedArtifactEntries = artifactEntries;
  if (artifactEntries.length > ARTIFACT_LIMITS.maxArtifacts) {
    const coreKinds = new Set(["spec", "plan", "ledger", "diff"]);
    const core = artifactEntries.filter((entry) => coreKinds.has(entry.kind));
    const nonCore = artifactEntries
      .filter((entry) => !coreKinds.has(entry.kind))
      .sort(
        (a, b) =>
          b.observedAt.localeCompare(a.observedAt) || b.path.localeCompare(a.path),
      );
    const remaining = Math.max(0, ARTIFACT_LIMITS.maxArtifacts - core.length);
    projectedArtifactEntries = [
      ...core.slice(0, ARTIFACT_LIMITS.maxArtifacts),
      ...nonCore.slice(0, remaining),
    ].sort((a, b) => a.path.localeCompare(b.path));
    const omittedFromProjection = artifactEntries.length - projectedArtifactEntries.length;
    artifactLimit = {
      discovered: Math.max(artifactLimit?.discovered ?? 0, artifactEntries.length),
      omitted: Math.max(artifactLimit?.omitted ?? 0, omittedFromProjection),
      limit: ARTIFACT_LIMITS.maxArtifacts,
    };
  }

  const artifacts = projectedArtifactEntries.map((snapshot) => ({
    path: snapshot.path,
    kind: snapshot.kind,
    revision: snapshot.revision,
    sha256: snapshot.sha256,
    bytes: snapshot.bytes,
    truncated: snapshot.truncated,
    binary: snapshot.binary,
    ...(snapshot.limitReason !== undefined ? { limitReason: snapshot.limitReason } : {}),
  }));

  const phaseList = WORKFLOW_PHASES.map((phase) => clonePhase(phases.get(phase)!));
  const snapshot: WorkflowProjectionSnapshot = {
    schemaVersion: 1,
    currentPhase,
    currentPhaseSource,
    phases: phaseList,
    approvals: approvalProjections,
    tasks: tasks.slice(0, WORKFLOW_LIMITS.maxTasks),
    findings: findings.slice(0, WORKFLOW_LIMITS.maxFindings),
    verifications: verificationList
      .map((item) => item.record)
      .slice(0, WORKFLOW_LIMITS.maxVerifications),
    artifacts,
    artifactLimit,
    execution,
    finish,
    capabilities: {
      ...capabilities,
      subagentAvailable,
      taskToolAvailable,
    },
    conflicts,
    notes,
    updatedAt: lastRelevantTimestamp,
  };
  return snapshot;
}

export function workflowProjectionSignature(snapshot: WorkflowProjectionSnapshot): string {
  return JSON.stringify(snapshot);
}
