import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import type { JiraConfig } from "../config.js";
import type { JiraTransitionKind } from "@agent-actions-console/protocol";

export interface JiraWebhookSignatureResult {
  valid: boolean;
  reason?: "missing" | "malformed" | "algorithm" | "mismatch";
}

export function verifyJiraWebhookSignature(
  rawBody: Buffer,
  header: string | string[] | undefined,
  secret: string,
): JiraWebhookSignatureResult {
  if (header === undefined) return { valid: false, reason: "missing" };
  if (Array.isArray(header)) return { valid: false, reason: "malformed" };
  if (header.length > 200) return { valid: false, reason: "malformed" };
  const match = /^sha256=([0-9a-fA-F]{64})$/.exec(header.trim());
  if (!match) {
    if (header.startsWith("sha256=")) return { valid: false, reason: "malformed" };
    if (/^[A-Za-z0-9-]+=/.test(header)) return { valid: false, reason: "algorithm" };
    return { valid: false, reason: "malformed" };
  }
  const expected = createHmac("sha256", secret).update(rawBody).digest();
  let provided: Buffer;
  try {
    provided = Buffer.from(match[1] ?? "", "hex");
  } catch {
    return { valid: false, reason: "malformed" };
  }
  if (provided.length !== expected.length) return { valid: false, reason: "mismatch" };
  return timingSafeEqual(expected, provided)
    ? { valid: true }
    : { valid: false, reason: "mismatch" };
}

export function validateJiraDeliveryId(
  header: string | string[] | undefined,
): string | null {
  if (header === undefined || Array.isArray(header)) return null;
  const value = header.trim();
  if (!/^[A-Za-z0-9._:-]{1,200}$/.test(value)) return null;
  return value;
}

function nullishToUndefined<T extends z.ZodTypeAny>(schema: T) {
  return schema
    .nullish()
    .transform((value): z.output<T> | undefined => (value === null ? undefined : (value as z.output<T> | undefined)));
}

const statusRefSchema = z
  .object({
    id: nullishToUndefined(z.union([z.string().max(64), z.number()])),
    name: nullishToUndefined(z.string().min(1).max(100)),
  })
  .passthrough();

const projectRefSchema = z
  .object({
    id: nullishToUndefined(z.union([z.string().max(64), z.number()])),
    key: nullishToUndefined(z.string().min(1).max(100)),
    name: nullishToUndefined(z.string().max(200)),
    self: nullishToUndefined(z.string().max(2_048)),
  })
  .passthrough();

const issueTypeSchema = z
  .object({
    id: nullishToUndefined(z.union([z.string().max(64), z.number()])),
    name: nullishToUndefined(z.string().max(100)),
  })
  .passthrough();

const changelogItemSchema = z
  .object({
    field: nullishToUndefined(z.string().max(100)),
    fieldtype: nullishToUndefined(z.string().max(100)),
    from: nullishToUndefined(z.union([z.string().max(200), z.number()])),
    fromString: nullishToUndefined(z.string().max(20_000)),
    to: nullishToUndefined(z.union([z.string().max(200), z.number()])),
    toString: nullishToUndefined(z.string().max(20_000)),
  })
  .passthrough();

const jiraWebhookPayloadSchema = z
  .object({
    webhookEvent: z.string().min(1).max(100),
    timestamp: nullishToUndefined(z.number().int().nonnegative()),
    user: nullishToUndefined(
      z
        .object({
          accountId: nullishToUndefined(z.string().max(128)),
          name: nullishToUndefined(z.string().max(200)),
          displayName: nullishToUndefined(z.string().max(200)),
          emailAddress: nullishToUndefined(z.string().max(320)),
        })
        .passthrough(),
    ),
    issue: nullishToUndefined(
      z
        .object({
          id: z.string().min(1).max(100),
          key: z.string().min(1).max(100),
          self: nullishToUndefined(z.string().max(2_048)),
          fields: nullishToUndefined(
            z
              .object({
                status: nullishToUndefined(statusRefSchema),
                project: nullishToUndefined(projectRefSchema),
                issuetype: nullishToUndefined(issueTypeSchema),
                updated: nullishToUndefined(z.string().max(64)),
              })
              .passthrough(),
          ),
        })
        .passthrough(),
    ),
    changelog: nullishToUndefined(
      z
        .object({
          id: nullishToUndefined(z.string().max(200)),
          items: nullishToUndefined(z.array(changelogItemSchema).max(500)),
        })
        .passthrough(),
    ),
  })
  .passthrough();

