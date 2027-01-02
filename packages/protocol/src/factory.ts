import { z } from "zod";
import {
  SafeRepoRelativePathSchema,
  type EvidenceSource,
} from "./artifacts.js";
import type { BridgeEvent } from "./events.js";
import type { FinishOptionId, WorkflowProjectionSnapshot } from "./workflow.js";
import {
  ApprovalKindSchema,
  ApprovalOutcomeSchema,
  FinishOptionIdSchema,
  normalizeVerificationCommand,
  verificationKey,
  VerificationOutcomeSchema,
  WORKFLOW_LIMITS,
  type ApprovalKind,
  type ApprovalOutcome,
  type WorkflowApprovalProjection,
  type WorkflowPhaseStatus,
  type WorkflowVerification,
} from "./workflow.js";

// ---------------------------------------------------------------------------
// Factory supervision policy contracts (Plan 1)
// ---------------------------------------------------------------------------

export const START_MODES = ["manual", "automatic"] as const;
export type StartMode = (typeof START_MODES)[number];
export const StartModeSchema = z.enum(START_MODES);

/** Only these policies may be requested by dispatch or runner registration. */
export const SUPERVISION_POLICIES = ["legacy", "factory_v1"] as const;
export const DispatchSupervisionPolicySchema = z.enum(SUPERVISION_POLICIES);
export type DispatchSupervisionPolicy = z.infer<typeof DispatchSupervisionPolicySchema>;

/** The host may bind a correlated child to the internal follow-up policy. */
export const SupervisionPolicySchema = z.enum([...SUPERVISION_POLICIES, "factory_pr_followup_v1"] as const);
export type SupervisionPolicy = z.infer<typeof SupervisionPolicySchema>;

export const FACTORY_POLICY_VERSION = 1 as const;

/** Reserved bridge/companion RPC input. Its placeholder carries the active finish tool call ID. */
export const FACTORY_FINISH_CHECK_TITLE = "superpowers-dashboard:finish-check:v1";

export const BOOTSTRAP_STATES = [
  "not_required",
  "skipped_resume",
  "pending",
  "start_sent",
  "start_accepted",
  "prompt_pending",
  "prompt_sent",
  "prompt_accepted",
  "failed",
] as const;
export type BootstrapState = (typeof BOOTSTRAP_STATES)[number];
export const BootstrapStateSchema = z.enum(BOOTSTRAP_STATES);

export const FACTORY_STATES = [
  "not_applicable",
  "bootstrapping",
  "active",
  "waiting_for_human_input",
  "waiting_for_approval",
  "ready_for_finish",
  "completed",
  "failed",
  "cancelled",
  "checkpointed",
] as const;
export type FactoryState = (typeof FACTORY_STATES)[number];
export const FactoryStateSchema = z.enum(FACTORY_STATES);

export const APPROVAL_DECISION_STATES = [
  "none",
  "pending",
  "approved",
  "not_approved",
] as const;
export type FactoryApprovalDecisionState = (typeof APPROVAL_DECISION_STATES)[number];
export const FactoryApprovalDecisionStateSchema = z.enum(APPROVAL_DECISION_STATES);

export const FACTORY_PHASE_STATES = ["none", "pending", "completed"] as const;
export type FactoryPhaseState = (typeof FACTORY_PHASE_STATES)[number];
export const FactoryPhaseStateSchema = z.enum(FACTORY_PHASE_STATES);

export const FACTORY_VERIFICATION_STATES = [
  "none",
  "failed",
  "passed",
  "exception",
] as const;
export type FactoryVerificationState = (typeof FACTORY_VERIFICATION_STATES)[number];
export const FactoryVerificationStateSchema = z.enum(FACTORY_VERIFICATION_STATES);

export const FACTORY_FINISH_STATES = [
  "none",
  "pending",
  "approved",
  "selected",
  "not_approved",
] as const;
export type FactoryFinishState = (typeof FACTORY_FINISH_STATES)[number];
export const FactoryFinishStateSchema = z.enum(FACTORY_FINISH_STATES);

export const FACTORY_PUBLICATION_STATES = [
  "not_required",
  "pending",
  "verified",
  "failed",
] as const;
export type FactoryPublicationState = (typeof FACTORY_PUBLICATION_STATES)[number];
export const FactoryPublicationStateSchema = z.enum(FACTORY_PUBLICATION_STATES);

