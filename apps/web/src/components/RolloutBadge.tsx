import type { ReactElement } from "react";
import type { RolloutInfo } from "../api/runs";

export function RolloutBadge({
  rollout,
}: {
  rollout: RolloutInfo | undefined;
}): ReactElement | null {
  if (!rollout) return null;

  const intakeLabel = rollout.jiraDryRun
    ? "dry-run"
    : rollout.jiraEnabled
      ? "enabled"
      : "disabled";
  const intakeTone = rollout.jiraDryRun
    ? "rollout-chip-warning"
    : rollout.jiraEnabled
      ? "rollout-chip-info"
      : "rollout-chip-neutral";

  const syncLabel = rollout.jiraSyncMode === "dry_run" ? "dry-run" : rollout.jiraSyncMode;
  const syncTone =
    rollout.jiraSyncMode === "dry_run"
      ? "rollout-chip-warning"
      : rollout.jiraSyncMode === "enabled"
        ? "rollout-chip-success"
        : "rollout-chip-neutral";

  const publishLabel = rollout.publishingEnabled ? "enabled" : "disabled";
  const publishTone = rollout.publishingEnabled
    ? "rollout-chip-success"
    : "rollout-chip-neutral";

  const summaryTitle = `Jira intake: ${intakeLabel} · sync: ${syncLabel} · publishing: ${publishLabel}`;

  return (
    <span
      className="rollout-chips"
      data-testid="rollout-mode"
      data-jira-enabled={rollout.jiraEnabled ? "true" : "false"}
      data-jira-dry-run={rollout.jiraDryRun ? "true" : "false"}
      data-jira-sync-mode={rollout.jiraSyncMode}
      data-publishing-enabled={rollout.publishingEnabled ? "true" : "false"}
      title={summaryTitle}
    >
      <span className={`rollout-chip ${intakeTone}`}>
        <span className="rollout-chip-dot" aria-hidden="true" />
        Jira: {intakeLabel}
      </span>{" "}
      <span className={`rollout-chip ${syncTone}`}>
        <span className="rollout-chip-dot" aria-hidden="true" />
        sync: {syncLabel}
      </span>{" "}
      <span className={`rollout-chip ${publishTone}`}>
        <span className="rollout-chip-dot" aria-hidden="true" />
        publish: {publishLabel}
      </span>
    </span>
  );
}