export interface JiraWebhookActor {
  accountId: string | null;
  login: string | null;
  emailAddress: string | null;
}

export interface ParsedJiraWebhookEvent {
  webhookEvent: string;
  deliveryId: string;
  transitionKind: JiraTransitionKind;
  issueId: string | null;
  issueKey: string | null;
  projectKey: string | null;
  transitionId: string | null;
  issueRevision: string | null;
  actor: JiraWebhookActor;
  payloadHash: string;
  webhookIssueStatusPresent: boolean;
  webhookIssueStatusMatchesReady: boolean;
  webhookTransitionTimestamp: string | null;
}

export interface JiraWebhookParseFailure {
  ok: false;
  status: number;
  code: "INVALID_JSON" | "INVALID_JIRA_PAYLOAD" | "SITE_MISMATCH";
}

function idString(value: string | number | undefined): string | undefined {
  if (value === undefined) return undefined;
  return String(value);
}

function statusMatchesReady(
  status: { id?: string | number; name?: string } | undefined,
  config: JiraConfig,
): boolean {
  if (status === undefined) return false;
  const id = idString(status.id);
  const name = status.name;
  if (id !== undefined && config.readyStatus.id !== undefined && id !== config.readyStatus.id) {
    return false;
  }
  if (name !== undefined) {
    return name === config.readyStatus.name;
  }
  if (id !== undefined) {
    return config.readyStatus.id !== undefined && id === config.readyStatus.id;
  }
  return false;
}

export function statusMatchesConfiguredReady(
  status: { id?: string; name?: string } | undefined,
  config: JiraConfig,
): boolean {
  return statusMatchesReady(status, config);
}

export function statusMatchesConfiguredSyncTarget(
  status: { id?: string | number; name?: string } | undefined,
  config: JiraConfig,
  projectKey?: string | null,
): boolean {
  if (status === undefined) return false;
  const statusId = idString(status.id);
  const targets = [...Object.values(config.syncTargets)];
  for (const mapping of config.projectMappings) {
    if (projectKey !== undefined && projectKey !== null && mapping.projectKey !== projectKey) {
      continue;
    }
    if (mapping.syncTargets !== undefined) {
      targets.push(...Object.values(mapping.syncTargets));
    }
  }
  return targets.some((target) => {
    if (target === undefined) return false;
    if (target.statusId !== undefined && statusId !== undefined) {
      return statusId === target.statusId;
    }
    return typeof status.name === "string" && status.name === target.statusName;
  });
}

function urlWithinSite(value: string, siteBaseUrl: string): boolean {
  try {
    const url = new URL(value);
    const base = new URL(siteBaseUrl);
    if (url.origin !== base.origin) return false;
    if (base.pathname === "/" || base.pathname === "") return true;
    return url.pathname.startsWith(base.pathname.replace(/\/$/, "/"));
  } catch {
    return false;
  }
}