export const FACTORY_GATE_NAMES = [
  "bootstrap",
  "design_approval",
  "plan_approval",
  "execution",
  "review",
  "verification",
  "finish",
  "publication",
] as const;
export type FactoryGateName = (typeof FACTORY_GATE_NAMES)[number];

const timestampSchema = z.string().min(1).max(64);
const nullableBounded = (max: number) => z.string().max(max).nullable();
const actorRoleSchema = z.enum(["viewer", "operator", "approver", "admin"]);
const actorTypeSchema = z.enum(["operator", "dev-token", "system", "runner"]);

// ---------------------------------------------------------------------------
// Durable approval and exception records
// ---------------------------------------------------------------------------

export const FactoryApprovalRecordSchema = z
  .object({
    id: z.string().uuid(),
    runId: z.string().uuid(),
    kind: ApprovalKindSchema,
    outcome: ApprovalOutcomeSchema,
    approved: z.boolean(),
    selectedChoice: z
      .string()
      .max(WORKFLOW_LIMITS.maxChoiceChars)
      .nullable(),
    structuredApprovalId: z.string().min(1).max(256).nullable(),
    dialogRequestId: z.string().min(1).max(128).nullable(),
    toolCallId: z.string().min(1).max(WORKFLOW_LIMITS.maxToolCallIdChars).nullable(),
    summary: z.string().max(WORKFLOW_LIMITS.maxSummaryChars),
    artifactPath: SafeRepoRelativePathSchema.nullable(),
    candidateRevision: z.string().max(128).nullable(),
    actorType: actorTypeSchema.nullable(),
    actorId: nullableBounded(256),
    actorLogin: nullableBounded(100),
    actorRole: actorRoleSchema.nullable(),
    timedOut: z.boolean(),
    recordedAt: timestampSchema,
    publicationRequestId: z.string().uuid().nullable().optional(),
    candidateHash: z.string().regex(/^[0-9a-f]{64}$/).nullable().optional(),
    approvalConsumedAt: timestampSchema.nullable().optional(),
  })
  .strict();
export interface FactoryApprovalRecord {
  id: string;
  runId: string;
  kind: ApprovalKind;
  outcome: ApprovalOutcome;
  approved: boolean;
  selectedChoice: string | null;
  structuredApprovalId: string | null;
  dialogRequestId: string | null;
  toolCallId: string | null;
  summary: string;
  artifactPath: string | null;
  candidateRevision: string | null;
  actorType: "operator" | "dev-token" | "system" | "runner" | null;
  actorId: string | null;
  actorLogin: string | null;
  actorRole: "viewer" | "operator" | "approver" | "admin" | null;
  timedOut: boolean;
  recordedAt: string;
  publicationRequestId?: string | null;
  candidateHash?: string | null;
  approvalConsumedAt?: string | null;
}

export const FactoryVerificationExceptionSchema = z
  .object({
    id: z.string().uuid(),
    runId: z.string().uuid(),
    reason: z.string().min(1).max(500),
    actorType: actorTypeSchema.nullable(),
    actorId: nullableBounded(256),
    actorLogin: nullableBounded(100),
    actorRole: actorRoleSchema.nullable(),
    candidateRevision: z.string().max(128).nullable(),
    createdAt: timestampSchema,
  })
  .strict();
export interface FactoryVerificationException {
  id: string;
  runId: string;
  reason: string;
  actorType: "operator" | "dev-token" | "system" | "runner" | null;
  actorId: string | null;
  actorLogin: string | null;
  actorRole: "viewer" | "operator" | "approver" | "admin" | null;
  candidateRevision: string | null;
  createdAt: string;
}

export const FactoryGateStateSchema = z
  .object({
    bootstrap: z.enum([
      "not_required",
      "pending",
      "satisfied",
      "failed",
      "skipped_resume",
    ]),
    designApproval: FactoryApprovalDecisionStateSchema,
    planApproval: FactoryApprovalDecisionStateSchema,
    execution: FactoryPhaseStateSchema,
    review: FactoryPhaseStateSchema,
    verification: FactoryVerificationStateSchema,
    finish: FactoryFinishStateSchema,
    finishOption: FinishOptionIdSchema.nullable(),
    publication: FactoryPublicationStateSchema,
  })
  .strict();
