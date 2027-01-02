import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import {
  isThinkingLevel,
  type JiraReceiptState,
  type JiraSyncTarget,
  type ThinkingLevel,
} from "@agent-actions-console/protocol";
import type { JiraConfig, ControlPlaneConfig } from "../config.js";
import type { AuditRepository } from "../audit.js";
import type { MetricsRegistry } from "../metrics.js";
import type { Redactor } from "../redaction.js";
import type { RunsRepository } from "../runs/repository.js";
import type { DispatchService } from "../dispatch/service.js";
import { sha256Hex } from "../auth/crypto.js";
import { stableJson } from "../events/repository.js";
import { withTransaction } from "../db/migrations.js";
import {
  JiraApiError,
  type JiraChangelogHistory,
  type JiraClient,
  type JiraIssue,
  type JiraIssueComment,
  type JiraMyself,
} from "./client.js";
import {
  buildJiraObjective,
  convertJiraRichText,
  type JiraObjectiveComment,
  type JiraObjectiveParentEpic,
} from "./adf.js";
import type { WorkItemSourceAdapter } from "./adapter.js";
export type {
  WorkItemSourceAdapter,
  WorkItemSourceCommentContext,
  WorkItemSourceIntakeContext,
  WorkItemSourceKind,
  WorkItemSourceParentContext,
} from "./adapter.js";
import {
  parseJiraWebhook,
  statusMatchesConfiguredReady,
  validateJiraDeliveryId,
  verifyJiraWebhookSignature,
} from "./webhook.js";
import type {
  JiraRepository,
  JiraReceiptRecord,
  WorkItemMappingSnapshot,
  WorkItemRecord,
  WithdrawalResult,
} from "./repository.js";

export interface JiraWebhookIngressInput {
  rawBody: Buffer;
  signature: string | string[] | undefined;
  deliveryId: string | string[] | undefined;
  contentType: string | string[] | undefined;
}

export interface JiraWebhookIngressResult {
  statusCode: number;
  body: Record<string, unknown>;
}

export interface JiraServiceDeps {
  config: ControlPlaneConfig;
  pool: Pool;
  runs: RunsRepository;
  dispatchService: DispatchService;
  jiraRepository: JiraRepository;
  client: JiraClient;
  audit: AuditRepository;
  metrics: MetricsRegistry;
  redactor: Redactor;
  now?: () => number;
}

interface ReadyTransitionEvidence {
  transitionId: string;
  created: string | null;
  authorAccountId: string | null;
  authorLogin: string | null;
  authorEmail: string | null;
}

type ReceiptOutcomeState = "completed" | "ignored" | "rejected" | "superseded";

function findLatestReadyTransition(
  issue: JiraIssue,
  config: JiraConfig,
): ReadyTransitionEvidence | null {
  const histories = issue.changelog?.histories;
  if (!Array.isArray(histories) || histories.length === 0) return null;
  let best: { history: JiraChangelogHistory; sort: number } | null = null;
  histories.forEach((history, index) => {
    if (typeof history !== "object" || history === null) return;
    const items = Array.isArray(history.items) ? history.items : [];
    const entersReady = items.some((item) => {
      if (item.field !== "status") return false;
      const toReady = statusMatchesConfiguredReady(
        { id: item.to, name: item.toString },
        config,
      );
      const fromReady = statusMatchesConfiguredReady(
        { id: item.from, name: item.fromString },
        config,
      );
      return toReady && !fromReady;
    });
    if (!entersReady) return;
    const parsed = history.created ? Date.parse(history.created) : Number.NaN;
    const sort = Number.isFinite(parsed) ? parsed : index;
    if (best === null || sort >= best.sort) {
      best = { history, sort };
    }
  });
  if (best === null) return null;
  const history = (best as { history: JiraChangelogHistory }).history;
  const explicitId = typeof history.id === "string" ? history.id.trim() : "";
  const transitionId =
    explicitId.length > 0
      ? explicitId.slice(0, 200)
      : sha256Hex(
          stableJson({
            issueId: issue.id,
            created: history.created ?? null,
            items: history.items ?? [],
          }),
        );
  return {
    transitionId,
    created: history.created ?? null,
    authorAccountId:
      typeof history.author?.accountId === "string" && history.author.accountId.length > 0
        ? history.author.accountId.slice(0, 128)
        : null,
    authorLogin:
      typeof history.author?.displayName === "string"
        ? history.author.displayName.slice(0, 200)
        : null,
    authorEmail:
      typeof history.author?.emailAddress === "string"
        ? history.author.emailAddress.slice(0, 320)
        : null,
  };
}

function issueSelfMatchesSite(issue: JiraIssue, siteUrl: string): boolean {
  if (typeof issue.self !== "string" || issue.self.length === 0) {
    // The request itself is pinned to the configured site base URL; self is an
    // additional cross-check when Jira returns it.
    return true;
  }
  try {
    const issueUrl = new URL(issue.self);
    const base = new URL(siteUrl);
    if (issueUrl.origin !== base.origin) return false;
    if (base.pathname === "/" || base.pathname === "") return true;
    return issueUrl.pathname.startsWith(base.pathname.replace(/\/$/, "/"));
  } catch {
    return false;
  }
}

/**
 * Extracts a single bounded scalar value from a Jira custom field.
 * Supports Jira Select List (single choice) objects (`{ value: string }`),
 * plain strings, and single-value ADF documents. Returns `{ ok: false }` on
 * malformed shapes (such as multi-select arrays) so intake fails closed.
 */
function extractJiraScalarField(
  raw: unknown,
  maxChars: number = 128,
): { ok: true; value: string | null } | { ok: false } {
  if (raw === undefined || raw === null) return { ok: true, value: null };
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed.length === 0) return { ok: true, value: null };
    if (trimmed.length > maxChars || /[\0\r\n]/.test(trimmed)) return { ok: false };
    return { ok: true, value: trimmed };
  }
  if (Array.isArray(raw)) {
    return { ok: false };
  }
  if (typeof raw === "object") {
    const record = raw as Record<string, unknown>;
    if (typeof record.value === "string") {
      const trimmed = record.value.trim();
      if (trimmed.length === 0) return { ok: true, value: null };
      if (trimmed.length > maxChars || /[\0\r\n]/.test(trimmed)) return { ok: false };
      return { ok: true, value: trimmed };
    }
    if (record.type === "doc") {
      const converted = convertJiraRichText(raw, maxChars + 1);
      if (converted.exceeded) return { ok: false };
      const trimmed = converted.text.trim();
      if (trimmed.length === 0) return { ok: true, value: null };
      if (trimmed.length > maxChars || /[\0\r\n]/.test(trimmed)) return { ok: false };
      return { ok: true, value: trimmed };
    }
  }
  return { ok: false };
}

const JIRA_SYNC_COMMENT_MARKER_RE = /\baac-sync-[A-Za-z0-9_-]+/;

function isServiceAccountActor(
  accountId: string | null | undefined,
  emailAddress: string | null | undefined,
  config: JiraConfig,
  myself: JiraMyself | null,
): boolean {
  if (typeof accountId === "string" && accountId.length > 0) {
    if (myself !== null && accountId === myself.accountId) return true;
    if (
      config.serviceAccount.accountId !== undefined &&
      accountId === config.serviceAccount.accountId
    ) {
      return true;
    }
  }
  if (typeof emailAddress === "string" && emailAddress.length > 0) {
    const normalized = emailAddress.toLowerCase();
    if (normalized === config.serviceAccount.email.toLowerCase()) return true;
    if (
      myself?.emailAddress != null &&
      normalized === myself.emailAddress.toLowerCase()
    ) {
      return true;
    }
  }
  return false;
}

function isAutomationOrServiceComment(
  comment: JiraIssueComment,
  config: JiraConfig,
  myself: JiraMyself | null,
): boolean {
  if (
    isServiceAccountActor(
      comment.author?.accountId,
      comment.author?.emailAddress,
      config,
      myself,
    )
  ) {
    return true;
  }
  const fullText = convertJiraRichText(comment.body, 8_000).text;
  return JIRA_SYNC_COMMENT_MARKER_RE.test(fullText);
}

function extractParentEpic(
  issue: JiraIssue,
  maxParentSummaryChars: number,
): JiraObjectiveParentEpic | null {
  const parent = issue.fields?.parent;
  if (parent === undefined || parent === null || typeof parent !== "object") return null;
  if (typeof parent.key !== "string" || parent.key.trim().length === 0) return null;
  const issueTypeName = parent.fields?.issuetype?.name;
  if (typeof issueTypeName !== "string" || issueTypeName.trim().toLowerCase() !== "epic") {
    return null;
  }
  const summaryRaw = convertJiraRichText(parent.fields?.summary, maxParentSummaryChars);
  if (summaryRaw.text.trim().length === 0) return null;
  return {
    key: parent.key.trim().slice(0, 100),
    summary: parent.fields?.summary,
  };
}

