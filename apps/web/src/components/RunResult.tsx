import type {
  ControlRunStatus,
  PublicationSnapshot,
  RunFinalizedPayload,
  RunPullRequestRef,
} from "@agent-actions-console/protocol";

export interface RunResultProps {
  result: (RunFinalizedPayload & { timestamp?: string }) | null;
  status: ControlRunStatus;
  errorSummary: string | null;
  publication?: PublicationSnapshot | null;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

function PullRequestLink({ pullRequest }: { pullRequest: RunPullRequestRef }) {
  const safeHttps = pullRequest.url.startsWith("https://");
  if (!safeHttps) {
    return <span data-testid="result-pr-url">{pullRequest.url}</span>;
  }
  return (
    <a
      href={pullRequest.url}
      target="_blank"
      rel="noreferrer noopener"
      data-testid="result-pr-url"
    >
      {pullRequest.url}
    </a>
  );
}

export function RunResult({ result, status, errorSummary, publication }: RunResultProps) {
  const error = result?.error ?? errorSummary;
  if (!result && !error && !publication) return null;
  const verified = result?.pullRequest?.verified === true || result?.publicationReceipt != null;
  const receipt = publication?.receipt ?? result?.publicationReceipt ?? null;
  return (
    <section className="panel run-result" aria-label="Run result" data-testid="run-result">
      <h2>Run result</h2>
      <p>
        Status: <strong data-testid="result-status">{result?.status ?? status}</strong>
      </p>
      {result ? (
        <>
          <p className="muted" data-testid="result-reason">
            Reason: {result.reason}
          </p>
          {result.summary ? (
            <div className="result-summary" data-testid="result-summary">
              {result.summary}
            </div>
          ) : null}
          {result.branch ? (
            <p data-testid="result-branch">
              Branch: <code>{result.branch}</code>
            </p>
          ) : (
            <p className="muted" data-testid="result-branch-none">
              No branch was published.
            </p>
          )}
          {result.commit ? (
            <p data-testid="result-commit">
              Commit: <code>{result.commit}</code>
            </p>
          ) : null}
          {result.pullRequest ? (
            <p data-testid="result-pr" data-pr-source={verified ? "verified" : "reported"}>
              Pull request: <PullRequestLink pullRequest={result.pullRequest} />{" "}
              <span className="badge" data-testid="result-pr-verified">
                {verified ? "host/GitHub verified" : "reported (unverified)"}
              </span>
            </p>
          ) : (
            <p className="muted" data-testid="result-pr-none">
              No pull request was created.
            </p>
          )}
          {result.artifacts.length > 0 ? (
            <div data-testid="result-artifacts">
              <h3>Artifacts</h3>
              <ul>
                {result.artifacts.map((artifact) => (
                  <li key={`${artifact.path}-${artifact.sha256}`} data-testid="result-artifact">
                    <span>{artifact.name}</span>{" "}
                    <span className="muted">
                      ({artifact.path}, {formatBytes(artifact.bytes)})
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </>
      ) : null}
      {publication ? (
        <div data-testid="publication-summary" data-publication-state={publication.state}>
          <h3>Publication</h3>
          <p data-testid="publication-state">
            State: <strong>{publication.state}</strong>
          </p>
          {publication.candidate ? (
            <p className="muted" data-testid="publication-candidate-summary">
              {publication.candidate.baseRef} @ {publication.candidate.baseSha.slice(0, 12)} →{" "}
              <code>{publication.candidate.branch}</code> @ {publication.candidate.headSha.slice(0, 12)}
            </p>
          ) : null}
          {publication.failure ? (
            <p className="error" data-testid="publication-failure">
              {publication.failure.code}: {publication.failure.message}
            </p>
          ) : null}
          {receipt ? (
            <div data-testid="verified-publication-receipt" data-receipt-id={receipt.receiptId}>
              <p>
                Verified receipt <code>{receipt.receiptId}</code> ({receipt.verificationSource},{" "}
                {receipt.verifiedAt})
              </p>
              <p className="muted">
                Candidate <code>{receipt.candidateHash.slice(0, 12)}</code> · base{" "}
                <code>{receipt.baseRef}@{receipt.baseSha.slice(0, 12)}</code> · head{" "}
                <code>{receipt.branch}@{receipt.headSha.slice(0, 12)}</code>
              </p>
              <p>
                PR #{receipt.prNumber}:{" "}
                <a
                  href={receipt.prUrl}
                  target="_blank"
                  rel="noreferrer noopener"
                  data-testid="verified-publication-pr"
                >
                  {receipt.prUrl}
                </a>
              </p>
            </div>
          ) : null}
        </div>
      ) : null}
      {error ? (
        <p className="error" data-testid="result-error">
          {error}
        </p>
      ) : null}
    </section>
  );
}