export interface FactoryGateState {
  bootstrap: "not_required" | "pending" | "satisfied" | "failed" | "skipped_resume";
  designApproval: FactoryApprovalDecisionState;
  planApproval: FactoryApprovalDecisionState;
  execution: FactoryPhaseState;
  review: FactoryPhaseState;
  verification: FactoryVerificationState;
  finish: FactoryFinishState;
  finishOption: FinishOptionId | null;
  publication: FactoryPublicationState;
}

export const RunOrchestrationSnapshotSchema = z
  .object({
    schemaVersion: z.literal(1),
    startMode: StartModeSchema,
    supervisionPolicy: SupervisionPolicySchema,
    policyVersion: z.number().int().min(1).max(1_000),
    bootstrapState: BootstrapStateSchema,
    bootstrapStartCommandId: z.string().min(1).max(128).nullable(),
    bootstrapPromptCommandId: z.string().min(1).max(128).nullable(),
    objectiveHash: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .nullable(),
    bootstrapError: z.string().max(2_000).nullable(),
    factoryState: FactoryStateSchema,
    factoryStateReason: z.string().max(500).nullable(),
    gates: FactoryGateStateSchema,
    verificationFailures: z.array(z.string().max(256)).max(20),
    approvals: z.array(FactoryApprovalRecordSchema).max(WORKFLOW_LIMITS.maxApprovals),
    verificationException: FactoryVerificationExceptionSchema.nullable(),
    createdAt: timestampSchema,
    updatedAt: timestampSchema,
  })
  .strict();
export interface RunOrchestrationSnapshot {
  schemaVersion: 1;
  startMode: StartMode;
  supervisionPolicy: SupervisionPolicy;
  policyVersion: number;
  bootstrapState: BootstrapState;
  bootstrapStartCommandId: string | null;
  bootstrapPromptCommandId: string | null;
  objectiveHash: string | null;
  bootstrapError: string | null;
  factoryState: FactoryState;
  factoryStateReason: string | null;
  gates: FactoryGateState;
  verificationFailures: string[];
  approvals: FactoryApprovalRecord[];
  verificationException: FactoryVerificationException | null;
  createdAt: string;
  updatedAt: string;
}

// ---------------------------------------------------------------------------
// Shared pure policy evaluation (used by runner lifecycle and control plane)
// ---------------------------------------------------------------------------

export interface FactoryPolicyVerificationEvidence {
  state: FactoryVerificationState;
  unresolvedFailures: string[];
}

export interface FactoryPolicyEvidence {
  bootstrapRequired: boolean;
  bootstrapSucceeded: boolean;
  designApproval: FactoryApprovalDecisionState;
  planApproval: FactoryApprovalDecisionState;
  execution: FactoryPhaseState;
  review: FactoryPhaseState;
  finish: FactoryFinishState;
  finishOption: FinishOptionId | null;
  verification: FactoryPolicyVerificationEvidence;
  publication: FactoryPublicationState;
}

export interface FactoryPolicyResult {
  allowed: boolean;
  unmetGates: FactoryGateName[];
  finishOption: FinishOptionId | null;
  verificationState: FactoryVerificationState;
  summary: string;
}

export interface FactoryPolicyOptions {
  supervisionPolicy?: SupervisionPolicy;
  /** Defaults to true for follow-ups. Only pre-publication checks should opt out there. */
  requirePublicationForPushPr?: boolean;
}

export function factoryGatesFromEvidence(
  evidence: FactoryPolicyEvidence,
  policy?: SupervisionPolicy,
): FactoryGateState {
  const { state, unresolvedFailures } = evidence.verification;
  const unresolvedPass = policy === "factory_pr_followup_v1" && state === "passed" && unresolvedFailures.length > 0;
  return {
    bootstrap: !evidence.bootstrapRequired
      ? "not_required"
      : evidence.bootstrapSucceeded ? "satisfied" : "pending",
    designApproval: evidence.designApproval,
    planApproval: evidence.planApproval,
    execution: evidence.execution,
    review: evidence.review,
    verification: unresolvedPass ? "failed" : state,
    finish: evidence.finish,
    finishOption: evidence.finishOption,
    publication: evidence.publication,
  };
}

