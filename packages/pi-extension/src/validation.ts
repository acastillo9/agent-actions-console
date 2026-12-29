import { lstatSync, realpathSync } from "node:fs";
import { join, resolve, sep } from "node:path";

export const EVIDENCE_SOURCES = ["reported", "observed", "inferred", "unknown"] as const;
export type EvidenceSource = (typeof EVIDENCE_SOURCES)[number];

export const WORKFLOW_PHASES = [
  "brainstorming",
  "design_review",
  "planning",
  "plan_review",
  "execution",
  "review",
  "finishing",
  "complete",
  "blocked",
  "unknown",
] as const;
export type WorkflowPhase = (typeof WORKFLOW_PHASES)[number];

export const WORKFLOW_PHASE_STATUSES = [
  "pending",
  "active",
  "waiting_for_approval",
  "completed",
  "blocked",
  "unknown",
] as const;
export type WorkflowPhaseStatus = (typeof WORKFLOW_PHASE_STATUSES)[number];

export const APPROVAL_KINDS = ["design", "plan", "finish", "security_sensitive"] as const;
export type ApprovalKind = (typeof APPROVAL_KINDS)[number];

export const APPROVAL_OUTCOMES = [
  "pending",
  "approved",
  "declined",
  "answered",
  "cancelled",
  "expired",
  "error",
  "unknown",
] as const;
export type ApprovalOutcome = (typeof APPROVAL_OUTCOMES)[number];

export const APPROVAL_DIALOG_METHODS = ["select", "confirm", "input", "editor"] as const;
export type ApprovalDialogMethod = (typeof APPROVAL_DIALOG_METHODS)[number];

export const VERIFICATION_OUTCOMES = ["passed", "failed", "unknown"] as const;
export type VerificationOutcome = (typeof VERIFICATION_OUTCOMES)[number];

export const TASK_STATUSES = [
  "pending",
  "in_progress",
  "completed",
  "parked",
  "deferred",
  "unknown",
] as const;
export type WorkflowTaskStatus = (typeof TASK_STATUSES)[number];

export const LIMITS = {
  maxSummaryChars: 1_200,
  maxEvidenceChars: 1_200,
  maxCommandChars: 500,
  maxSuiteChars: 200,
  maxChoiceChars: 120,
  maxChoices: 8,
  maxPathChars: 512,
  maxReasonChars: 500,
  maxTasks: 100,
  maxTaskIdChars: 128,
} as const;

export class ArgumentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ArgumentError";
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function rejectUnknownKeys(value: Record<string, unknown>, allowed: string[]): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) throw new ArgumentError(`Unknown argument: ${key}`);
  }
}

export function requireEnum<T extends string>(
  name: string,
  value: unknown,
  allowed: readonly T[],
): T {
  if (typeof value !== "string" || !(allowed as readonly string[]).includes(value)) {
    throw new ArgumentError(`${name} must be one of: ${allowed.join(", ")}`);
  }
  return value as T;
}

export function optionalBoundedString(
  name: string,
  value: unknown,
  maxChars: number,
  options: { allowEmpty?: boolean; trim?: boolean } = {},
): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new ArgumentError(`${name} must be a string`);
  const normalized = options.trim === true ? value.trim() : value;
  if ((options.allowEmpty !== true && normalized.trim().length === 0) || normalized.length > maxChars) {
    throw new ArgumentError(
      `${name} must be ${options.allowEmpty === true ? "at most" : "1-${maxChars} characters, non-empty and"} ${maxChars} characters`,
    );
  }
  if (/[\0\r]/.test(normalized)) throw new ArgumentError(`${name} contains control characters`);
  return normalized;
}

export function requireBoundedString(
  name: string,
  value: unknown,
  maxChars: number,
  options: { allowEmpty?: boolean; trim?: boolean } = {},
): string {
  const result = optionalBoundedString(name, value, maxChars, options);
  if (result === undefined) throw new ArgumentError(`${name} is required`);
  return result;
}

export function isSafeRepoRelativePath(value: string): boolean {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > LIMITS.maxPathChars ||
    value.includes("\\") ||
    value.includes("\0") ||
    value.startsWith("/") ||
    /^[A-Za-z]:/.test(value)
  ) {
    return false;
  }
  return !value
    .split("/")
    .some((segment) => segment.length === 0 || segment === "." || segment === "..");
}

/**
 * Rejects traversal, absolute paths, backslashes, NUL, and symlink escapes.
 * Only lexically safe repo-relative paths inside cwd are accepted.
 */
export function validateRepoRelativePath(
  name: string,
  value: unknown,
  cwd: string,
  options: { mustExist?: boolean } = {},
): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !isSafeRepoRelativePath(value)) {
    throw new ArgumentError(`${name} must be a safe repo-relative path`);
  }
  const root = resolve(cwd);
  const target = resolve(root, ...value.split("/"));
  if (target !== root && !target.startsWith(`${root}${sep}`)) {
    throw new ArgumentError(`${name} escapes the repository`);
  }
  let current = root;
  for (const segment of value.split("/")) {
    current = join(current, segment);
    let stats;
    try {
      stats = lstatSync(current);
    } catch {
      break;
    }
    if (stats.isSymbolicLink()) {
      throw new ArgumentError(`${name} must not traverse symbolic links`);
    }
  }
  try {
    const rootReal = realpathSync(root);
    const targetReal = realpathSync(target);
    if (targetReal !== rootReal && !targetReal.startsWith(`${rootReal}${sep}`)) {
      throw new ArgumentError(`${name} resolves outside the repository`);
    }
  } catch (error) {
    if (error instanceof ArgumentError) throw error;
    if (options.mustExist === true) {
      throw new ArgumentError(`${name} does not exist`);
    }
  }
  return value;
}

export function parseHttpsUrl(name: string, value: unknown, maxChars = 1_024): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.length === 0 || value.length > maxChars) {
    throw new ArgumentError(`${name} must be an https URL`);
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new ArgumentError(`${name} must be an https URL`);
  }
  if (parsed.protocol !== "https:") {
    throw new ArgumentError(`${name} must use https://`);
  }
  return value;
}

export function parseTimeoutMs(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 600_000) {
    throw new ArgumentError("timeoutMs must be an integer between 0 and 600000");
  }
  return value;
}

export interface NormalizedApprovalChoice {
  label: string;
  approved: boolean;
}

export function normalizeApprovalChoices(value: unknown): NormalizedApprovalChoice[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length === 0 || value.length > LIMITS.maxChoices) {
    throw new ArgumentError(`choices must contain 1-${LIMITS.maxChoices} entries`);
  }
  const seen = new Set<string>();
  const choices: NormalizedApprovalChoice[] = [];
  for (const item of value) {
    if (!isRecord(item)) throw new ArgumentError("Each choice must be an object with a label");
    rejectUnknownKeys(item, ["label", "approved"]);
    const label = requireBoundedString("choice.label", item.label, LIMITS.maxChoiceChars, {
      trim: true,
    });
    if (seen.has(label)) throw new ArgumentError("choice labels must be unique");
    seen.add(label);
    if (item.approved !== undefined && typeof item.approved !== "boolean") {
      throw new ArgumentError("choice.approved must be a boolean");
    }
    choices.push({ label, approved: item.approved === true });
  }
  return choices;
}
