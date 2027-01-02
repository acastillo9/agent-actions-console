import type { ReactElement } from "react";
import type {
  FactoryApprovalRecord,
  FactoryPublicationState,
  FactoryState,
  RunOrchestrationSnapshot,
} from "@agent-actions-console/protocol";
import { CopyButton } from "./CopyButton";
import { factoryStatusLabel } from "./factoryStatus";
import {
  AlertTriangle,
  CheckCircle,
  Clock,
  ShieldCheck,
  XCircle,
} from "./Icons";

export interface OrchestrationCardProps {
  orchestration: RunOrchestrationSnapshot | null | undefined;
}

type GateTone = "success" | "warning" | "exception" | "danger" | "muted";

const GATE_LABELS: Array<
  [keyof Omit<RunOrchestrationSnapshot["gates"], "finishOption" | "publication">, string]
> = [
  ["bootstrap", "Bootstrap"],
  ["designApproval", "Design approval"],
  ["planApproval", "Plan approval"],
  ["execution", "Execution"],
  ["review", "Review"],
  ["verification", "Verification"],
  ["finish", "Finish decision"],
];

function factoryStateBadgeClass(state: FactoryState): string {
  switch (state) {
    case "completed":
      return "badge badge-success";
    case "failed":
      return "badge badge-danger";
    case "waiting_for_approval":
    case "waiting_for_human_input":
      return "badge badge-warning";
    case "checkpointed":
      return "badge badge-paused";
    case "bootstrapping":
    case "active":
    case "ready_for_finish":
      return "badge badge-info";
    default:
      return "badge";
  }
}

function gateTone(value: string): GateTone {
  switch (value) {
    case "satisfied":
    case "approved":
    case "completed":
    case "passed":
    case "selected":
      return "success";
    case "pending":
      return "warning";
    case "exception":
      return "exception";
    case "failed":
    case "not_approved":
      return "danger";
    default:
      return "muted";
  }
}

function publicationTone(state: FactoryPublicationState): GateTone {
  switch (state) {
    case "verified":
      return "success";
    case "pending":
      return "warning";
    case "failed":
      return "danger";
    default:
      return "muted";
  }
}

function approvalTone(record: FactoryApprovalRecord): GateTone {
  if (record.approved && record.outcome === "approved") return "success";
  if (record.outcome === "pending") return "warning";
  if (
    record.outcome === "declined" ||
    record.outcome === "cancelled" ||
    record.outcome === "expired" ||
    record.outcome === "error"
  ) {
    return "danger";
  }
  return "muted";
}

function pillClassForTone(tone: GateTone): string {
  switch (tone) {
    case "success":
      return "badge badge-success orchestration-pill";
    case "warning":
      return "badge badge-warning orchestration-pill";
    case "exception":
      return "badge orchestration-pill orchestration-pill-exception";
    case "danger":
      return "badge badge-danger orchestration-pill";
    default:
      return "badge orchestration-pill orchestration-pill-muted";
  }
}

function ToneIcon({ tone }: { tone: GateTone }): ReactElement | null {
  switch (tone) {
    case "success":
      return <CheckCircle size={12} />;
    case "warning":
      return <Clock size={12} />;
    case "exception":
      return <AlertTriangle size={12} />;
    case "danger":
      return <XCircle size={12} />;
    default:
      return null;
  }
}