/** Evidence required before asking for a finish decision. The decision and receipt come later. */
export function missingFactoryPrerequisites(
  gates: FactoryGateState,
  policy?: SupervisionPolicy,
): FactoryGateName[] {
  const unmet: FactoryGateName[] = [];
  const followup = policy === "factory_pr_followup_v1";
  if (followup) {
    if (gates.bootstrap !== "satisfied") unmet.push("bootstrap");
  } else {
    if (gates.bootstrap === "pending" || gates.bootstrap === "failed") unmet.push("bootstrap");
    if (gates.designApproval !== "approved") unmet.push("design_approval");
    if (gates.planApproval !== "approved") unmet.push("plan_approval");
  }
  if (gates.execution !== "completed") unmet.push("execution");
  if (gates.review !== "completed") unmet.push("review");
  if (gates.verification !== "passed" && (followup || gates.verification !== "exception")) {
    unmet.push("verification");
  }
  return unmet;
}

export function evaluateFactoryGates(
  gates: FactoryGateState,
  options: FactoryPolicyOptions = {},
): FactoryPolicyResult {
  const unmet = missingFactoryPrerequisites(gates, options.supervisionPolicy);
  const finishOption = gates.finishOption;
  const followup = options.supervisionPolicy === "factory_pr_followup_v1";
  if (finishOption === null || (followup && finishOption === "merge_local")) {
    unmet.push("finish");
  } else if (finishOption === "push_pr" || finishOption === "merge_local") {
    if (gates.finish !== "approved") unmet.push("finish");
  } else if (finishOption === "keep_branch") {
    if (gates.finish !== "approved" && gates.finish !== "selected") {
      unmet.push("finish");
    }
  } else {
    unmet.push("finish");
  }
  if (
    (options.requirePublicationForPushPr ?? followup) &&
    finishOption === "push_pr" &&
    gates.publication !== "verified"
  ) {
    unmet.push("publication");
  }
  const allowed = unmet.length === 0;
  return {
    allowed,
    unmetGates: unmet,
    finishOption,
    verificationState: gates.verification,
    summary: allowed
      ? `Factory policy v1 satisfied (${finishOption ?? "finish"})`
      : `Factory policy v1 incomplete: missing ${unmet.join(", ")}`,
  };
}

export function evaluateFactoryPolicy(
  evidence: FactoryPolicyEvidence,
  options: FactoryPolicyOptions = {},
): FactoryPolicyResult {
  return evaluateFactoryGates(factoryGatesFromEvidence(evidence, options.supervisionPolicy), options);
}

export function inferFinishOptionIdFromChoice(choice: string | null): FinishOptionId | null {
  if (choice === null) return null;
  if (/merge/i.test(choice)) return "merge_local";
  if (/keep|as[- ]is|no push|branch only/i.test(choice)) return "keep_branch";
  if (/push|pull\s*request|\bpr\b|publish|create\s+pr/i.test(choice)) return "push_pr";
  return null;
}

interface DerivedApprovalInternal {
  id: string;
  kind: ApprovalKind;
  choices: Array<{ label: string; approved: boolean }>;
  expectedDialog?: "select" | "confirm" | "input" | "editor";
  dialogRequestId?: string;
  dialogMethod?: "select" | "confirm" | "input" | "editor";
  dialogResolution: "answered" | "cancelled" | "expired" | null;
  reportedOutcome: ApprovalOutcome | null;
  reportedApproved: boolean | null;
  reportedSelected: string | null;
  terminalNonApproval: "cancelled" | "expired" | null;
  sequence: number;
}