export function parseJiraWebhook(
  rawBody: Buffer,
  deliveryId: string,
  config: JiraConfig,
): { ok: true; event: ParsedJiraWebhookEvent } | JiraWebhookParseFailure {
  const payloadHash = createHash("sha256").update(rawBody).digest("hex");
  let json: unknown;
  try {
    json = JSON.parse(rawBody.toString("utf8"));
  } catch {
    return { ok: false, status: 400, code: "INVALID_JSON" };
  }
  const parsed = jiraWebhookPayloadSchema.safeParse(json);
  if (!parsed.success) {
    return { ok: false, status: 400, code: "INVALID_JIRA_PAYLOAD" };
  }
  const payload = parsed.data;
  const actorRecord = payload.user;
  const actor: JiraWebhookActor = {
    accountId: actorRecord?.accountId ?? actorRecord?.name ?? null,
    login: actorRecord?.displayName ?? actorRecord?.name ?? actorRecord?.accountId ?? null,
    emailAddress: actorRecord?.emailAddress ?? null,
  };
  if (payload.webhookEvent !== "jira:issue_updated") {
    return {
      ok: true,
      event: {
        webhookEvent: payload.webhookEvent,
        deliveryId,
        transitionKind: "ignored",
        issueId: payload.issue?.id ?? null,
        issueKey: payload.issue?.key ?? null,
        projectKey: payload.issue?.fields?.project?.key ?? null,
        transitionId: null,
        issueRevision: payload.issue?.fields?.updated ?? null,
        actor,
        payloadHash,
        webhookIssueStatusPresent: payload.issue?.fields?.status !== undefined,
        webhookIssueStatusMatchesReady: statusMatchesReady(
          payload.issue?.fields?.status,
          config,
        ),
        webhookTransitionTimestamp: null,
      },
    };
  }
  if (payload.issue === undefined) {
    return { ok: false, status: 400, code: "INVALID_JIRA_PAYLOAD" };
  }
  const issue = payload.issue;
  const fields = issue.fields;
  if (issue.self !== undefined && !urlWithinSite(issue.self, config.site.baseUrl)) {
    return { ok: false, status: 422, code: "SITE_MISMATCH" };
  }
  if (
    fields?.project?.self !== undefined &&
    !urlWithinSite(fields.project.self, config.site.baseUrl)
  ) {
    return { ok: false, status: 422, code: "SITE_MISMATCH" };
  }
  const statusItem = (payload.changelog?.items ?? []).find(
    (item) => item.field === "status",
  );
  let transitionKind: JiraTransitionKind = "ignored";
  if (statusItem !== undefined) {
    const from = { id: statusItem.from, name: statusItem.fromString };
    const to = { id: statusItem.to, name: statusItem.toString };
    const projectKey = fields?.project?.key ?? null;
    const fromReady = statusMatchesReady(from, config);
    const toReady = statusMatchesReady(to, config);
    const fromSync = statusMatchesConfiguredSyncTarget(from, config, projectKey);
    const toSync = statusMatchesConfiguredSyncTarget(to, config, projectKey);
    if (toReady && !fromReady) transitionKind = "enter_ready";
    else if ((fromReady || fromSync) && !toReady && !toSync) transitionKind = "leave_ready";
  }
  const explicitTransitionId = payload.changelog?.id?.trim();
  const transitionId =
    transitionKind === "ignored"
      ? null
      : explicitTransitionId && explicitTransitionId.length > 0
        ? explicitTransitionId.slice(0, 200)
        : createHash("sha256")
            .update(
              JSON.stringify({
                issueId: issue.id,
                updated: fields?.updated ?? null,
                statusItem: statusItem ?? null,
              }),
            )
            .digest("hex");
  return {
    ok: true,
    event: {
      webhookEvent: payload.webhookEvent,
      deliveryId,
      transitionKind,
      issueId: issue.id,
      issueKey: issue.key,
      projectKey: fields?.project?.key ?? null,
      transitionId,
      issueRevision: fields?.updated ?? null,
      actor,
      payloadHash,
      webhookIssueStatusPresent: fields?.status !== undefined,
      webhookIssueStatusMatchesReady: statusMatchesReady(fields?.status, config),
      webhookTransitionTimestamp:
        payload.timestamp !== undefined
          ? new Date(payload.timestamp).toISOString()
          : null,
    },
  };
}
