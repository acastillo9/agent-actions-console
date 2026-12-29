import {
  ARTIFACT_LIMITS,
  isSafeRepoRelativePath,
  type ApprovalDialogMethod,
  type ApprovalKind,
  type BridgeEvent,
  type BridgeEventFor,
} from "@agent-actions-console/protocol";
import { detectCapabilityTool } from "./companion.js";

const DIALOG_METHODS: ReadonlySet<string> = new Set<ApprovalDialogMethod>([
  "select",
  "confirm",
  "input",
  "editor",
]);

const CORE_ARTIFACT_KINDS: ReadonlySet<string> = new Set(["spec", "plan", "ledger", "diff"]);

export interface WorkflowEvidenceLogOptions {
  maxPhaseReports?: number;
  maxApprovalDialogEvents?: number;
  maxVerificationReports?: number;
  maxArtifactPaths?: number;
}

const DEFAULTS = {
  maxPhaseReports: 1_000,
  maxApprovalDialogEvents: 1_000,
  maxVerificationReports: 2_000,
  maxArtifactPaths: ARTIFACT_LIMITS.maxArtifacts * 4,
} as const;

interface StoredArtifactEntry {
  latest: BridgeEventFor<"workflow_artifact">;
  lastReadable?: BridgeEventFor<"workflow_artifact">;
}

type ApprovalOrDialogEvent =
  | BridgeEventFor<"workflow_report">
  | BridgeEventFor<"extension_ui_request">
  | BridgeEventFor<"dialog_resolved">;

/**
 * Bounded retention of workflow-projection and factory-policy source events,
 * decoupled from the Phase 1 EventLog replay ring buffer. High-volume
 * assistant_delta / tool_update streams can evict replay history without
 * erasing earlier workflow phases, approvals, artifacts, verifications, or
 * bootstrap acknowledgements.
 */
export class WorkflowEvidenceLog {
  private readonly maxPhaseReports: number;
  private readonly maxApprovalDialogEvents: number;
  private readonly maxVerificationReports: number;
  private readonly maxArtifactPaths: number;

  private phaseReports: Array<BridgeEventFor<"workflow_report">> = [];
  private approvalDialogEvents: ApprovalOrDialogEvent[] = [];
  private verificationReports: Array<BridgeEventFor<"workflow_report">> = [];
  private latestTasksReport: BridgeEventFor<"workflow_report"> | null = null;
  private readonly artifactsByPath = new Map<string, StoredArtifactEntry>();
  private subagentToolStart: BridgeEventFor<"tool_start"> | null = null;
  private taskToolStart: BridgeEventFor<"tool_start"> | null = null;
  private startAck: BridgeEventFor<"command_ack"> | null = null;
  private promptAck: BridgeEventFor<"command_ack"> | null = null;

  constructor(options: WorkflowEvidenceLogOptions = {}) {
    this.maxPhaseReports = Math.max(10, options.maxPhaseReports ?? DEFAULTS.maxPhaseReports);
    this.maxApprovalDialogEvents = Math.max(
      16,
      options.maxApprovalDialogEvents ?? DEFAULTS.maxApprovalDialogEvents,
    );
    this.maxVerificationReports = Math.max(
      10,
      options.maxVerificationReports ?? DEFAULTS.maxVerificationReports,
    );
    this.maxArtifactPaths = Math.max(
      ARTIFACT_LIMITS.maxArtifacts,
      options.maxArtifactPaths ?? DEFAULTS.maxArtifactPaths,
    );
  }

  record(event: BridgeEvent): void {
    if (event.sequence < 1) return;

    switch (event.type) {
      case "workflow_report": {
        const report = event.payload;
        if (report.reportType === "tasks") {
          this.latestTasksReport = event;
          return;
        }
        if (report.reportType === "phase") {
          this.phaseReports.push(event);
          if (this.phaseReports.length > this.maxPhaseReports) {
            this.compactPhaseReports();
          }
          return;
        }
        if (report.reportType === "approval") {
          this.approvalDialogEvents.push(event);
          if (this.approvalDialogEvents.length > this.maxApprovalDialogEvents) {
            this.compactApprovalDialogEvents();
          }
          return;
        }
        if (report.reportType === "verification") {
          this.verificationReports.push(event);
          if (this.verificationReports.length > this.maxVerificationReports) {
            this.compactVerificationReports();
          }
          return;
        }
        return;
      }
      case "workflow_artifact": {
        if (!isSafeRepoRelativePath(event.payload.path)) return;
        const existing = this.artifactsByPath.get(event.payload.path);
        const lastReadable = event.payload.content !== null ? event : existing?.lastReadable;
        this.artifactsByPath.set(event.payload.path, {
          latest: event,
          ...(lastReadable !== undefined ? { lastReadable } : {}),
        });
        if (this.artifactsByPath.size > this.maxArtifactPaths) {
          this.evictOldestArtifactPath();
        }
        return;
      }
      case "extension_ui_request": {
        if (!DIALOG_METHODS.has(event.payload.method)) return;
        this.approvalDialogEvents.push(event);
        if (this.approvalDialogEvents.length > this.maxApprovalDialogEvents) {
          this.compactApprovalDialogEvents();
        }
        return;
      }
      case "dialog_resolved": {
        this.approvalDialogEvents.push(event);
        if (this.approvalDialogEvents.length > this.maxApprovalDialogEvents) {
          this.compactApprovalDialogEvents();
        }
        return;
      }
      case "tool_start": {
        const capability = detectCapabilityTool(event.payload.toolName);
        if (capability === "subagent" && this.subagentToolStart === null) {
          this.subagentToolStart = event;
        } else if (capability === "task" && this.taskToolStart === null) {
          this.taskToolStart = event;
        }
        return;
      }
      case "command_ack": {
        if (event.payload.commandType === "start" && this.startAck === null) {
          this.startAck = event;
        } else if (event.payload.commandType === "prompt" && this.promptAck === null) {
          this.promptAck = event;
        }
        return;
      }
      default:
        return;
    }
  }