function resolveDerivedApproval(approval: DerivedApprovalInternal): {
  outcome: ApprovalOutcome;
  approved: boolean;
  selectedChoice: string | null;
} {
  if (
    approval.terminalNonApproval !== null ||
    approval.dialogResolution === "cancelled" ||
    approval.dialogResolution === "expired" ||
    approval.reportedOutcome === "cancelled" ||
    approval.reportedOutcome === "expired"
  ) {
    const outcome =
      approval.reportedOutcome === "cancelled" ||
      approval.reportedOutcome === "expired"
        ? approval.reportedOutcome
        : approval.terminalNonApproval ??
          (approval.dialogResolution === "expired" ? "expired" : "cancelled");
    return { outcome, approved: false, selectedChoice: null };
  }
  if (approval.reportedOutcome === "approved") {
    const method = approval.dialogMethod;
    const structuredMethod = method === "select" || method === "confirm";
    const selected = approval.reportedSelected;
    const choiceApproved =
      method === "confirm"
        ? approval.reportedApproved === true
        : selected !== null &&
          approval.choices.some(
            (choice) => choice.label === selected && choice.approved === true,
          );
    if (
      approval.reportedApproved === true &&
      approval.dialogRequestId !== undefined &&
      approval.dialogResolution === "answered" &&
      structuredMethod &&
      choiceApproved
    ) {
      return { outcome: "approved", approved: true, selectedChoice: selected };
    }
    return { outcome: "unknown", approved: false, selectedChoice: null };
  }
  if (approval.reportedOutcome === "declined") {
    return { outcome: "declined", approved: false, selectedChoice: null };
  }
  if (approval.reportedOutcome === "answered") {
    const structuredAnswered =
      approval.dialogRequestId !== undefined &&
      approval.dialogResolution === "answered" &&
      (approval.dialogMethod === "select" || approval.dialogMethod === "confirm");
    return {
      outcome: "answered",
      approved: false,
      selectedChoice:
        structuredAnswered && approval.reportedSelected !== null
          ? approval.reportedSelected.slice(0, WORKFLOW_LIMITS.maxChoiceChars)
          : null,
    };
  }
  if (approval.reportedOutcome === "error") {
    return { outcome: "error", approved: false, selectedChoice: null };
  }
  if (approval.reportedOutcome === "unknown") {
    return { outcome: "unknown", approved: false, selectedChoice: null };
  }
  if (approval.dialogResolution === "answered") {
    return { outcome: "answered", approved: false, selectedChoice: null };
  }
  return { outcome: "pending", approved: false, selectedChoice: null };
}

function decisionFromApproval(approval: {
  outcome: ApprovalOutcome;
  approved: boolean;
}): FactoryApprovalDecisionState {
  if (approval.outcome === "pending") return "pending";
  if (approval.outcome === "approved" && approval.approved) return "approved";
  return "not_approved";
}

export interface FactoryPolicyDerivationOptions {
  startMode?: StartMode;
  bootstrapSucceeded?: boolean;
  verificationException?: boolean;
  /** Durable owner/role-tagged records from the control plane, when available. */
  durableApprovals?: FactoryApprovalRecord[];
  publication?: FactoryPublicationState;
}

/** A restored session never receives the automatic objective, even if the dispatch specified automatic. */
export function factoryBootstrapEvidence(
  record: Pick<RunOrchestrationSnapshot, "startMode" | "bootstrapState">,
): Pick<FactoryPolicyDerivationOptions, "startMode" | "bootstrapSucceeded"> {
  return {
    startMode: record.bootstrapState === "skipped_resume" ? "manual" : record.startMode,
    bootstrapSucceeded: record.bootstrapState === "prompt_accepted",
  };
}

type VerificationCheck = Pick<WorkflowVerification, "command" | "suite" | "outcome" | "source">;

/** Both the runner and control plane supply checks in execution order. */
function deriveVerification(
  checks: readonly VerificationCheck[],
  exception = false,
): FactoryPolicyVerificationEvidence {
  const results = new Map<string, VerificationCheck>();
  for (const check of checks) {
    const key = verificationKey(check.command, check.suite);
    if (check.outcome === "failed") {
      results.set(key, check);
    } else if (
      check.outcome === "passed" && (check.source === "observed" || check.source === "reported")
    ) {
      results.set(key, check);
      // Shell observations have no suite. A subsequent report may label the
      // same invocation, but a named failure always needs its own suite to pass.
      if (check.suite?.trim()) {
        const unnamed = verificationKey(check.command, null);
        const previous = results.get(unnamed);
        if (previous?.source === "observed" && previous.outcome === "failed") results.delete(unnamed);
      }
    } else if (results.get(key)?.outcome !== "failed") {
      results.delete(key);
    }
  }
  const failures = [...results.values()].filter((check) => check.outcome === "failed");
  return {
    state: exception ? "exception" : failures.length > 0 ? "failed" : results.size > 0 ? "passed" : "none",
    unresolvedFailures: failures.slice(0, 20).map(({ command, suite }) =>
      `${normalizeVerificationCommand(command)}${suite ? ` (${suite})` : ""}`.slice(0, 256),
    ),
  };
}

