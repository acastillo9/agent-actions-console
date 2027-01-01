import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";
import type { GitHubFeedbackConfig } from "../config.js";

export const GITHUB_WEBHOOK_MAX_BYTES = 256 * 1024;

export interface FeedbackEvent {
  event: "issue_comment" | "pull_request_review" | "pull_request_review_comment" | "check_suite" | "workflow_run";
  action: "created" | "submitted" | "completed";
  repositoryId: number;
  prNumber: number | null;
  deliveryId: string;
  payloadHash: string;
  senderId: number;
  subjectId: number;
  headSha: string | null;
  sourceKey: string;
}

export class GitHubWebhookError extends Error {
  constructor(readonly status: number) {
    super("Invalid GitHub webhook");
  }
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

export function isGitHubId(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

export function isHeadSha(value: unknown): value is string {
  return typeof value === "string" && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value);
}

export function hasLeadingMention(body: unknown, mention: string): body is string {
  if (typeof body !== "string") return false;
  const text = body.trimStart();
  return text.startsWith(mention) && (text.length === mention.length || /\s/.test(text.charAt(mention.length)));
}

/** Undefined denotes malformed or ambiguous association; null is a push without PR metadata. */
export function associatedPullNumber(pulls: unknown): number | null | undefined {
  if (pulls === undefined) return null;
  if (!Array.isArray(pulls) || pulls.length > 1) return undefined;
  if (pulls.length === 0) return null;
  const number = object(pulls[0])?.number;
  return isGitHubId(number) ? number : undefined;
}

// Preserve the signed notification kind in the durable source namespace. A later
// failed rerun must not turn an old success notification into a repair trigger.
export function isFailureNotification(event: FeedbackEvent): boolean {
  return event.sourceKey === `failure:${event.event}:${event.subjectId}:${event.payloadHash}`;
}

/** Null means authenticated but irrelevant; reject invalid envelopes before storage. */
export function parseGitHubWebhook(
  body: Buffer,
  headers: IncomingHttpHeaders,
  config: GitHubFeedbackConfig,
): FeedbackEvent | null {
  if (body.length > GITHUB_WEBHOOK_MAX_BYTES) throw new GitHubWebhookError(413);
  const signature = headers["x-hub-signature-256"];
  if (typeof signature !== "string" || !/^sha256=[0-9a-f]{64}$/.test(signature) ||
      !timingSafeEqual(createHmac("sha256", config.webhookSecret).update(body).digest(), Buffer.from(signature.slice(7), "hex"))) {
    throw new GitHubWebhookError(401);
  }
  const deliveryId = headers["x-github-delivery"];
  const event = headers["x-github-event"];
  if (typeof deliveryId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(deliveryId) ||
      typeof event !== "string" || !/^[a-z_]{1,64}$/.test(event)) throw new GitHubWebhookError(400);
  if (headers["content-type"]?.split(";")[0]?.trim().toLowerCase() !== "application/json") throw new GitHubWebhookError(415);
  let payload;
  try {
    payload = object(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body)));
  } catch {
    throw new GitHubWebhookError(400);
  }
  if (!payload) throw new GitHubWebhookError(400);
  const repository = object(payload.repository);
  const repositoryId = repository?.id;
  const sender = object(payload.sender);
  const senderId = sender?.id;
  if (!isGitHubId(senderId) || !isGitHubId(repositoryId) || !config.repositories.some((repo) =>
    repo.id === repositoryId && `${repo.owner}/${repo.name}` === repository?.full_name)) return null;
  const payloadHash = createHash("sha256").update(body).digest("hex");
  const metadata = { deliveryId, payloadHash, repositoryId, senderId };
  if (event === "check_suite" || event === "workflow_run") {
    const ci = object(payload[event]);
    const prNumber = associatedPullNumber(ci?.pull_requests);
    if (payload.action !== "completed" || ci?.status !== "completed" || !isGitHubId(ci.id) ||
        !isHeadSha(ci.head_sha) || prNumber === undefined) return null;
    // A rerun may reuse the same suite/run ID. Coalesce identical notifications,
    // not different completions (the separate repair reservation is per head).
    const kind = ci.conclusion === "failure" ? "failure" : "status";
    return {
      ...metadata, event, action: "completed", subjectId: ci.id, prNumber, headSha: ci.head_sha,
      sourceKey: `${kind}:${event}:${ci.id}:${payloadHash}`,
    };
  }
  if (event !== "issue_comment" && event !== "pull_request_review_comment" && event !== "pull_request_review") return null;
  const action = event === "pull_request_review" ? "submitted" : "created";
  const subject = object(event === "pull_request_review" ? payload.review : payload.comment);
  const author = object(subject?.user);
  if (payload.action !== action || !subject || !isGitHubId(subject.id) || sender?.type !== "User" ||
      author?.type !== "User" || author.id !== senderId || !hasLeadingMention(subject.body, config.mention)) return null;
  const issue = object(payload.issue);
  const pr = object(payload.pull_request);
  const prNumber = event === "issue_comment" ? issue?.number : pr?.number;
  if (!isGitHubId(prNumber)) return null;
  const mention = { ...metadata, event, action, prNumber, subjectId: subject.id, sourceKey: `${event}:${subject.id}` } as const;
  if (event === "issue_comment") return object(issue?.pull_request) ? { ...mention, headSha: null } : null;
  const headSha = subject.commit_id;
  return isHeadSha(headSha) && object(pr?.head)?.sha === headSha ? { ...mention, headSha } : null;
}
