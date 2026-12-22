import type { RolloutInfo } from "../api/runs";

export function RolloutBadge({ rollout }: { rollout: RolloutInfo | undefined }) {
  if (!rollout) return null;
  const dryRun = rollout.jiraDryRun || rollout.jiraSyncMode === "dry_run";
  return (
    <span
      className={dryRun ? "badge badge-warning" : "badge"}
      data-testid="rollout-mode"
      data-jira-enabled={rollout.jiraEnabled ? "true" : "false"}
      data-jira-dry-run={rollout.jiraDryRun ? "true" : "false"}
      data-jira-sync-mode={rollout.jiraSyncMode}
      data-publishing-enabled={rollout.publishingEnabled ? "true" : "false"}
    >
      {dryRun
        ? "Jira dry-run mode (no Jira writes or automatic publication)"
        : `Jira intake: ${rollout.jiraEnabled ? "enabled" : "disabled"} · sync: ${rollout.jiraSyncMode} · publishing: ${rollout.publishingEnabled ? "enabled" : "disabled"}`}
    </span>
  );
}