  allEvents(): BridgeEvent[] {
    const bySequence = new Map<number, BridgeEvent>();
    const add = (event: BridgeEvent | null | undefined): void => {
      if (event) bySequence.set(event.sequence, event);
    };

    add(this.startAck);
    add(this.promptAck);
    add(this.subagentToolStart);
    add(this.taskToolStart);
    add(this.latestTasksReport);
    for (const event of this.phaseReports) add(event);
    for (const event of this.approvalDialogEvents) add(event);
    for (const event of this.verificationReports) add(event);
    for (const entry of this.artifactsByPath.values()) {
      if (
        entry.latest.payload.content === null &&
        entry.lastReadable !== undefined &&
        entry.lastReadable.sequence !== entry.latest.sequence
      ) {
        add(entry.lastReadable);
      }
      add(entry.latest);
    }

    return [...bySequence.values()].sort((a, b) => a.sequence - b.sequence);
  }

  private compactPhaseReports(): void {
    const keep = new Set<number>();
    const latestByPhase = new Map<string, number>();
    const latestCompletedByPhase = new Map<string, number>();
    let latestPr: number | null = null;
    let latestBranch: number | null = null;
    let latestCommit: number | null = null;

    for (const event of this.phaseReports) {
      const report = event.payload;
      if (report.reportType !== "phase") continue;
      latestByPhase.set(report.phase, event.sequence);
      if (report.source === "reported" && report.phaseStatus === "completed") {
        latestCompletedByPhase.set(report.phase, event.sequence);
      }
      if (report.pullRequestUrl !== undefined) latestPr = event.sequence;
      if (report.branch !== undefined) latestBranch = event.sequence;
      if (report.commit !== undefined) latestCommit = event.sequence;
    }

    for (const seq of latestByPhase.values()) keep.add(seq);
    for (const seq of latestCompletedByPhase.values()) keep.add(seq);
    if (latestPr !== null) keep.add(latestPr);
    if (latestBranch !== null) keep.add(latestBranch);
    if (latestCommit !== null) keep.add(latestCommit);

    for (let i = this.phaseReports.length - 1; i >= 0 && keep.size < this.maxPhaseReports; i -= 1) {
      const event = this.phaseReports[i];
      if (event) keep.add(event.sequence);
    }

    this.phaseReports = this.phaseReports.filter((event) => keep.has(event.sequence));
    if (this.phaseReports.length > this.maxPhaseReports) {
      this.phaseReports = this.phaseReports.slice(-this.maxPhaseReports);
    }
  }

  private compactVerificationReports(): void {
    const keep = new Set<number>();
    const latestByKey = new Map<string, { sequence: number; outcome: string }>();
    const priorDistinctOutcomeByKey = new Map<string, number>();

    for (const event of this.verificationReports) {
      const report = event.payload;
      if (report.reportType !== "verification") continue;
      const key = `${report.source}\0${report.command.trim().toLowerCase()}\0${(report.suite ?? "").trim().toLowerCase()}`;
      const previous = latestByKey.get(key);
      if (previous && previous.outcome !== report.outcome) {
        priorDistinctOutcomeByKey.set(key, previous.sequence);
      }
      latestByKey.set(key, { sequence: event.sequence, outcome: report.outcome });
    }

    for (const entry of latestByKey.values()) keep.add(entry.sequence);
    for (const seq of priorDistinctOutcomeByKey.values()) keep.add(seq);

    for (
      let i = this.verificationReports.length - 1;
      i >= 0 && keep.size < this.maxVerificationReports;
      i -= 1
    ) {
      const event = this.verificationReports[i];
      if (event) keep.add(event.sequence);
    }

    this.verificationReports = this.verificationReports.filter((event) => keep.has(event.sequence));
    if (this.verificationReports.length > this.maxVerificationReports) {
      this.verificationReports = this.verificationReports.slice(-this.maxVerificationReports);
    }
  }

