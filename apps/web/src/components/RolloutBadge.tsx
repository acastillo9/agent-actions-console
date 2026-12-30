import type { ReactElement } from "react";
import type { RolloutInfo } from "../api/runs";

export function RolloutBadge({
  rollout,
}: {
  rollout: RolloutInfo | undefined;
}): ReactElement | null {
  if (!rollout) return null;
  const dryRun = rollout.jiraDryRun || rollout.jiraSyncMode === "dry_run";
  const summaryTitle = dryRun
    ? "Jira dry-run mode (no Jira writes or automatic publication)"
    : `Jira intake: ${rollout.jiraEnabled ? "enabled" : "disabled"} · sync: ${rollout.jiraSyncMode} · publishing: ${rollout.publishingEnabled ? "enabled" : "disabled"}`;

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
      {dryRun ? (
        <span className="rollout-chip rollout-chip-warning">
          <span className="rollout-chip-dot" aria-hidden="true" />
          Jira dry-run
        </span>
      ) : (
        <>
          <span
            className={
              rollout.jiraEnabled
                ? "rollout-chip rollout-chip-info"
                : "rollout-chip rollout-chip-neutral"
            }
          >
            <span className="rollout-chip-dot" aria-hidden="true" />
            Jira: {rollout.jiraEnabled ? "enabled" : "disabled"}
          </span>
          <span
            className={
              rollout.jiraSyncMode === "enabled"
                ? "rollout-chip rollout-chip-success"
                : "rollout-chip rollout-chip-neutral"
            }
          >
            <span className="rollout-chip-dot" aria-hidden="true" />
            sync: {rollout.jiraSyncMode}
          </span>
          <span
            className={
              rollout.publishingEnabled
                ? "rollout-chip rollout-chip-success"
                : "rollout-chip rollout-chip-neutral"
            }
          >
            <span className="rollout-chip-dot" aria-hidden="true" />
            publish: {rollout.publishingEnabled ? "enabled" : "disabled"}
          </span>
        </>
      )}
    </span>
  );
}
