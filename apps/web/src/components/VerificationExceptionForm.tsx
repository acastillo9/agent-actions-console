import { useState } from "react";
import { ApiError } from "../api/runs";

interface VerificationExceptionFormProps {
  failures: string[];
  onCancel: () => void;
  onRecord: (reason: string) => Promise<void>;
}

export function VerificationExceptionForm({ failures, onCancel, onRecord }: VerificationExceptionFormProps) {
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const valid = reason.trim().length > 0 && reason.length <= 500 && !reason.includes("\0");

  async function submit() {
    if (!valid || busy) return;
    setBusy(true);
    setError(null);
    try {
      await onRecord(reason.trim());
      onCancel();
    } catch (caught) {
      if (caught instanceof ApiError && caught.status === 403) {
        setError("You need approver or admin permission on this repository to record an exception.");
      } else if (caught instanceof ApiError && caught.status === 409) {
        setError("This run no longer accepts verification exceptions. Refresh the run to see its current status.");
      } else {
        setError("Could not confirm the exception. Check the run status and your permissions before retrying.");
      }
      setBusy(false);
    }
  }

  return (
    <form id="verification-exception" className="panel verification-exception-form" aria-label="Verification exception"
      onSubmit={(event) => { event.preventDefault(); void submit(); }}
      onKeyDown={(event) => { if (event.key === "Escape" && !busy) onCancel(); }}>
      <h2>Verification exception</h2>
      <p>This waives verification for the rest of the run, including later checks. Failed results stay in the record.
        Ask the agent to request a finish decision when the other requirements are met. Publication still requires approval.</p>
      {failures.length ? (
        <ul className="orchestration-failure-list" aria-label="Unresolved checks">
          {failures.map((failure, i) => <li key={i}><code>{failure}</code></li>)}
        </ul>
      ) : <p>No passing verification has been recorded.</p>}
      <label htmlFor="verification-exception-reason">Reason for exception</label>
      <textarea id="verification-exception-reason" rows={3} maxLength={500} required autoFocus
        aria-describedby="verification-exception-help" disabled={busy} value={reason}
        onChange={(event) => setReason(event.target.value)} />
      <small className="muted" id="verification-exception-help">
        Your name and reason will be recorded. Omit secrets. {reason.length}/500
      </small>
      {error ? <p className="error" role="alert">{error}</p> : null}
      <div className="control-buttons">
        <button type="button" className="btn-secondary" disabled={busy} onClick={onCancel}>Cancel</button>
        <button type="submit" className="btn-primary" disabled={busy || !valid}>
          {busy ? "Recording…" : "Record exception"}
        </button>
      </div>
    </form>
  );
}