export function OrchestrationCard({ orchestration }: OrchestrationCardProps): ReactElement | null {
  if (!orchestration) return null;
  const { gates, verificationException } = orchestration;
  const followup = orchestration.supervisionPolicy === "factory_pr_followup_v1";
  const pubTone = publicationTone(gates.publication);

  return (
    <section
      className="panel orchestration-card"
      aria-label="Host orchestration"
      data-testid="orchestration-card"
      data-start-mode={orchestration.startMode}
      data-supervision-policy={orchestration.supervisionPolicy}
      data-bootstrap-state={orchestration.bootstrapState}
      data-factory-state={orchestration.factoryState}
    >
      <header className="orchestration-header">
        <div className="orchestration-title-row">
          <div className="orchestration-title-group">
            <span className="card-icon-chip card-icon-brand" aria-hidden="true">
              <ShieldCheck size={15} />
            </span>
            <h2>Host orchestration</h2>
          </div>
          <span
            className={`${factoryStateBadgeClass(orchestration.factoryState)} orchestration-factory-badge`}
            data-testid="orchestration-factory-state"
            data-state={orchestration.factoryState}
          >
            {factoryStatusLabel(orchestration.factoryState, orchestration.factoryStateReason, gates.verification)}
          </span>
        </div>

        <div className="orchestration-policy-bar">
          <p className="muted orchestration-policy" data-testid="orchestration-policy">
            Start:{" "}
            <strong data-testid="orchestration-start-mode">{orchestration.startMode}</strong> ·
            Policy:{" "}
            <strong data-testid="orchestration-supervision-policy">
              {orchestration.supervisionPolicy}
            </strong>{" "}
            <span className="tabular-nums">(v{orchestration.policyVersion})</span>
          </p>
          {orchestration.factoryStateReason ? (
            <span className="muted orchestration-factory-reason" data-testid="orchestration-factory-reason">
              {orchestration.factoryStateReason}
            </span>
          ) : null}
        </div>
      </header>

      <div className="orchestration-bootstrap-strip">
        <p className="orchestration-meta-line" data-testid="orchestration-bootstrap-state">
          <span className="orchestration-meta-label">Bootstrap</span>
          <strong className="orchestration-meta-value">{orchestration.bootstrapState}</strong>
          {orchestration.bootstrapStartCommandId ? (
            <span className="muted orchestration-cmd-ref">
              start <code>{orchestration.bootstrapStartCommandId}</code>
            </span>
          ) : null}
          {orchestration.bootstrapPromptCommandId ? (
            <span className="muted orchestration-cmd-ref">
              prompt <code>{orchestration.bootstrapPromptCommandId}</code>
            </span>
          ) : null}
        </p>

        {orchestration.objectiveHash ? (
          <div className="orchestration-hash-row">
            <p className="muted orchestration-objective-hash" data-testid="orchestration-objective-hash">
              Objective hash: <code title={orchestration.objectiveHash}>{orchestration.objectiveHash}</code>
            </p>
            <CopyButton
              value={orchestration.objectiveHash}
              label="Copy objective hash"
              testId="copy-orchestration-objective-hash"
            />
          </div>
        ) : null}
      </div>

      {orchestration.bootstrapError ? (
        <div
          className="orchestration-callout orchestration-callout-danger"
          role="alert"
          data-testid="orchestration-bootstrap-error"
        >
          <XCircle size={15} className="orchestration-callout-icon" />
          <p className="orchestration-callout-text">
            <strong>Bootstrap failed:</strong> {orchestration.bootstrapError}
          </p>
        </div>
      ) : null}

      <div className="orchestration-gates-section">
        <span className="card-section-label">Gate readiness</span>
        {followup ? (
          <p className="muted">
            PR iterations skip design and plan only. Execution, review, passing verification without exceptions
            and a fresh finish decision are required. Only an independent approver or admin can authorize an update.
          </p>
        ) : null}
        <ul className="gate-list orchestration-gate-matrix" data-testid="orchestration-gates">
          {GATE_LABELS.map(([key, label]) => {
            const skipped = followup && (key === "designApproval" || key === "planApproval");
            const state = skipped ? "skipped" : gates[key];
            const tone = gateTone(state);
            return (
              <li
                key={key}
                className={`orchestration-gate-cell orchestration-gate-cell-${tone}`}
                data-testid={`orchestration-gate-${key}`}
                data-state={state}
                data-tone={tone}
              >
                <span className="orchestration-gate-label">{label}</span>
                <strong className={pillClassForTone(tone)}>
                  <ToneIcon tone={tone} />
                  <span>{state}</span>
                </strong>
              </li>
            );
          })}
        </ul>
      </div>

      <div className="orchestration-outcome-strip">
        <p className="orchestration-outcome-chip" data-testid="orchestration-finish-option">
          <span className="orchestration-outcome-label">Finish outcome</span>
          <strong
            className={
              orchestration.gates.finishOption !== null
                ? "badge badge-info orchestration-pill"
                : "badge orchestration-pill orchestration-pill-muted"
            }
          >
            {orchestration.gates.finishOption ?? "not selected"}
          </strong>
        </p>
        <p
          className="orchestration-outcome-chip"
          data-testid="orchestration-publication-state"
          data-state={gates.publication}
          data-tone={pubTone}
        >
          <span className="orchestration-outcome-label">Publication gate</span>
          <strong className={pillClassForTone(pubTone)}>
            {gates.publication === "verified" ? (
              <ShieldCheck size={12} />
            ) : (
              <ToneIcon tone={pubTone} />
            )}
            <span>{gates.publication}</span>
          </strong>
        </p>
      </div>

      {verificationException ? (
        <div
          className="warning-banner orchestration-callout orchestration-callout-exception"
          data-testid="orchestration-verification-exception"
        >
          <AlertTriangle size={16} className="orchestration-callout-icon" />
          <div className="orchestration-callout-body">
            <p className="orchestration-callout-text">
              <strong>Authorized verification exception</strong> (not observed/reported green
              tests): {verificationException.reason}
            </p>
            {verificationException.actorLogin || verificationException.candidateRevision ? (
              <p className="orchestration-callout-meta">
                {verificationException.actorLogin ? (
                  <span>
                    recorded by {verificationException.actorLogin}
                    {verificationException.actorRole ? ` (${verificationException.actorRole})` : ""}
                  </span>
                ) : null}
                {verificationException.candidateRevision ? (
                  <span>
                    {verificationException.actorLogin ? " · " : ""}
                    revision <code>{verificationException.candidateRevision}</code>
                  </span>
                ) : null}
              </p>
            ) : null}
          </div>
        </div>
      ) : null}

      {orchestration.verificationFailures.length > 0 ? (
        <div
          className="orchestration-callout orchestration-callout-danger"
          data-testid="orchestration-verification-failures"
        >
          <XCircle size={16} className="orchestration-callout-icon" />
          <div className="orchestration-callout-body">
            <strong>Unresolved failed verification:</strong>
            <ul className="orchestration-failure-list">
              {orchestration.verificationFailures.map((failure) => (
                <li key={failure} className="orchestration-failure-item">
                  <code>{failure}</code>
                </li>
              ))}
            </ul>
          </div>
        </div>
      ) : null}

      {orchestration.approvals.length > 0 ? (
        <div className="orchestration-approvals" data-testid="orchestration-approvals">
          <h3 className="card-section-label">Durable decisions</h3>
          <ul className="orchestration-approval-list">
            {orchestration.approvals.map((record) => {
              const tone = approvalTone(record);
              return (
                <li
                  key={record.id}
                  className={`orchestration-approval-row orchestration-approval-row-${tone}`}
                  data-testid="orchestration-approval-record"
                  data-kind={record.kind}
                  data-outcome={record.outcome}
                  data-approved={record.approved ? "true" : "false"}
                >
                  <div className="orchestration-approval-top">
                    <strong className="orchestration-approval-kind">{record.kind}</strong>
                    <span className={pillClassForTone(tone)}>
                      <ToneIcon tone={tone} />
                      <span>
                        {record.outcome}
                        {record.approved ? " (approved)" : " (not approval)"}
                      </span>
                    </span>
                  </div>
                  {record.selectedChoice ? (
                    <p className="orchestration-approval-choice">{record.selectedChoice}</p>
                  ) : null}
                  {record.actorLogin || record.candidateRevision ? (
                    <div className="orchestration-approval-meta">
                      {record.actorLogin ? (
                        <span className="orchestration-approval-actor">
                          {record.actorLogin}
                          {record.actorRole ? ` (${record.actorRole})` : ""}
                        </span>
                      ) : null}
                      {record.candidateRevision ? (
                        <code className="orchestration-approval-rev">
                          {record.candidateRevision}
                        </code>
                      ) : null}
                    </div>
                  ) : null}
                </li>
              );
            })}
          </ul>
        </div>
      ) : null}
    </section>
  );
}