export function deriveFactoryPolicyEvidence(
  events: BridgeEvent[],
  options: FactoryPolicyDerivationOptions = {},
): FactoryPolicyEvidence {
  const ordered = [...events]
    .filter((event) => event.sequence > 0)
    .sort((a, b) => a.sequence - b.sequence);

  const approvals = new Map<string, DerivedApprovalInternal>();
  const pendingApprovalIds: string[] = [];
  let designInternal: DerivedApprovalInternal | null = null;
  let planInternal: DerivedApprovalInternal | null = null;
  let finishInternal: DerivedApprovalInternal | null = null;

  const toInternal = (id: string, kind: ApprovalKind): DerivedApprovalInternal => ({
    id,
    kind,
    choices: [],
    dialogResolution: null,
    reportedOutcome: null,
    reportedApproved: null,
    reportedSelected: null,
    terminalNonApproval: null,
    sequence: 0,
  });

  const phaseState = new Map<string, { status: WorkflowPhaseStatus; sequence: number }>();
  const phaseSources = new Map<string, EvidenceSource>();
  const verifications: VerificationCheck[] = [];

  for (const event of ordered) {
    switch (event.type) {
      case "workflow_report": {
        const report = event.payload;
        if (report.reportType === "phase") {
          phaseState.set(report.phase, {
            status: report.phaseStatus,
            sequence: event.sequence,
          });
          phaseSources.set(report.phase, report.source);
        } else if (report.reportType === "verification") {
          verifications.push(report);
        } else if (report.reportType === "approval") {
          let record = approvals.get(report.approvalId);
          if (!record) {
            record = toInternal(report.approvalId, report.approvalKind);
            approvals.set(record.id, record);
          }
          record.kind = report.approvalKind;
          if (report.choices.length > 0) {
            record.choices = report.choices.map((choice) => ({
              label: choice.label,
              approved: choice.approved,
            }));
          }
          if (report.expectedDialog !== undefined) {
            record.expectedDialog = report.expectedDialog;
          }
          record.sequence = event.sequence;
          if (report.outcome === null || report.outcome === "pending") {
            if (!pendingApprovalIds.includes(record.id)) pendingApprovalIds.push(record.id);
          } else {
            record.reportedOutcome = report.outcome;
            record.reportedApproved = report.approved;
            record.reportedSelected = report.selectedChoice;
            if (report.outcome === "cancelled" || report.outcome === "expired") {
              record.terminalNonApproval = report.outcome;
            }
            const index = pendingApprovalIds.indexOf(record.id);
            if (index >= 0) pendingApprovalIds.splice(index, 1);
          }
          if (record.kind === "design") {
            designInternal = record;
          } else if (record.kind === "plan") {
            planInternal = record;
          } else if (record.kind === "finish") {
            finishInternal = record;
          }
        }
        break;
      }
      case "extension_ui_request": {
        const method = event.payload.method;
        if (!["select", "confirm", "input", "editor"].includes(method)) break;
        const candidateId = pendingApprovalIds.find((id) => {
          const approval = approvals.get(id);
          if (!approval || approval.dialogRequestId !== undefined) return false;
          return approval.expectedDialog === undefined || approval.expectedDialog === method;
        });
        if (candidateId === undefined) break;
        const approval = approvals.get(candidateId);
        if (!approval) break;
        approval.dialogRequestId = event.payload.requestId;
        approval.dialogMethod = method as "select" | "confirm" | "input" | "editor";
        approval.expectedDialog = approval.dialogMethod;
        const index = pendingApprovalIds.indexOf(candidateId);
        if (index >= 0) pendingApprovalIds.splice(index, 1);
        break;
      }
      case "dialog_resolved": {
        for (const approval of approvals.values()) {
          if (approval.dialogRequestId !== event.payload.requestId) continue;
          approval.dialogResolution = event.payload.resolution;
          if (
            event.payload.resolution === "cancelled" ||
            event.payload.resolution === "expired"
          ) {
            approval.terminalNonApproval = event.payload.resolution;
          }
          break;
        }
        break;
      }
      default:
        break;
    }
  }

  const durableByKind = new Map<ApprovalKind, FactoryApprovalRecord>();
  for (const record of options.durableApprovals ?? []) {
    const existing = durableByKind.get(record.kind);
    if (!existing || record.recordedAt >= existing.recordedAt) {
      durableByKind.set(record.kind, record);
    }
  }

  const decisionFor = (kind: "design" | "plan"): FactoryApprovalDecisionState => {
    const durable = durableByKind.get(kind);
    if (durable) return decisionFromApproval(durable);
    const internal = kind === "design" ? designInternal : planInternal;
    if (!internal) return "none";
    return decisionFromApproval(resolveDerivedApproval(internal));
  };

  const finishFromDurableOrDerived = (): {
    state: FactoryFinishState;
    option: FinishOptionId | null;
  } => {
    const durable = durableByKind.get("finish");
    let outcome: ApprovalOutcome;
    let approved: boolean;
    let selectedChoice: string | null;
    if (durable) {
      outcome = durable.outcome;
      approved = durable.approved;
      selectedChoice = durable.selectedChoice;
    } else if (finishInternal) {
      const resolved = resolveDerivedApproval(finishInternal);
      outcome = resolved.outcome;
      approved = resolved.approved;
      selectedChoice = resolved.selectedChoice;
    } else {
      return { state: "none", option: null };
    }
    if (outcome === "pending") return { state: "pending", option: null };
    if (outcome === "approved" && approved) {
      const option = inferFinishOptionIdFromChoice(selectedChoice);
      if (option === null) return { state: "not_approved", option: null };
      return { state: "approved", option };
    }
    if (outcome === "answered") {
      const option = inferFinishOptionIdFromChoice(selectedChoice);
      if (option === "keep_branch") {
        return { state: "selected", option };
      }
      return { state: "not_approved", option: null };
    }
    return { state: "not_approved", option: null };
  };

  const phaseFor = (phase: "execution" | "review"): FactoryPhaseState => {
    const entry = phaseState.get(phase);
    if (!entry) return "none";
    const source = phaseSources.get(phase) ?? "unknown";
    if (source !== "reported" && source !== "observed") return "pending";
    return entry.status === "completed" ? "completed" : "pending";
  };

  let bootstrapSucceeded: boolean;
  if (options.bootstrapSucceeded !== undefined) {
    bootstrapSucceeded = options.bootstrapSucceeded;
  } else {
    const startAck = ordered.some(
      (event) => event.type === "command_ack" && event.payload.commandType === "start",
    );
    const promptAck = ordered.some(
      (event) => event.type === "command_ack" && event.payload.commandType === "prompt",
    );
    bootstrapSucceeded = startAck && promptAck;
  }

  const finish = finishFromDurableOrDerived();
  return {
    bootstrapRequired: options.startMode === "automatic",
    bootstrapSucceeded,
    designApproval: decisionFor("design"),
    planApproval: decisionFor("plan"),
    execution: phaseFor("execution"),
    review: phaseFor("review"),
    finish: finish.state,
    finishOption: finish.option,
    verification: deriveVerification(verifications, options.verificationException),
    publication: options.publication ?? "not_required",
  };
}