export class JiraService
  implements WorkItemSourceAdapter<JiraWebhookIngressInput, JiraWebhookIngressResult>
{
  readonly sourceKind = "jira" as const;
  private readonly config: ControlPlaneConfig;
  private readonly jira: JiraConfig;
  private readonly now: () => number;
  private readonly ownerId = `jira-scheduler-${randomUUID()}`;
  private readonly pool: Pool;
  private readonly runs: RunsRepository;
  private readonly dispatchService: DispatchService;
  private readonly repo: JiraRepository;
  private readonly client: JiraClient;
  private readonly audit: AuditRepository;
  private readonly metrics: MetricsRegistry;
  private readonly redactor: Redactor;
  private timer: NodeJS.Timeout | null = null;
  private tickPromise: Promise<void> | null = null;
  private closing = false;
  private lastReconcileAt = 0;

  constructor(deps: JiraServiceDeps) {
    if (deps.config.jira === undefined) {
      throw new Error("JiraService requires enabled Jira configuration");
    }
    this.config = deps.config;
    this.jira = deps.config.jira;
    this.now = deps.now ?? Date.now;
    this.pool = deps.pool;
    this.runs = deps.runs;
    this.dispatchService = deps.dispatchService;
    this.repo = deps.jiraRepository;
    this.client = deps.client;
    this.audit = deps.audit;
    this.metrics = deps.metrics;
    this.redactor = deps.redactor;
  }

  start(): void {
    if (this.timer !== null || this.closing) return;
    this.timer = setInterval(() => {
      void this.tick();
    }, this.jira.schedulerIntervalMs);
    this.timer.unref?.();
    void this.tick();
  }

  async close(): Promise<void> {
    this.closing = true;
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.tickPromise !== null) {
      await this.tickPromise.catch(() => undefined);
    }
  }

  kick(): void {
    if (this.closing) return;
    setImmediate(() => {
      void this.tick();
    });
  }

  async tick(): Promise<void> {
    if (this.closing) return;
    if (this.tickPromise !== null) return this.tickPromise;
    this.tickPromise = this.doTick()
      .catch(() => undefined)
      .finally(() => {
        this.tickPromise = null;
      });
    return this.tickPromise;
  }

  private async doTick(): Promise<void> {
    const nowMs = this.now();
    const nowIso = new Date(nowMs).toISOString();
    await this.recoverStaleWorkItemLeases(nowIso).catch(() => undefined);
    if (nowMs - this.lastReconcileAt >= this.jira.reconcileIntervalMs) {
      this.lastReconcileAt = nowMs;
      await this.reconcile(nowIso).catch(() => undefined);
    }
    const receipts = await this.repo
      .claimDueReceipts(this.ownerId, nowIso, this.jira.schedulerLeaseMs, 10)
      .catch(() => [] as JiraReceiptRecord[]);
    for (const receipt of receipts) {
      await this.processReceipt(receipt).catch(async () => {
        await this.scheduleReceiptRetry(receipt, "RECEIPT_INTERNAL_ERROR", "Receipt processing failed");
      });
    }
    await this.repo.closeEndedWorkItems(100).catch(() => 0);
    for (let i = 0; i < this.jira.schedulerConcurrency; i += 1) {
      const claimed = await this.repo
        .claimNextQueuedWorkItem(this.ownerId, new Date(this.now()).toISOString(), this.jira.schedulerLeaseMs)
        .catch(() => null);
      if (claimed === null) break;
      await this.processClaimedWorkItem(claimed).catch(async () => {
        await this.repo
          .markWorkItemRetryable({
            workItemId: claimed.id,
            code: "WORKER_INTERNAL_ERROR",
            message: "Scheduler worker failed",
            nextAttemptAt: new Date(this.now() + this.backoffMs(claimed.dispatchAttempts)).toISOString(),
          })
          .catch(() => undefined);
      });
    }
    await this.refreshQueueMetrics(nowIso).catch(() => undefined);
  }

  private async refreshQueueMetrics(nowIso: string): Promise<void> {
    const stats = await this.repo.queueStats(nowIso);
    this.metrics.set("jira_work_item_queue_depth", stats.depth);
    this.metrics.set("jira_work_item_queue_oldest_age_ms", stats.oldestAgeMs);
  }

  private backoffMs(attempt: number): number {
    const exponent = Math.max(0, Math.min(attempt - 1, 20));
    const base = Math.min(this.jira.retryMaxDelayMs, this.jira.retryBaseDelayMs * 2 ** exponent);
    const jitter = 0.5 + Math.random() * 0.5;
    return Math.max(1, Math.round(base * jitter));
  }

  private jiraActor(siteKey: string): { type: "jira"; id: string; login: string } {
    return { type: "jira", id: `jira:${siteKey}`, login: `jira-intake:${siteKey}` };
  }

  private isServiceAccountActor(accountId: string | null, email: string | null): boolean {
    if (
      this.jira.serviceAccount.accountId !== undefined &&
      accountId !== null &&
      accountId === this.jira.serviceAccount.accountId
    ) {
      return true;
    }
    return (
      email !== null &&
      email.toLowerCase() === this.jira.serviceAccount.email.toLowerCase()
    );
  }

  private statusMatchesSyncTarget(
    status: { id?: string; name?: string } | undefined,
    projectKey: string | null,
  ): boolean {
    if (status === undefined) return false;
    const targets: JiraSyncTarget[] = [];
    for (const value of Object.values(this.jira.syncTargets)) {
      if (value !== undefined) targets.push(value);
    }
    for (const mapping of this.jira.projectMappings) {
      if (projectKey !== null && mapping.projectKey !== projectKey) continue;
      if (mapping.syncTargets === undefined) continue;
      for (const value of Object.values(mapping.syncTargets)) {
        if (value !== undefined) targets.push(value);
      }
    }
    return targets.some((target) => {
      if (target.statusId !== undefined && typeof status.id === "string" && status.id.length > 0) {
        return status.id === target.statusId;
      }
      return typeof status.name === "string" && status.name === target.statusName;
    });
  }

  // -------------------------------------------------------------------------
  // Signed webhook ingress
  // -------------------------------------------------------------------------

  async ingestWebhook(input: JiraWebhookIngressInput): Promise<JiraWebhookIngressResult> {
    this.metrics.inc("jira_webhook_received_total");
    const contentType = Array.isArray(input.contentType)
      ? input.contentType[0]
      : input.contentType;
    const mediaType = (contentType ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
    if (mediaType !== "application/json") {
      this.metrics.inc("jira_webhook_rejected_total");
      await this.audit.recordBestEffort({
        actor: this.jiraActor(this.jira.site.key),
        action: "jira_webhook_rejected",
        target: "webhook",
        result: "denied",
        details: { reason: "unsupported_media_type", siteKey: this.jira.site.key },
      });
      return { statusCode: 415, body: { error: "UNSUPPORTED_MEDIA_TYPE" } };
    }
    const signature = verifyJiraWebhookSignature(
      input.rawBody,
      input.signature,
      this.jira.webhookSecret,
    );
    if (!signature.valid) {
      this.metrics.inc("jira_webhook_rejected_total");
      await this.audit.recordBestEffort({
        actor: this.jiraActor(this.jira.site.key),
        action: "jira_webhook_rejected",
        target: "webhook",
        result: "denied",
        details: { reason: "invalid_signature", signatureReason: signature.reason ?? "unknown" },
      });
      return { statusCode: 401, body: { error: "INVALID_SIGNATURE" } };
    }
    const deliveryId = validateJiraDeliveryId(input.deliveryId);
    if (deliveryId === null) {
      this.metrics.inc("jira_webhook_rejected_total");
      await this.audit.recordBestEffort({
        actor: this.jiraActor(this.jira.site.key),
        action: "jira_webhook_rejected",
        target: "webhook",
        result: "denied",
        details: { reason: "missing_or_invalid_delivery_id" },
      });
      return { statusCode: 400, body: { error: "INVALID_WEBHOOK_IDENTIFIER" } };
    }
    const parsed = parseJiraWebhook(input.rawBody, deliveryId, this.jira);
    if (!parsed.ok) {
      this.metrics.inc("jira_webhook_rejected_total");
      await this.audit.recordBestEffort({
        actor: this.jiraActor(this.jira.site.key),
        action: "jira_webhook_rejected",
        target: "webhook",
        result: "denied",
        correlationId: deliveryId,
        details: { reason: parsed.code, siteKey: this.jira.site.key },
      });
      return { statusCode: parsed.status, body: { error: parsed.code } };
    }
    const event = parsed.event;
    const initialState = event.transitionKind === "ignored" ? "ignored" : "received";
    let inserted: { inserted: boolean; record: JiraReceiptRecord };
    try {
      inserted = await this.repo.insertReceipt({
        id: randomUUID(),
        siteKey: this.jira.site.key,
        deliveryId,
        source: "webhook",
        webhookEvent: event.webhookEvent.slice(0, 100),
        transitionKind: event.transitionKind,
        issueId: event.issueId,
        issueKey: event.issueKey,
        projectKey: event.projectKey,
        transitionId: event.transitionId,
        issueRevision: event.issueRevision,
        state: initialState,
        outcomeCode: initialState === "ignored" ? "ignored_event" : null,
        payloadHash: event.payloadHash,
        metadata: {
          actorAccountId: event.actor.accountId,
          actorLogin: event.actor.login,
          actorEmail: event.actor.emailAddress,
          webhookIssueStatusPresent: event.webhookIssueStatusPresent,
          webhookIssueStatusMatchesReady: event.webhookIssueStatusMatchesReady,
        },
      });
    } catch {
      this.metrics.inc("jira_webhook_db_failure_total");
      return { statusCode: 503, body: { error: "TEMPORARY_UNAVAILABLE" } };
    }
    if (!inserted.inserted) {
      this.metrics.inc("jira_webhook_duplicate_total");
      const existing = inserted.record;
      if (existing.state === "received" || existing.state === "processing") {
        this.kick();
      }
      return {
        statusCode: 202,
        body: {
          accepted: true,
          duplicate: true,
          receiptId: existing.id,
          state: existing.state,
          outcome: existing.outcomeCode,
        },
      };
    }
    this.metrics.inc("jira_webhook_accepted_total");
    const receipt = inserted.record;
    await this.audit.recordBestEffort({
      actor: this.jiraActor(receipt.siteKey),
      action:
        receipt.transitionKind === "ignored"
          ? "jira_webhook_ignored"
          : "jira_webhook_accepted",
      target: receipt.issueKey ?? "webhook",
      result: "success",
      correlationId: receipt.deliveryId,
      details: {
        siteKey: receipt.siteKey,
        issueId: receipt.issueId,
        issueKey: receipt.issueKey,
        projectKey: receipt.projectKey,
        transitionKind: receipt.transitionKind,
        webhookEvent: receipt.webhookEvent,
      },
    });
    if (receipt.state === "received") {
      this.kick();
    }
    return {
      statusCode: 202,
      body: {
        accepted: true,
        duplicate: false,
        receiptId: receipt.id,
        state: receipt.state,
      },
    };
  }

  // -------------------------------------------------------------------------
  // Receipt processing and intake
  // -------------------------------------------------------------------------

  private async processReceipt(receipt: JiraReceiptRecord): Promise<void> {
    if (receipt.attemptCount > this.jira.maxIntakeAttempts) {
      await this.rejectReceipt(
        receipt,
        "rejected",
        "rejected_jira_transient_exhausted",
        "Jira intake retry budget exhausted",
      );
      return;
    }
    if (receipt.transitionKind === "ignored") {
      await this.finishReceipt(receipt, "ignored", "ignored_event", null, {});
      return;
    }
    try {
      if (receipt.transitionKind === "enter_ready") {
        await this.processEnterReady(receipt);
      } else {
        await this.processLeaveReady(receipt);
      }
    } catch (error) {
      if (error instanceof JiraApiError && !error.retryable) {
        await this.rejectReceipt(
          receipt,
          "rejected",
          error.status === 404 ? "rejected_issue_not_found" : "rejected_jira_api",
          error.message,
        );
        return;
      }
      await this.scheduleReceiptRetry(
        receipt,
        "JIRA_TRANSIENT_FAILURE",
        error instanceof JiraApiError ? error.message : "Temporary Jira intake failure",
      );
    }
  }

  private async scheduleReceiptRetry(
    receipt: JiraReceiptRecord,
    code: string,
    message: string,
  ): Promise<void> {
    if (receipt.attemptCount >= this.jira.maxIntakeAttempts) {
      await this.rejectReceipt(
        receipt,
        "rejected",
        "rejected_jira_transient_exhausted",
        "Jira intake retry budget exhausted",
      );
      return;
    }
    const nextAttemptAt = new Date(
      this.now() + this.backoffMs(receipt.attemptCount),
    ).toISOString();
    await this.repo.retryReceipt(
      receipt.id,
      nextAttemptAt,
      code,
      this.redactor.redactText(message, 500),
    );
    this.metrics.inc("jira_intake_retries_total");
  }

  private async finishReceipt(
    receipt: JiraReceiptRecord,
    state: JiraReceiptState,
    outcomeCode: string,
    errorMessage: string | null,
    metadata: Record<string, unknown>,
  ): Promise<void> {
    await this.repo.finishReceipt(
      receipt.id,
      state,
      outcomeCode,
      errorMessage === null ? null : this.redactor.redactText(errorMessage, 500),
      metadata,
    );
  }

  private async auditIntakeOutcome(
    receipt: JiraReceiptRecord,
    state: ReceiptOutcomeState,
    outcomeCode: string,
    details: Record<string, unknown> = {},
    runId: string | null = null,
  ): Promise<void> {
    const action =
      state === "superseded"
        ? "jira_intake_superseded"
        : state === "rejected"
          ? "jira_intake_rejected"
          : state === "ignored"
            ? "jira_intake_ignored"
            : "jira_intake_completed";
    await this.audit.recordBestEffort({
      actor: this.jiraActor(receipt.siteKey),
      runId,
      action,
      target: receipt.issueKey ?? "jira",
      result:
        state === "superseded" || state === "ignored"
          ? "allowed"
          : state === "rejected"
            ? "denied"
            : "success",
      correlationId: receipt.deliveryId,
      details: {
        siteKey: receipt.siteKey,
        issueId: receipt.issueId,
        issueKey: receipt.issueKey,
        projectKey: receipt.projectKey,
        outcome: outcomeCode,
        ...details,
      },
    });
  }

  private async completeReceipt(
    receipt: JiraReceiptRecord,
    outcomeCode: string,
    metadata: Record<string, unknown> = {},
  ): Promise<void> {
    await this.finishReceipt(receipt, "completed", outcomeCode, null, metadata);
    this.metrics.inc("jira_intake_accepted_total");
  }

  private async rejectReceipt(
    receipt: JiraReceiptRecord,
    state: "rejected" | "superseded" | "ignored",
    outcomeCode: string,
    errorMessage: string | null,
    metadata: Record<string, unknown> = {},
  ): Promise<void> {
    await this.finishReceipt(receipt, state, outcomeCode, errorMessage, metadata);
    await this.auditIntakeOutcome(receipt, state, outcomeCode, {}, null);
    if (state === "rejected") this.metrics.inc("jira_intake_rejected_total");
    else if (state === "superseded") this.metrics.inc("jira_intake_superseded_total");
  }

  private async processEnterReady(receipt: JiraReceiptRecord): Promise<void> {
    if (receipt.issueId === null || receipt.issueKey === null) {
      await this.rejectReceipt(receipt, "rejected", "rejected_issue_identity_mismatch", "Missing issue identity");
      return;
    }
    if (
      receipt.source === "webhook" &&
      receipt.metadata.webhookIssueStatusPresent === true &&
      receipt.metadata.webhookIssueStatusMatchesReady === false
    ) {
      await this.rejectReceipt(
        receipt,
        "superseded",
        "superseded_status_not_ready",
        "Webhook issue status did not match the Ready status",
      );
      return;
    }
    let myself: Awaited<ReturnType<JiraClient["getMyself"]>> | null = null;
    try {
      myself = await this.client.getMyself();
    } catch (error) {
      if (error instanceof JiraApiError && error.retryable) throw error;
      myself = null;
    }
    const issue = await this.client.getIssue(receipt.issueId);
    if (typeof issue.id !== "string" || issue.id.length === 0 || typeof issue.key !== "string") {
      await this.rejectReceipt(receipt, "rejected", "rejected_jira_api", "Jira issue response was incomplete");
      return;
    }
    if (issue.id !== receipt.issueId) {
      await this.rejectReceipt(
        receipt,
        "rejected",
        "rejected_issue_identity_mismatch",
        "Fetched issue id did not match webhook issue id",
      );
      return;
    }
    if (!issueSelfMatchesSite(issue, this.jira.site.baseUrl)) {
      await this.rejectReceipt(receipt, "rejected", "rejected_site_mismatch", "Issue site did not match configured Jira site");
      return;
    }
    if (issue.key !== receipt.issueKey) {
      await this.rejectReceipt(
        receipt,
        "superseded",
        "superseded_issue_key_mismatch",
        "Issue key changed after the webhook was emitted",
      );
      return;
    }
    const fields = issue.fields ?? {};
    if (!statusMatchesConfiguredReady(fields.status, this.jira)) {
      await this.rejectReceipt(
        receipt,
        "superseded",
        "superseded_status_not_ready",
        "Issue is no longer in the configured Ready status",
      );
      return;
    }
    const projectKey = fields.project?.key;
    if (typeof projectKey !== "string") {
      await this.rejectReceipt(receipt, "rejected", "rejected_project_not_mapped", "Issue has no project key");
      return;
    }
    const mapping = this.jira.projectMappings.find((candidate) => candidate.projectKey === projectKey);
    if (mapping === undefined) {
      await this.rejectReceipt(
        receipt,
        "rejected",
        "rejected_project_not_mapped",
        "Jira project is not mapped",
      );
      return;
    }
    const issueTypeName = fields.issuetype?.name;
    if (typeof issueTypeName !== "string" || !this.jira.allowedIssueTypes.includes(issueTypeName)) {
      await this.rejectReceipt(
        receipt,
        "rejected",
        "rejected_issue_type",
        "Jira issue type is not allowed",
      );
      return;
    }
    const issueRevisionRaw = typeof fields.updated === "string" ? fields.updated.trim() : "";
    const issueRevision =
      issueRevisionRaw.length > 0 ? issueRevisionRaw : (receipt.issueRevision ?? "").trim();
    if (issueRevision.length === 0 || !Number.isFinite(Date.parse(issueRevision))) {
      await this.rejectReceipt(receipt, "rejected", "rejected_jira_api", "Jira issue revision was missing or invalid");
      return;
    }
    const latestTransition = findLatestReadyTransition(issue, this.jira);
    let transitionId = receipt.transitionId ?? "";
    let actorAccountId =
      typeof receipt.metadata.actorAccountId === "string"
        ? receipt.metadata.actorAccountId
        : null;
    let actorLogin =
      typeof receipt.metadata.actorLogin === "string" ? receipt.metadata.actorLogin : null;
    let actorEmail =
      typeof receipt.metadata.actorEmail === "string" ? receipt.metadata.actorEmail : null;
    if (receipt.source === "reconcile") {
      if (latestTransition === null) {
        await this.rejectReceipt(
          receipt,
          "superseded",
          "superseded_stale_transition",
          "Issue has no authenticated Ready transition history",
        );
        return;
      }
      transitionId = latestTransition.transitionId;
      actorAccountId = latestTransition.authorAccountId;
      actorLogin = latestTransition.authorLogin;
      actorEmail = latestTransition.authorEmail;
    } else if (latestTransition !== null) {
      if (transitionId !== latestTransition.transitionId) {
        await this.rejectReceipt(
          receipt,
          "superseded",
          "superseded_stale_transition",
          "Webhook transition is no longer the latest Ready transition",
        );
        return;
      }
      if (
        actorAccountId !== null &&
        latestTransition.authorAccountId !== null &&
        actorAccountId !== latestTransition.authorAccountId
      ) {
        await this.rejectReceipt(
          receipt,
          "rejected",
          "rejected_actor_mismatch",
          "Webhook actor did not match authenticated issue transition author",
        );
        return;
      }
      actorLogin = actorLogin ?? latestTransition.authorLogin;
      actorEmail = actorEmail ?? latestTransition.authorEmail;
    }
    if (transitionId.length === 0) {
      await this.rejectReceipt(
        receipt,
        "rejected",
        "rejected_jira_api",
        "Ready transition identity was missing",
      );
      return;
    }
    if (actorAccountId === null || actorAccountId.length === 0) {
      await this.rejectReceipt(receipt, "rejected", "rejected_actor_missing", "Source actor was missing");
      return;
    }
    if (
      (myself !== null && actorAccountId === myself.accountId) ||
      (this.jira.serviceAccount.accountId !== undefined &&
        actorAccountId === this.jira.serviceAccount.accountId) ||
      actorEmail?.toLowerCase() === this.jira.serviceAccount.email.toLowerCase() ||
      (myself?.emailAddress != null &&
        actorEmail?.toLowerCase() === myself.emailAddress.toLowerCase())
    ) {
      await this.rejectReceipt(
        receipt,
        "rejected",
        "rejected_service_account_loop",
        "Service account transition is ignored to prevent automation loops",
      );
      return;
    }
    if (
      this.jira.allowedReadyActorAccountIds.length > 0 &&
      !this.jira.allowedReadyActorAccountIds.includes(actorAccountId)
    ) {
      await this.rejectReceipt(
        receipt,
        "rejected",
        "rejected_actor_not_allowed",
        "Source actor is not in the configured Ready actor allowlist",
      );
      return;
    }
    const acceptanceValue = fields[mapping.acceptanceCriteriaFieldId];
    const parentEpic = this.jira.includeParentEpic
      ? extractParentEpic(issue, this.jira.maxParentSummaryChars)
      : null;
    let comments: JiraObjectiveComment[] | undefined;
    if (this.jira.includeComments) {
      try {
        const fetchLimit = Math.min(100, Math.max(20, this.jira.maxCommentsCount * 4));
        const rawComments = await this.client.listIssueComments(issue.id, fetchLimit);
        const selected: JiraObjectiveComment[] = [];
        for (const comment of rawComments) {
          if (selected.length >= this.jira.maxCommentsCount) break;
          if (isAutomationOrServiceComment(comment, this.jira, myself)) continue;
          const converted = convertJiraRichText(comment.body, this.jira.maxCommentChars);
          if (converted.text.trim().length === 0) continue;
          const author =
            comment.author?.displayName ??
            comment.author?.accountId ??
            "Jira user";
          selected.push({
            author,
            created: comment.created ?? null,
            body: comment.body,
          });
        }
        // listIssueComments returns newest-first; present chronologically (oldest -> newest).
        selected.reverse();
        if (selected.length > 0) {
          comments = selected;
        }
      } catch (error) {
        if (error instanceof JiraApiError && error.retryable) throw error;
      }
    }
    const objectiveResult = buildJiraObjective({
      siteUrl: this.jira.site.baseUrl,
      siteKey: this.jira.site.key,
      issueKey: issue.key,
      issueId: issue.id,
      summary: fields.summary,
      description: fields.description,
      acceptanceCriteria: acceptanceValue,
      ...(parentEpic !== null ? { parentEpic } : {}),
      ...(comments !== undefined ? { comments } : {}),
      maxSummaryChars: this.jira.maxSummaryChars,
      maxDescriptionChars: this.jira.maxDescriptionChars,
      maxAcceptanceCriteriaChars: this.jira.maxAcceptanceCriteriaChars,
      maxParentSummaryChars: this.jira.maxParentSummaryChars,
      maxCommentChars: this.jira.maxCommentChars,
      maxTotalCommentsChars: this.jira.maxTotalCommentsChars,
      maxObjectiveChars: 16_000,
    });
    if (!objectiveResult.ok) {
      const codeMap: Record<string, string> = {
        summary_missing: "rejected_summary_missing",
        acceptance_criteria_missing: "rejected_acceptance_criteria_missing",
        acceptance_criteria_too_large: "rejected_acceptance_criteria_too_large",
        objective_too_large: "rejected_objective_too_large",
      };
      await this.rejectReceipt(
        receipt,
        "rejected",
        codeMap[objectiveResult.code] ?? "rejected_objective_too_large",
        `Objective could not be built: ${objectiveResult.code}`,
      );
      return;
    }
    const modelFieldId = mapping.modelFieldId ?? this.jira.modelFieldId;
    let resolvedModel = mapping.model;
    if (modelFieldId !== undefined) {
      const extracted = extractJiraScalarField(fields[modelFieldId], 128);
      if (!extracted.ok) {
        await this.rejectReceipt(
          receipt,
          "rejected",
          "rejected_model_not_allowed",
          "Jira ticket model custom field value is malformed",
        );
        return;
      }
      if (extracted.value !== null && extracted.value.toLowerCase() !== "default") {
        if (!this.config.allowedModels.includes(extracted.value)) {
          await this.rejectReceipt(
            receipt,
            "rejected",
            "rejected_model_not_allowed",
            "Jira ticket model is not allowlisted",
          );
          return;
        }
        resolvedModel = extracted.value;
      }
    }
    const effortFieldId = mapping.effortFieldId ?? this.jira.effortFieldId;
    let resolvedThinkingLevel: ThinkingLevel | null = null;
    if (effortFieldId !== undefined) {
      const extracted = extractJiraScalarField(fields[effortFieldId], 32);
      if (!extracted.ok) {
        await this.rejectReceipt(
          receipt,
          "rejected",
          "rejected_thinking_level_invalid",
          "Jira ticket effort custom field value is malformed",
        );
        return;
      }
      if (extracted.value !== null && extracted.value.toLowerCase() !== "default") {
        const normalized = extracted.value.toLowerCase();
        if (!isThinkingLevel(normalized)) {
          await this.rejectReceipt(
            receipt,
            "rejected",
            "rejected_thinking_level_invalid",
            "Jira ticket effort level is invalid",
          );
          return;
        }
        resolvedThinkingLevel = normalized;
      }
    }
    const workflowRef =
      this.config.githubOidc?.allowedWorkflowRefs[0] ??
      this.config.allowedWorkflowRefs[0] ??
      null;
    const mappingSnapshot: WorkItemMappingSnapshot = {
      siteKey: this.jira.site.key,
      siteUrl: this.jira.site.baseUrl,
      projectKey,
      repository: {
        owner: mapping.repository.owner,
        name: mapping.repository.name,
        id: mapping.repository.id,
      },
      baseRef: mapping.baseRef,
      model: resolvedModel,
      ...(resolvedThinkingLevel !== null ? { thinkingLevel: resolvedThinkingLevel } : {}),
      executionMode: mapping.executionMode,
      startMode: "automatic",
      supervisionPolicy: "factory_v1",
      acceptanceCriteriaFieldId: mapping.acceptanceCriteriaFieldId,
      workflowRef,
    };
    const snapshotHash = sha256Hex(
      stableJson({
        siteKey: this.jira.site.key,
        issueId: issue.id,
        issueKey: issue.key,
        projectKey,
        readyTransitionId: transitionId,
        issueRevision,
        objectiveHash: objectiveResult.objectiveHash,
        mapping: mappingSnapshot,
      }),
    );
    if (this.jira.dryRun) {
      await this.completeReceipt(receipt, "dry_run_validated", {
        dryRun: true,
        workItemId: null,
        projectKey,
        issueRevision,
        transitionId,
      });
      await this.auditIntakeOutcome(
        receipt,
        "completed",
        "dry_run_validated",
        {
          dryRun: true,
          projectKey,
          repository: `${mapping.repository.owner}/${mapping.repository.name}`,
          baseRef: mapping.baseRef,
          model: resolvedModel,
          thinkingLevel: resolvedThinkingLevel,
          executionMode: mapping.executionMode,
          objectiveHash: objectiveResult.objectiveHash,
          readyTransitionId: transitionId,
          issueRevision,
        },
        null,
      );
      await this.audit.recordBestEffort({
        actor: this.jiraActor(receipt.siteKey),
        action: "jira_intake_dry_run",
        target: issue.key,
        result: "allowed",
        correlationId: receipt.deliveryId,
        details: {
          siteKey: receipt.siteKey,
          issueId: issue.id,
          issueKey: issue.key,
          projectKey,
          repository: `${mapping.repository.owner}/${mapping.repository.name}`,
          objectiveHash: objectiveResult.objectiveHash,
          dryRun: true,
        },
      });
      this.metrics.inc("jira_intake_dry_run_total");
      return;
    }
    await this.repo.closeEndedWorkItemsForIssue(this.jira.site.key, issue.id).catch(() => null);
    type IntakeTxResult =
      | { kind: "existing"; workItem: WorkItemRecord }
      | { kind: "rejected"; state: "rejected" | "superseded"; code: string }
      | { kind: "created"; workItem: WorkItemRecord };
    const txResult = await withTransaction(this.pool, async (client): Promise<IntakeTxResult> => {
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [
        `jira-work:${this.jira.site.key}:${issue.id}`,
      ]);
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", ["jira-queue-bounds"]);
      const active = await this.repo.findActiveWorkItemByIssue(
        this.jira.site.key,
        issue.id,
        client,
      );
      if (active !== null) return { kind: "existing", workItem: active };
      const sameTransition = await this.repo.findWorkItemByTransition(
        this.jira.site.key,
        issue.id,
        transitionId,
        client,
      );
      if (sameTransition !== null) return { kind: "existing", workItem: sameTransition };
      const latest = await this.repo.findLatestWorkItemByIssue(
        this.jira.site.key,
        issue.id,
        client,
      );
      if (latest !== null) {
        if (latest.runId !== null) {
          const linkedRun = await client.query<{
            status: string;
            ended_at: Date | string | null;
          }>("SELECT status, ended_at FROM runs WHERE id = $1", [latest.runId]);
          const runRow = linkedRun.rows[0];
          if (
            runRow !== undefined &&
            runRow.ended_at === null &&
            !["completed", "failed", "cancelled", "checkpointed"].includes(runRow.status)
          ) {
            return { kind: "existing", workItem: latest };
          }
          const resumableCheckpoint = await client.query<{ id: string }>(
            `SELECT id FROM checkpoints
             WHERE source_run_id = $1 AND status = 'available' AND expires_at > now()
             LIMIT 1`,
            [latest.runId],
          );
          if ((resumableCheckpoint.rowCount ?? 0) > 0) {
            return { kind: "existing", workItem: latest };
          }
        }
        if (latest.publicationRef !== null || latest.priorPublicationRef !== null) {
          return {
            kind: "rejected",
            state: "rejected",
            code: "rejected_verified_publication_conflict",
          };
        }
        if (latest.runId !== null) {
          const verifiedPublication = await client.query<{ id: string }>(
            `SELECT id FROM publication_receipts
             WHERE run_id = $1
               AND repository_id = $2
               AND lower(repository_owner) = lower($3)
               AND lower(repository_name) = lower($4)
             LIMIT 1`,
            [
              latest.runId,
              latest.repositoryId,
              latest.repositoryOwner,
              latest.repositoryName,
            ],
          );
          if ((verifiedPublication.rowCount ?? 0) > 0) {
            return {
              kind: "rejected",
              state: "rejected",
              code: "rejected_verified_publication_conflict",
            };
          }
        }
        const latestTime = Date.parse(latest.issueRevision);
        const newTime = Date.parse(issueRevision);
        if (!Number.isFinite(latestTime) || !Number.isFinite(newTime) || !(newTime > latestTime)) {
          return {
            kind: "rejected",
            state: "superseded",
            code: "superseded_revision_not_newer",
          };
        }
      }
      const bounds = await this.repo.queueBoundCounts(projectKey, mapping.repository.id, client);
      if (bounds.global >= this.jira.maxQueueDepth) {
        return { kind: "rejected", state: "rejected", code: "rejected_queue_full" };
      }
      if (bounds.project >= this.jira.maxQueuedPerProject) {
        return { kind: "rejected", state: "rejected", code: "rejected_project_queue_full" };
      }
      if (bounds.repository >= this.jira.maxQueuedPerRepository) {
        return { kind: "rejected", state: "rejected", code: "rejected_repository_queue_full" };
      }
      const created = await this.repo.insertWorkItem(
        {
          id: randomUUID(),
          siteKey: this.jira.site.key,
          siteUrl: this.jira.site.baseUrl,
          issueId: issue.id,
          issueKey: issue.key,
          projectKey,
          repository: mapping.repository,
          sourceActorId: actorAccountId,
          sourceActorLogin: actorLogin ?? actorAccountId,
          deliveryId: receipt.deliveryId,
          receiptId: receipt.id,
          readyTransitionId: transitionId,
          issueRevision,
          objective: objectiveResult.objective,
          objectiveHash: objectiveResult.objectiveHash,
          snapshotHash,
          mappingSnapshot,
        },
        client,
      );
      return { kind: "created", workItem: created };
    });
    if (txResult.kind === "rejected") {
      await this.rejectReceipt(receipt, txResult.state, txResult.code, null, {
        transitionId,
      });
      return;
    }
    if (txResult.kind === "existing") {
      await this.completeReceipt(receipt, "existing_work_item", {
        workItemId: txResult.workItem.id,
        runId: txResult.workItem.runId,
        state: txResult.workItem.state,
      });
      await this.auditIntakeOutcome(
        receipt,
        "completed",
        "existing_work_item",
        {
          workItemId: txResult.workItem.id,
          runId: txResult.workItem.runId,
          workItemState: txResult.workItem.state,
        },
        txResult.workItem.runId,
      );
      return;
    }
    this.metrics.inc("jira_work_items_created_total");
    await this.completeReceipt(receipt, "work_item_queued", {
      workItemId: txResult.workItem.id,
    });
    await this.auditIntakeOutcome(
      receipt,
      "completed",
      "work_item_queued",
      {
        workItemId: txResult.workItem.id,
        projectKey,
        repository: `${mapping.repository.owner}/${mapping.repository.name}`,
        baseRef: mapping.baseRef,
        model: resolvedModel,
        thinkingLevel: resolvedThinkingLevel,
        executionMode: mapping.executionMode,
        objectiveHash: objectiveResult.objectiveHash,
        readyTransitionId: transitionId,
      },
      null,
    );
    await this.audit.recordBestEffort({
      actor: this.jiraActor(receipt.siteKey),
      action: "jira_work_item_created",
      target: issue.key,
      result: "success",
      correlationId: receipt.deliveryId,
      details: {
        siteKey: receipt.siteKey,
        issueId: issue.id,
        issueKey: issue.key,
        projectKey,
        workItemId: txResult.workItem.id,
        objectiveHash: objectiveResult.objectiveHash,
        state: txResult.workItem.state,
      },
    });
    this.kick();
  }

  private async processLeaveReady(receipt: JiraReceiptRecord): Promise<void> {
    if (receipt.issueId === null) {
      await this.completeReceipt(receipt, "no_active_work_item", {});
      return;
    }
    const actorAccountId =
      typeof receipt.metadata.actorAccountId === "string" && receipt.metadata.actorAccountId.length > 0
        ? receipt.metadata.actorAccountId
        : null;
    const actorEmail =
      typeof receipt.metadata.actorEmail === "string" && receipt.metadata.actorEmail.length > 0
        ? receipt.metadata.actorEmail
        : null;
    if (actorAccountId !== null || actorEmail !== null) {
      let serviceAccountLoop = this.isServiceAccountActor(actorAccountId, actorEmail);
      if (!serviceAccountLoop) {
        let myself: Awaited<ReturnType<JiraClient["getMyself"]>> | null = null;
        try {
          myself = await this.client.getMyself();
        } catch (error) {
          if (error instanceof JiraApiError && error.retryable) throw error;
          myself = null;
        }
        if (myself !== null) {
          serviceAccountLoop =
            (actorAccountId !== null && actorAccountId === myself.accountId) ||
            (actorEmail !== null &&
              myself.emailAddress !== null &&
              actorEmail.toLowerCase() === myself.emailAddress.toLowerCase());
        }
      }
      if (serviceAccountLoop) {
        await this.rejectReceipt(
          receipt,
          "ignored",
          "ignored_service_account_loop",
          "Service account transition cannot withdraw Ready work",
        );
        return;
      }
    }
    const issue = await this.client.getIssue(receipt.issueId);
    if (issue.id !== receipt.issueId) {
      await this.rejectReceipt(
        receipt,
        "rejected",
        "rejected_issue_identity_mismatch",
        "Fetched issue id did not match webhook issue id",
      );
      return;
    }
    if (!issueSelfMatchesSite(issue, this.jira.site.baseUrl)) {
      await this.rejectReceipt(receipt, "rejected", "rejected_site_mismatch", "Issue site did not match configured Jira site");
      return;
    }
    if (
      this.statusMatchesSyncTarget(
        issue.fields?.status,
        receipt.projectKey ?? issue.fields?.project?.key ?? null,
      )
    ) {
      await this.rejectReceipt(
        receipt,
        "ignored",
        "ignored_automation_status",
        "Issue is in an automation-managed sync status",
      );
      return;
    }
    if (statusMatchesConfiguredReady(issue.fields?.status, this.jira)) {
      await this.rejectReceipt(
        receipt,
        "superseded",
        "superseded_still_ready",
        "Issue is still Ready; refusal to cancel a live/newer Ready item",
      );
      return;
    }
    await this.repo.closeEndedWorkItemsForIssue(receipt.siteKey, receipt.issueId).catch(() => null);
    const withdrawal = await this.withdrawActiveWorkItem(
      receipt.siteKey,
      receipt.issueId,
      receipt.deliveryId,
      receipt.issueKey ?? issue.key,
    );
    if (withdrawal === null) {
      await this.completeReceipt(receipt, "no_active_work_item", {});
      await this.auditIntakeOutcome(receipt, "ignored", "no_active_work_item", {});
      return;
    }
    const workItemId = withdrawal.workItem.id;
    const runId = withdrawal.runId;
    if (withdrawal.action === "cancelled_pre_dispatch") {
      await this.completeReceipt(receipt, "withdrawal_cancelled_before_dispatch", {
        workItemId,
        runId,
      });
      await this.auditIntakeOutcome(
        receipt,
        "completed",
        "withdrawal_cancelled_before_dispatch",
        { workItemId, runId, workItemState: withdrawal.workItem.state },
        runId,
      );
    } else if (withdrawal.action === "withdraw_requested") {
      await this.completeReceipt(receipt, "withdrawal_requested", { workItemId, runId });
      await this.auditIntakeOutcome(
        receipt,
        "completed",
        "withdrawal_requested",
        { workItemId, runId, workItemState: withdrawal.workItem.state },
        runId,
      );
      this.kick();
    } else if (withdrawal.action === "recorded_after_dispatch") {
      await this.completeReceipt(receipt, "withdrawal_recorded_after_dispatch", {
        workItemId,
        runId,
      });
      await this.auditIntakeOutcome(
        receipt,
        "completed",
        "withdrawal_recorded_after_dispatch",
        {
          workItemId,
          runId,
          newlyRecorded: withdrawal.newlyRecorded,
          workItemState: withdrawal.workItem.state,
        },
        runId,
      );
      if (withdrawal.newlyRecorded) {
        await this.audit.recordBestEffort({
          actor: this.jiraActor(receipt.siteKey),
          runId,
          action: "jira_ready_withdrawn_after_dispatch",
          target: receipt.issueKey ?? "jira",
          result: "success",
          correlationId: receipt.deliveryId,
          details: {
            siteKey: receipt.siteKey,
            issueId: receipt.issueId,
            issueKey: receipt.issueKey,
            workItemId,
            runId,
            note: "External Ready withdrawal recorded; live run is not automatically cancelled",
          },
        });
        this.metrics.inc("jira_ready_withdrawals_after_dispatch_total");
      }
    } else {
      await this.completeReceipt(receipt, "already_terminal", { workItemId, runId });
      await this.auditIntakeOutcome(receipt, "ignored", "already_terminal", { workItemId, runId }, runId);
    }
  }

  private async withdrawActiveWorkItem(
    siteKey: string,
    issueId: string,
    correlationId: string,
    issueKey: string,
  ): Promise<WithdrawalResult | null> {
    const withdrawal = await this.repo.applyWithdrawal(siteKey, issueId);
    if (withdrawal === null) return null;
    const actor = this.jiraActor(siteKey);
    if (withdrawal.action === "cancelled_pre_dispatch") {
      if (withdrawal.runId !== null) {
        await this.dispatchService
          .cancelRun(withdrawal.runId, actor, correlationId)
          .catch(async () => {
            await this.audit.recordBestEffort({
              actor,
              runId: withdrawal.runId,
              action: "jira_ready_withdrawn_before_dispatch",
              target: issueKey,
              result: "failure",
              correlationId,
              details: {
                siteKey,
                issueId,
                workItemId: withdrawal.workItem.id,
                runId: withdrawal.runId,
                reason: "pending_cancel_failed",
              },
            });
          });
      }
      await this.audit.recordBestEffort({
        actor,
        runId: withdrawal.runId,
        action: "jira_ready_withdrawn_before_dispatch",
        target: issueKey,
        result: "success",
        correlationId,
        details: {
          siteKey,
          issueId,
          workItemId: withdrawal.workItem.id,
          runId: withdrawal.runId,
        },
      });
      this.metrics.inc("jira_ready_withdrawals_before_dispatch_total");
      this.metrics.inc("jira_work_items_cancelled_total");
    } else if (withdrawal.action === "withdraw_requested" && withdrawal.newlyRecorded) {
      await this.audit.recordBestEffort({
        actor,
        runId: withdrawal.runId,
        action: "jira_dispatch_withdrawal_requested",
        target: issueKey,
        result: "success",
        correlationId,
        details: {
          siteKey,
          issueId,
          workItemId: withdrawal.workItem.id,
          runId: withdrawal.runId,
        },
      });
      this.metrics.inc("jira_ready_withdrawals_before_dispatch_total");
    }
    return withdrawal;
  }

  // -------------------------------------------------------------------------
  // Capacity-aware scheduler worker
  // -------------------------------------------------------------------------

  private async processClaimedWorkItem(claimed: WorkItemRecord): Promise<void> {
    const workItem = claimed;
    const actor = this.jiraActor(workItem.siteKey);
    if (workItem.withdrawRequestedAt !== null) {
      await this.cancelWithdrawnWorkItem(workItem, workItem.runId, "ready_withdrawn_before_dispatch");
      return;
    }
    let objective: string | null;
    if (workItem.runId !== null) {
      const run = await this.runs.findById(workItem.runId);
      if (run === null) {
        await this.failWorkItem(
          workItem,
          "linked_run_missing",
          "Linked run no longer exists",
          null,
        );
        return;
      }
      if (
        run.endedAt !== null ||
        run.status === "completed" ||
        run.status === "failed" ||
        run.status === "cancelled" ||
        run.status === "checkpointed"
      ) {
        await this.repo.closeEndedWorkItems(100).catch(() => 0);
        return;
      }
      objective = run.objective;
    } else {
      objective = workItem.objective;
    }
    if (objective === null || objective.trim().length === 0) {
      await this.failWorkItem(workItem, "objective_missing", "Stored work item objective was missing", null);
      return;
    }
    const snapshot = workItem.mappingSnapshot;
    const repository = `${snapshot.repository.owner}/${snapshot.repository.name}`;
    await this.audit.recordBestEffort({
      actor,
      runId: workItem.runId,
      action: "jira_dispatch_attempt",
      target: workItem.issueKey,
      result: "allowed",
      correlationId: workItem.id,
      details: {
        siteKey: workItem.siteKey,
        issueId: workItem.issueId,
        issueKey: workItem.issueKey,
        projectKey: workItem.projectKey,
        workItemId: workItem.id,
        attempt: workItem.dispatchAttempts,
        repository,
        baseRef: snapshot.baseRef,
        model: snapshot.model,
        thinkingLevel: snapshot.thinkingLevel ?? null,
        executionMode: snapshot.executionMode,
      },
    });
    this.metrics.inc("jira_dispatch_attempts_total");
    try {
      const result = await this.dispatchService.dispatchSystem({
        workItemId: workItem.id,
        leaseOwner: this.ownerId,
        actor: { id: actor.id, login: actor.login },
        repository,
        targetRef: snapshot.baseRef,
        objective,
        model: snapshot.model,
        ...(snapshot.thinkingLevel != null ? { thinkingLevel: snapshot.thinkingLevel } : {}),
        executionMode: snapshot.executionMode,
      });
      const current = await this.repo.findWorkItemById(workItem.id);
      const withdrawnAfterDispatch =
        current !== null && current.withdrawRequestedAt !== null;
      const updated = await this.repo.markWorkItemDispatched({
        workItemId: workItem.id,
        runId: result.runId,
        dispatchRequestId: result.dispatchId,
        withdrawnAfterDispatch,
      });
      if (withdrawnAfterDispatch && updated !== null) {
        await this.audit.recordBestEffort({
          actor,
          runId: result.runId,
          action: "jira_ready_withdrawn_after_dispatch",
          target: workItem.issueKey,
          result: "success",
          correlationId: workItem.id,
          details: {
            siteKey: workItem.siteKey,
            issueId: workItem.issueId,
            issueKey: workItem.issueKey,
            workItemId: workItem.id,
            runId: result.runId,
            note: "External Ready withdrawal recorded after dispatch; live run is not automatically cancelled",
          },
        });
        this.metrics.inc("jira_ready_withdrawals_after_dispatch_total");
      }
      await this.audit.recordBestEffort({
        actor,
        runId: result.runId,
        action: "jira_work_item_dispatched",
        target: workItem.issueKey,
        result: "success",
        correlationId: workItem.id,
        details: {
          siteKey: workItem.siteKey,
          issueId: workItem.issueId,
          issueKey: workItem.issueKey,
          projectKey: workItem.projectKey,
          workItemId: workItem.id,
          runId: result.runId,
          dispatchId: result.dispatchId,
          attempts: workItem.dispatchAttempts,
          idempotentReplay: result.idempotentReplay,
        },
      });
      this.metrics.inc("jira_work_items_dispatched_total");
    } catch (error) {
      await this.handleWorkItemDispatchError(workItem, error, actor);
    }
  }

  private async handleWorkItemDispatchError(
    workItem: WorkItemRecord,
    error: unknown,
    actor: { type: "jira"; id: string; login: string },
  ): Promise<void> {
    const code =
      typeof (error as { code?: unknown })?.code === "string"
        ? ((error as { code: string }).code)
        : "DISPATCH_INTERNAL_ERROR";
    const details =
      typeof (error as { details?: unknown })?.details === "object" &&
      (error as { details?: unknown }).details !== null
        ? ((error as { details: Record<string, unknown> }).details)
        : {};
    const rawMessage = error instanceof Error ? error.message : "Dispatch failed";
    const message = this.redactor.redactText(rawMessage, 500);
    const errorRunId =
      typeof details.runId === "string" && details.runId.length > 0 ? details.runId : null;
    if (code === "WORK_ITEM_WITHDRAWN" || code === "WORK_ITEM_CANCELLED" || details.cancelled === true) {
      await this.cancelWithdrawnWorkItem(workItem, errorRunId ?? workItem.runId, "ready_withdrawn_before_dispatch");
      return;
    }
    if (details.retryable !== true) {
      if (workItem.runId !== null || errorRunId !== null) {
        await this.dispatchService
          .failPendingSystemDispatch(errorRunId ?? workItem.runId ?? "", workItem.dispatchRequestId, message)
          .catch(() => undefined);
      }
      await this.failWorkItem(workItem, code, message, null);
      await this.audit.recordBestEffort({
        actor,
        runId: workItem.runId,
        action: "jira_dispatch_failed",
        target: workItem.issueKey,
        result: "failure",
        correlationId: workItem.id,
        details: {
          siteKey: workItem.siteKey,
          issueId: workItem.issueId,
          issueKey: workItem.issueKey,
          workItemId: workItem.id,
          code,
          attempts: workItem.dispatchAttempts,
          retryable: false,
        },
      });
      this.metrics.inc("jira_dispatch_failures_total");
      return;
    }
    const current = await this.repo.findWorkItemById(workItem.id);
    if (current !== null && current.withdrawRequestedAt !== null) {
      await this.cancelWithdrawnWorkItem(
        current,
        errorRunId ?? current.runId,
        "ready_withdrawn_before_dispatch",
      );
      return;
    }
    if (workItem.dispatchAttempts >= this.jira.maxDispatchAttempts) {
      if (workItem.runId !== null || errorRunId !== null) {
        await this.dispatchService
          .failPendingSystemDispatch(
            errorRunId ?? workItem.runId ?? "",
            workItem.dispatchRequestId,
            "Dispatch retry budget exhausted",
          )
          .catch(() => undefined);
      }
      await this.failWorkItem(workItem, "dispatch_retry_exhausted", "Dispatch retry budget exhausted", null);
      await this.audit.recordBestEffort({
        actor,
        runId: workItem.runId,
        action: "jira_dispatch_failed",
        target: workItem.issueKey,
        result: "failure",
        correlationId: workItem.id,
        details: {
          siteKey: workItem.siteKey,
          issueId: workItem.issueId,
          issueKey: workItem.issueKey,
          workItemId: workItem.id,
          code: "dispatch_retry_exhausted",
          attempts: workItem.dispatchAttempts,
        },
      });
      this.metrics.inc("jira_dispatch_failures_total");
      return;
    }
    const delayMs = this.backoffMs(workItem.dispatchAttempts);
    const nextAttemptAt = new Date(this.now() + delayMs).toISOString();
    await this.repo.markWorkItemRetryable({
      workItemId: workItem.id,
      code,
      message,
      nextAttemptAt,
    });
    await this.audit.recordBestEffort({
      actor,
      runId: workItem.runId,
      action: "jira_dispatch_retry",
      target: workItem.issueKey,
      result: "failure",
      correlationId: workItem.id,
      details: {
        siteKey: workItem.siteKey,
        issueId: workItem.issueId,
        issueKey: workItem.issueKey,
        workItemId: workItem.id,
        code,
        attempts: workItem.dispatchAttempts,
        delayMs,
        retryable: true,
      },
    });
    this.metrics.inc("jira_dispatch_retries_total");
  }

  private async cancelWithdrawnWorkItem(
    workItem: WorkItemRecord,
    runId: string | null,
    code: string,
    message: string = "Jira issue left the Ready status before dispatch",
  ): Promise<void> {
    const actor = this.jiraActor(workItem.siteKey);
    const cancelled = await this.repo.cancelDispatchingLease(
      workItem.id,
      this.ownerId,
      code,
      message,
    );
    if (runId !== null) {
      const run = await this.runs.findById(runId);
      if (run !== null && run.githubRunId === null && run.endedAt === null) {
        await this.dispatchService.cancelRun(runId, actor, workItem.id).catch(() => undefined);
      }
    }
    if (cancelled !== null) {
      await this.audit.recordBestEffort({
        actor,
        runId,
        action: "jira_ready_withdrawn_before_dispatch",
        target: workItem.issueKey,
        result: "success",
        correlationId: workItem.id,
        details: {
          siteKey: workItem.siteKey,
          issueId: workItem.issueId,
          issueKey: workItem.issueKey,
          workItemId: workItem.id,
          runId,
          code,
        },
      });
      this.metrics.inc("jira_ready_withdrawals_before_dispatch_total");
      this.metrics.inc("jira_work_items_cancelled_total");
    }
  }

  private async failWorkItem(
    workItem: WorkItemRecord,
    code: string,
    message: string,
    _runId: string | null,
  ): Promise<void> {
    const redacted = this.redactor.redactText(message, 500);
    await this.repo.markWorkItemFailed({
      workItemId: workItem.id,
      code,
      message: redacted,
    });
  }

  // -------------------------------------------------------------------------
  // Recovery and reconciliation
  // -------------------------------------------------------------------------

  private async recoverStaleWorkItemLeases(nowIso: string): Promise<void> {
    const stale = await this.repo.listStaleLeasedWorkItems(nowIso, 50);
    for (const item of stale) {
      if (item.state === "queued") {
        await this.repo.resetStaleQueuedLease(item.id).catch(() => undefined);
        continue;
      }
      if (item.state !== "dispatching") continue;
      if (item.runId === null || item.dispatchStartedAt === null) {
        await this.repo.resetStaleQueuedLease(item.id).catch(() => undefined);
        continue;
      }
      const dispatchRow = item.dispatchRequestId
        ? await this.pool
            .query<{ state: string }>("SELECT state FROM dispatch_requests WHERE id = $1", [
              item.dispatchRequestId,
            ])
            .catch(() => ({ rows: [] as Array<{ state: string }> }))
        : { rows: [] as Array<{ state: string }> };
      const dispatchState = dispatchRow.rows[0]?.state ?? null;
      const run = await this.runs.findById(item.runId).catch(() => null);
      if (
        dispatchState === "dispatched" ||
        run === null ||
        (run !== null && run.githubRunId !== null)
      ) {
        if (run !== null && run.githubRunId !== null && run.dispatchState !== "dispatched") {
          await this.runs.updateDispatchState(run.id, "dispatched", null).catch(() => undefined);
        }
        await this.repo
          .markWorkItemDispatched({
            workItemId: item.id,
            runId: item.runId,
            dispatchRequestId: item.dispatchRequestId,
            withdrawnAfterDispatch: item.withdrawRequestedAt !== null,
          })
          .catch(() => undefined);
        continue;
      }
      if (dispatchState === "cancelled") {
        await this.repo
          .markWorkItemCancelled({
            workItemId: item.id,
            code: "dispatch_cancelled",
            message: "Dispatch was cancelled before recovery",
          })
          .catch(() => undefined);
        continue;
      }
      if (dispatchState === "failed") {
        await this.repo
          .markWorkItemFailed({
            workItemId: item.id,
            code: "dispatch_failed",
            message: "Dispatch failed before recovery",
          })
          .catch(() => undefined);
        continue;
      }
      if (dispatchState === "retrying") {
        await this.repo
          .markWorkItemRetryable({
            workItemId: item.id,
            code: "worker_lease_expired",
            message: "Recovered retryable dispatch after scheduler lease expiry",
            nextAttemptAt: new Date(this.now()).toISOString(),
          })
          .catch(() => undefined);
        this.metrics.inc("jira_work_items_recovered_total");
        continue;
      }
      // Pending GitHub dispatch interrupted by crash/restart: never auto-requeue
      // an uncertain external side effect. Withdrawal before dispatch may cancel
      // the local pending run; otherwise finalize failed explicitly.
      if (item.withdrawRequestedAt !== null) {
        await this.dispatchService
          .cancelRun(item.runId, this.jiraActor(item.siteKey), item.id)
          .catch(() => undefined);
        await this.repo
          .markWorkItemCancelled({
            workItemId: item.id,
            code: "ready_withdrawn_before_dispatch",
            message: "Issue left Ready; interrupted pending dispatch cancelled during recovery",
          })
          .catch(() => undefined);
        this.metrics.inc("jira_work_items_recovered_total");
      } else {
        await this.dispatchService
          .failPendingSystemDispatch(
            item.runId,
            item.dispatchRequestId,
            "Dispatch interrupted before completion",
          )
          .catch(() => undefined);
        await this.repo
          .markWorkItemFailed({
            workItemId: item.id,
            code: "dispatch_interrupted",
            message: "Dispatch interrupted before completion",
          })
          .catch(() => undefined);
        await this.audit.recordBestEffort({
          actor: this.jiraActor(item.siteKey),
          runId: item.runId,
          action: "jira_dispatch_failed",
          target: item.issueKey,
          result: "failure",
          correlationId: item.id,
          details: {
            siteKey: item.siteKey,
            issueId: item.issueId,
            issueKey: item.issueKey,
            workItemId: item.id,
            code: "dispatch_interrupted",
          },
        });
        this.metrics.inc("jira_dispatch_failures_total");
      }
    }
  }

  private async reconcile(nowIso: string): Promise<void> {
    const siteKey = this.jira.site.key;
    let activeChecked = 0;
    let withdrawals = 0;
    let receiptsCreated = 0;
    const activeIssues = await this.repo
      .listActiveWorkItemIssues(this.jira.reconcileLimit)
      .catch(() => [] as Array<{ siteKey: string; issueId: string }>);
    for (const entry of activeIssues) {
      if (entry.siteKey !== siteKey) continue;
      activeChecked += 1;
      const active = await this.repo
        .findActiveWorkItemByIssue(entry.siteKey, entry.issueId)
        .catch(() => null);
      if (active === null) continue;
      if (active.state === "dispatched" && active.withdrawnAfterDispatchAt !== null) continue;
      let issue: JiraIssue;
      try {
        issue = await this.client.getIssue(entry.issueId);
      } catch {
        this.metrics.inc("jira_reconcile_failures_total");
        continue;
      }
      if (
        issue.id !== entry.issueId ||
        !issueSelfMatchesSite(issue, this.jira.site.baseUrl) ||
        statusMatchesConfiguredReady(issue.fields?.status, this.jira) ||
        this.statusMatchesSyncTarget(issue.fields?.status, active.projectKey)
      ) {
        continue;
      }
      const result = await this.withdrawActiveWorkItem(
        siteKey,
        entry.issueId,
        `reconcile:${nowIso}`,
        active.issueKey,
      ).catch(() => null);
      if (result !== null && result.action !== "already_terminal") {
        withdrawals += 1;
        if (result.action === "recorded_after_dispatch" && result.newlyRecorded) {
          await this.audit.recordBestEffort({
            actor: this.jiraActor(siteKey),
            runId: result.runId,
            action: "jira_ready_withdrawn_after_dispatch",
            target: active.issueKey,
            result: "success",
            correlationId: `reconcile:${nowIso}`,
            details: {
              siteKey,
              issueId: active.issueId,
              issueKey: active.issueKey,
              workItemId: active.id,
              runId: result.runId,
              note: "External Ready withdrawal observed by reconciliation; live run is not automatically cancelled",
            },
          });
          this.metrics.inc("jira_ready_withdrawals_after_dispatch_total");
        }
      }
    }
    const projectKeys = this.jira.projectMappings.map((mapping) => mapping.projectKey);
    let readyIssues: Array<{ id: string; key: string; updated: string | null }> = [];
    try {
      readyIssues = await this.client.searchReadyIssues({
        projectKeys,
        readyStatusName: this.jira.readyStatus.name,
        limit: this.jira.reconcileLimit,
      });
    } catch {
      this.metrics.inc("jira_reconcile_failures_total");
      this.metrics.inc("jira_reconcile_runs_total");
      return;
    }
    this.metrics.inc("jira_reconcile_runs_total");
    this.metrics.inc("jira_reconcile_ready_issues_total", readyIssues.length);
    for (const searchIssue of readyIssues.slice(0, this.jira.reconcileLimit)) {
      if (receiptsCreated >= this.jira.reconcileLimit) break;
      const active = await this.repo
        .findActiveWorkItemByIssue(siteKey, searchIssue.id)
        .catch(() => null);
      if (active !== null) continue;
      const latest = await this.repo
        .findLatestWorkItemByIssue(siteKey, searchIssue.id)
        .catch(() => null);
      const latestTime = latest ? Date.parse(latest.issueRevision) : Number.NaN;
      const searchTime = searchIssue.updated ? Date.parse(searchIssue.updated) : Number.NaN;
      if (
        latest !== null &&
        Number.isFinite(latestTime) &&
        Number.isFinite(searchTime) &&
        !(searchTime > latestTime)
      ) {
        continue;
      }
      let issue: JiraIssue;
      try {
        issue = await this.client.getIssue(searchIssue.id);
      } catch {
        this.metrics.inc("jira_reconcile_failures_total");
        continue;
      }
      if (
        issue.id !== searchIssue.id ||
        typeof issue.key !== "string" ||
        !issueSelfMatchesSite(issue, this.jira.site.baseUrl) ||
        !statusMatchesConfiguredReady(issue.fields?.status, this.jira)
      ) {
        continue;
      }
      const transition = findLatestReadyTransition(issue, this.jira);
      if (transition === null) continue;
      if (latest !== null && latest.readyTransitionId === transition.transitionId) continue;
      const issueRevision = typeof issue.fields?.updated === "string" ? issue.fields.updated.trim() : "";
      if (issueRevision.length === 0 || !Number.isFinite(Date.parse(issueRevision))) continue;
      if (
        latest !== null &&
        Number.isFinite(Date.parse(latest.issueRevision)) &&
        !(Date.parse(issueRevision) > Date.parse(latest.issueRevision))
      ) {
        continue;
      }
      const deliveryId = `reconcile:${issue.id}:${transition.transitionId}`.slice(0, 200);
      try {
        const inserted = await this.repo.insertReceipt({
          id: randomUUID(),
          siteKey,
          deliveryId,
          source: "reconcile",
          webhookEvent: "jira:reconcile",
          transitionKind: "enter_ready",
          issueId: issue.id,
          issueKey: issue.key,
          projectKey: issue.fields?.project?.key ?? null,
          transitionId: transition.transitionId,
          issueRevision,
          state: "received",
          payloadHash: null,
          metadata: {
            actorAccountId: transition.authorAccountId,
            actorLogin: transition.authorLogin,
            actorEmail: transition.authorEmail,
            source: "reconcile",
          },
        });
        if (inserted.inserted) {
          receiptsCreated += 1;
          this.metrics.inc("jira_reconcile_receipts_created_total");
          await this.audit.recordBestEffort({
            actor: this.jiraActor(siteKey),
            action: "jira_reconcile_discovered",
            target: issue.key,
            result: "success",
            correlationId: deliveryId,
            details: {
              siteKey,
              issueId: issue.id,
              issueKey: issue.key,
              projectKey: issue.fields?.project?.key ?? null,
              transitionId: transition.transitionId,
            },
          });
        }
      } catch {
        this.metrics.inc("jira_reconcile_failures_total");
      }
    }
    await this.audit.recordBestEffort({
      actor: this.jiraActor(siteKey),
      action: "jira_reconcile",
      target: "jira",
      result: "success",
      details: {
        siteKey,
        activeChecked,
        withdrawals,
        receiptsCreated,
        readyIssues: readyIssues.length,
      },
    });
  }
}
