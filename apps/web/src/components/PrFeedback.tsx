import { useState } from "react";
import { MAX_CI_REPAIR_ROUNDS } from "@agent-actions-console/protocol";
import { iteratePr, repositoryRole, type OperatorSessionInfo, type RunSummary } from "../api/runs";
import { safeHttpsUrl } from "./publicationEvidence";

interface PrFeedbackProps {
  run: RunSummary;
  session: OperatorSessionInfo | null | undefined;
  onOpen: ((runId: string) => void) | undefined;
}

export function PrFeedback({ run, session, onOpen }: PrFeedbackProps) {
  const [submission, setSubmission] = useState<"idle" | "sending" | "failed">("idle");
  const feedback = run.prFeedback;
  if (!feedback) return null;
  const { prNumber, prUrl, activeChild, checkedAt, parentRunId, isCurrentRevision } = feedback;
  const role = repositoryRole(session, run.repository);
  const canIterate = (role === "operator" || role === "approver" || role === "admin") &&
    feedback.canIterate && isCurrentRevision && !activeChild && safeHttpsUrl(prUrl);
  const iterate = async () => {
    if (!canIterate || !onOpen || submission !== "idle") return;
    setSubmission("sending");
    try {
      onOpen(await iteratePr(run.id, `ui-iterate-${crypto.randomUUID()}`));
    } catch {
      // Dispatch may have succeeded even if the response never arrived.
      setSubmission("failed");
    }
  };

  const label = `PR #${prNumber}`;
  return (
    <div className="run-footer-item" data-testid="pr-feedback">
      {safeHttpsUrl(prUrl) ? (
        <a href={prUrl} target="_blank" rel="noopener noreferrer">{label}</a>
      ) : <span>{label}</span>}
      <span title={feedback.headSha}>Revision {feedback.revision} · {isCurrentRevision ? "current" : "historical"}</span>
      <code>{feedback.headSha.slice(0, 8)}</code>
      {parentRunId ? <a href={`/runs/${parentRunId}`}>Parent run ({feedback.trigger})</a> : null}
      {!isCurrentRevision ? <span>Current head:</span> : null}
      <span className={`badge${feedback.ciStatus === "failing" ? " badge-danger" : ""}`}>CI {feedback.ciStatus}</span>
      {checkedAt ? <time dateTime={checkedAt} title={checkedAt}>Checked {new Date(checkedAt).toLocaleString()}</time> : null}
      <span>{feedback.ciRepairRounds}/{MAX_CI_REPAIR_ROUNDS} auto repairs{feedback.ciRepairEnabled ? "" : " off"}</span>
      {activeChild && activeChild.runId !== run.id ? (
        <a href={`/runs/${activeChild.runId}`}>Active or paused iteration ({activeChild.trigger})</a>
      ) : null}
      {submission === "failed" && !activeChild ? (
        <span className="error" role="alert">Iteration not confirmed. Check runs before retrying.</span>
      ) : canIterate && onOpen ? (
        <button type="button" className="btn-secondary" disabled={submission !== "idle"} onClick={() => void iterate()}>
          {submission === "sending" ? "Starting…" : "Iterate on PR"}
        </button>
      ) : null}
    </div>
  );
}