export function evaluateFactoryCompletion(
  events: BridgeEvent[],
  options: FactoryPolicyDerivationOptions = {},
  policyOptions: FactoryPolicyOptions = {},
): FactoryPolicyResult {
  return evaluateFactoryPolicy(deriveFactoryPolicyEvidence(events, options), policyOptions);
}

export function deriveFactoryPolicyEvidenceFromProjection(
  projection: WorkflowProjectionSnapshot | null,
  options: FactoryPolicyDerivationOptions = {},
): FactoryPolicyEvidence {
  const durableByKind = new Map<ApprovalKind, FactoryApprovalRecord>();
  for (const record of options.durableApprovals ?? []) {
    const existing = durableByKind.get(record.kind);
    if (!existing || record.recordedAt >= existing.recordedAt) {
      durableByKind.set(record.kind, record);
    }
  }
  const projectionLatestApproval = (kind: ApprovalKind): WorkflowApprovalProjection | null => {
    const candidates = (projection?.approvals ?? []).filter((approval) => approval.kind === kind);
    return candidates.at(-1) ?? null;
  };
  const decisionFor = (kind: "design" | "plan"): FactoryApprovalDecisionState => {
    const durable = durableByKind.get(kind);
    if (durable) return decisionFromApproval(durable);
    const projected = projectionLatestApproval(kind);
    if (!projected) return "none";
    if (projected.status === "pending") return "pending";
    if (projected.status === "approved" && projected.approved === true) return "approved";
    return "not_approved";
  };
  const finishFromProjection = (): {
    state: FactoryFinishState;
    option: FinishOptionId | null;
  } => {
    const durable = durableByKind.get("finish");
    if (durable) {
      if (durable.outcome === "pending") return { state: "pending", option: null };
      if (durable.outcome === "approved" && durable.approved) {
        const option = inferFinishOptionIdFromChoice(durable.selectedChoice);
        return option === null
          ? { state: "not_approved", option: null }
          : { state: "approved", option };
      }
      if (durable.outcome === "answered") {
        const option = inferFinishOptionIdFromChoice(durable.selectedChoice);
        return option === "keep_branch"
          ? { state: "selected", option }
          : { state: "not_approved", option: null };
      }
      return { state: "not_approved", option: null };
    }
    const projected = projectionLatestApproval("finish");
    if (projected) {
      if (projected.status === "pending") return { state: "pending", option: null };
      if (projected.status === "approved" && projected.approved === true) {
        const option =
          projection?.finish.selectedOption ??
          inferFinishOptionIdFromChoice(projected.selectedChoice);
        return option === null
          ? { state: "not_approved", option: null }
          : { state: "approved", option };
      }
      if (projected.status === "answered") {
        const option = inferFinishOptionIdFromChoice(projected.selectedChoice);
        return option === "keep_branch"
          ? { state: "selected", option }
          : { state: "not_approved", option: null };
      }
      return { state: "not_approved", option: null };
    }
    if (projection?.finish.selectedOption && projection.finish.selectedChoice !== null) {
      const option = projection.finish.selectedOption;
      if (projection.finish.approved === true) return { state: "approved", option };
      if (option === "keep_branch") return { state: "selected", option };
    }
    return { state: "none", option: null };
  };
  const phaseFor = (phase: "execution" | "review"): FactoryPhaseState => {
    const entry = projection?.phases.find((candidate) => candidate.phase === phase);
    if (!entry || entry.status === "unknown") return "none";
    if (entry.source !== "reported" && entry.source !== "observed") return "pending";
    return entry.status === "completed" ? "completed" : "pending";
  };
  const verifications = [...(projection?.verifications ?? [])].sort((a, b) =>
    a.timestamp.localeCompare(b.timestamp),
  );
  const finish = finishFromProjection();
  return {
    bootstrapRequired: options.startMode === "automatic",
    bootstrapSucceeded: options.bootstrapSucceeded ?? false,
    designApproval: decisionFor("design"),
    planApproval: decisionFor("plan"),
    execution: phaseFor("execution"),
    review: phaseFor("review"),
    finish: finish.state,
    finishOption: finish.option,
    verification: deriveVerification(verifications, options.verificationException),
    publication: options.publication ?? "not_required",
  };
}

/** Used by the companion context/config to keep policy text and contracts aligned. */
export const FACTORY_COMPLETION_REQUIREMENTS = [
  "successful automatic bootstrap (start, then the original objective once)",
  "explicit structured design approval",
  "explicit structured plan approval",
  "reported/observed execution and review completion evidence",
  "passing reported/observed verification with no unresolved failed verification, or an authorized host-recorded exception",
  "an explicit structured finish decision (push_pr requires approval; keep_branch is non-publishing)",
] as const;

export { VerificationOutcomeSchema, FinishOptionIdSchema };