  private compactApprovalDialogEvents(): void {
    interface ApprovalGroup {
      id: string;
      kind: ApprovalKind;
      expectedDialog?: ApprovalDialogMethod;
      dialogRequestId?: string;
      pending: boolean;
      lastSequence: number;
      sequences: number[];
    }
    const groups = new Map<string, ApprovalGroup>();
    const pendingApprovalIds: string[] = [];
    const requestToGroup = new Map<string, ApprovalGroup>();

    for (const event of this.approvalDialogEvents) {
      if (event.type === "workflow_report" && event.payload.reportType === "approval") {
        const report = event.payload;
        let group = groups.get(report.approvalId);
        if (!group) {
          group = {
            id: report.approvalId,
            kind: report.approvalKind,
            ...(report.expectedDialog !== undefined
              ? { expectedDialog: report.expectedDialog }
              : {}),
            pending: report.outcome === null || report.outcome === "pending",
            lastSequence: event.sequence,
            sequences: [],
          };
          groups.set(group.id, group);
        } else {
          group.kind = report.approvalKind;
          if (report.expectedDialog !== undefined) group.expectedDialog = report.expectedDialog;
          group.lastSequence = event.sequence;
        }
        group.sequences.push(event.sequence);
        if (report.outcome === null || report.outcome === "pending") {
          group.pending = true;
          if (!pendingApprovalIds.includes(group.id)) pendingApprovalIds.push(group.id);
        } else {
          group.pending = false;
          const idx = pendingApprovalIds.indexOf(group.id);
          if (idx >= 0) pendingApprovalIds.splice(idx, 1);
        }
      } else if (event.type === "extension_ui_request") {
        const method = event.payload.method as ApprovalDialogMethod;
        const candidateId = pendingApprovalIds.find((id) => {
          const candidate = groups.get(id);
          if (!candidate || candidate.dialogRequestId !== undefined) return false;
          return candidate.expectedDialog === undefined || candidate.expectedDialog === method;
        });
        if (candidateId !== undefined) {
          const group = groups.get(candidateId);
          if (group) {
            group.dialogRequestId = event.payload.requestId;
            group.expectedDialog = method;
            group.lastSequence = event.sequence;
            group.sequences.push(event.sequence);
            requestToGroup.set(event.payload.requestId, group);
            const idx = pendingApprovalIds.indexOf(candidateId);
            if (idx >= 0) pendingApprovalIds.splice(idx, 1);
          }
        }
      } else if (event.type === "dialog_resolved") {
        const group = requestToGroup.get(event.payload.requestId);
        if (group) {
          group.lastSequence = event.sequence;
          group.sequences.push(event.sequence);
        }
      }
    }

    const keepGroups = new Set<string>();
    const latestByKind = new Map<ApprovalKind, ApprovalGroup>();
    for (const group of groups.values()) {
      if (group.pending) keepGroups.add(group.id);
      const existing = latestByKind.get(group.kind);
      if (!existing || group.lastSequence >= existing.lastSequence) {
        latestByKind.set(group.kind, group);
      }
    }
    for (const group of latestByKind.values()) {
      keepGroups.add(group.id);
    }

    const keepSequences = new Set<number>();
    for (const id of keepGroups) {
      const group = groups.get(id);
      if (!group) continue;
      for (const seq of group.sequences) keepSequences.add(seq);
    }

    const orderedGroups = [...groups.values()].sort((a, b) => b.lastSequence - a.lastSequence);
    for (const group of orderedGroups) {
      if (keepGroups.has(group.id)) continue;
      if (keepSequences.size + group.sequences.length > this.maxApprovalDialogEvents) continue;
      keepGroups.add(group.id);
      for (const seq of group.sequences) keepSequences.add(seq);
    }

    const lastEvent = this.approvalDialogEvents.at(-1);
    if (
      lastEvent !== undefined &&
      !keepSequences.has(lastEvent.sequence) &&
      pendingApprovalIds.length === 0 &&
      keepSequences.size < this.maxApprovalDialogEvents
    ) {
      keepSequences.add(lastEvent.sequence);
    }

    this.approvalDialogEvents = this.approvalDialogEvents.filter((event) =>
      keepSequences.has(event.sequence),
    );
    if (this.approvalDialogEvents.length > this.maxApprovalDialogEvents) {
      this.approvalDialogEvents = this.approvalDialogEvents.slice(-this.maxApprovalDialogEvents);
    }
  }

  private evictOldestArtifactPath(): void {
    let victimPath: string | null = null;
    let victimSequence = Number.POSITIVE_INFINITY;

    for (const [path, entry] of this.artifactsByPath) {
      if (CORE_ARTIFACT_KINDS.has(entry.latest.payload.kind)) continue;
      if (entry.latest.sequence < victimSequence) {
        victimSequence = entry.latest.sequence;
        victimPath = path;
      }
    }

    if (victimPath === null) {
      for (const [path, entry] of this.artifactsByPath) {
        if (entry.latest.sequence < victimSequence) {
          victimSequence = entry.latest.sequence;
          victimPath = path;
        }
      }
    }

    if (victimPath !== null) {
      this.artifactsByPath.delete(victimPath);
    }
  }
}
