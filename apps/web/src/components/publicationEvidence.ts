import type { RunFinalizedPayload, VerifiedPublicationReceipt } from "@agent-actions-console/protocol";

export function safeHttpsUrl(url: string): boolean {
  if (!url.startsWith("https://")) return false;
  for (const char of url) {
    const code = char.charCodeAt(0);
    if (code <= 0x20 || code === 0x7f) return false;
  }
  return true;
}

// A failed final event can omit Git fields after publication. Take the receipt
// as a unit so a different, reported URL never inherits its verification badge.
export function publicationEvidence(
  reported: Pick<RunFinalizedPayload, "branch" | "commit" | "pullRequest"> | null,
  receipt: VerifiedPublicationReceipt | null,
) {
  if (receipt) {
    return { branch: receipt.branch, commit: receipt.headSha, prUrl: receipt.prUrl, verified: true };
  }
  return {
    branch: reported?.branch,
    commit: reported?.commit,
    prUrl: reported?.pullRequest?.url,
    verified: false,
  };
}
