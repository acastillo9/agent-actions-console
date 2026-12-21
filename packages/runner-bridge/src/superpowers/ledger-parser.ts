import { WORKFLOW_LIMITS } from "@agent-actions-console/protocol";

export const LEDGER_HEADER_PREFIX = "# SDD ledger — plan:";
export const LEDGER_ALTERNATE_HEADER_PREFIX = "# SDD ledger - plan:";

export type LedgerEntry =
  | {
      type: "identity";
      line: number;
      planPath: string;
      raw: string;
    }
  | {
      type: "complete";
      line: number;
      taskNumber: number;
      commits: string | null;
      tests: string | null;
      raw: string;
    }
  | {
      type: "ruling";
      line: number;
      scope: "task" | "final";
      taskNumber: number | null;
      summary: string;
      raw: string;
    }
  | {
      type: "parked";
      line: number;
      taskNumber: number;
      summary: string;
      raw: string;
    }
  | {
      type: "deferred";
      line: number;
      scope: "task" | "final";
      taskNumber: number | null;
      summary: string;
      raw: string;
    };

export interface ParsedLedger {
  planPath: string | null;
  entries: LedgerEntry[];
  malformedLines: number;
  totalLines: number;
  truncated: boolean;
}

const COMPLETE_RE = /^Task\s+(\d+):\s+complete\b(.*)$/;
const TASK_RULING_RE = /^Task\s+(\d+):\s+Ruling:\s*(.+)$/;
const FINAL_RULING_RE = /^Final:\s+Ruling:\s*(.+)$/;
const PARKED_RE = /^Task\s+(\d+):\s+parked\s+[—-]\s*(.+)$/;
const DEFERRED_RE = /^(?:Task\s+(\d+):\s+|Final:\s+)minor\s+\(deferred\):\s*(.+)$/i;
const LEDGER_LIKE_RE = /^(?:Task\s+\d+:|Final:)/;

function bounded(value: string, max: number): string {
  return value.trim().slice(0, max);
}

function parseCompleteDetails(rest: string): { commits: string | null; tests: string | null } {
  const commitsMatch = /commits\s+([^,)]+)/i.exec(rest);
  const testsMatch = /tests:\s*(.+?)(?:\)\s*$|$)/i.exec(rest);
  return {
    commits: commitsMatch?.[1] !== undefined ? bounded(commitsMatch[1], 200) : null,
    tests: testsMatch?.[1] !== undefined ? bounded(testsMatch[1], 800) : null,
  };
}

/**
 * Parses stable Superpowers SDD ledger constructs. The raw artifact content
 * stays intact in the artifact snapshot; unrecognized `Task`/`Final` rows are
 * counted as malformed rather than guessed.
 */
export function parseLedgerMarkdown(
  content: string,
  options: { maxEntries?: number } = {},
): ParsedLedger {
  const maxEntries = options.maxEntries ?? 500;
  const lines = content.split(/\r?\n/);
  const entries: LedgerEntry[] = [];
  let planPath: string | null = null;
  let malformedLines = 0;
  let truncated = false;

  const push = (entry: LedgerEntry): void => {
    if (entries.length >= maxEntries) {
      truncated = true;
      return;
    }
    entries.push(entry);
  };

  for (let index = 0; index < lines.length; index += 1) {
    const raw = lines[index] ?? "";
    const trimmed = raw.trim();
    if (trimmed.length === 0) continue;
    const line = index + 1;

    if (trimmed.startsWith(LEDGER_HEADER_PREFIX) || trimmed.startsWith(LEDGER_ALTERNATE_HEADER_PREFIX)) {
      const prefix = trimmed.startsWith(LEDGER_HEADER_PREFIX)
        ? LEDGER_HEADER_PREFIX
        : LEDGER_ALTERNATE_HEADER_PREFIX;
      const value = bounded(trimmed.slice(prefix.length), 512);
      if (value.length > 0) {
        if (planPath === null) planPath = value;
        push({ type: "identity", line, planPath: value, raw: trimmed.slice(0, WORKFLOW_LIMITS.maxEvidenceChars) });
      } else {
        malformedLines += 1;
      }
      continue;
    }

    const complete = COMPLETE_RE.exec(trimmed);
    if (complete) {
      const taskNumber = Number(complete[1]);
      if (!Number.isInteger(taskNumber) || taskNumber < 0) {
        malformedLines += 1;
        continue;
      }
      const { commits, tests } = parseCompleteDetails(complete[2] ?? "");
      push({
        type: "complete",
        line,
        taskNumber,
        commits,
        tests,
        raw: trimmed.slice(0, WORKFLOW_LIMITS.maxEvidenceChars),
      });
      continue;
    }

    const taskRuling = TASK_RULING_RE.exec(trimmed);
    if (taskRuling) {
      const taskNumber = Number(taskRuling[1]);
      const summary = bounded(taskRuling[2] ?? "", WORKFLOW_LIMITS.maxSummaryChars);
      if (!Number.isInteger(taskNumber) || summary.length === 0) {
        malformedLines += 1;
        continue;
      }
      push({
        type: "ruling",
        line,
        scope: "task",
        taskNumber,
        summary,
        raw: trimmed.slice(0, WORKFLOW_LIMITS.maxEvidenceChars),
      });
      continue;
    }

    const finalRuling = FINAL_RULING_RE.exec(trimmed);
    if (finalRuling) {
      const summary = bounded(finalRuling[1] ?? "", WORKFLOW_LIMITS.maxSummaryChars);
      if (summary.length === 0) {
        malformedLines += 1;
        continue;
      }
      push({
        type: "ruling",
        line,
        scope: "final",
        taskNumber: null,
        summary,
        raw: trimmed.slice(0, WORKFLOW_LIMITS.maxEvidenceChars),
      });
      continue;
    }

    const parked = PARKED_RE.exec(trimmed);
    if (parked) {
      const taskNumber = Number(parked[1]);
      const summary = bounded(parked[2] ?? "", WORKFLOW_LIMITS.maxSummaryChars);
      if (!Number.isInteger(taskNumber) || summary.length === 0) {
        malformedLines += 1;
        continue;
      }
      push({
        type: "parked",
        line,
        taskNumber,
        summary,
        raw: trimmed.slice(0, WORKFLOW_LIMITS.maxEvidenceChars),
      });
      continue;
    }

    const deferred = DEFERRED_RE.exec(trimmed);
    if (deferred) {
      const summary = bounded(deferred[2] ?? "", WORKFLOW_LIMITS.maxSummaryChars);
      if (summary.length === 0) {
        malformedLines += 1;
        continue;
      }
      const taskNumber = deferred[1] !== undefined ? Number(deferred[1]) : null;
      if (taskNumber !== null && (!Number.isInteger(taskNumber) || taskNumber < 0)) {
        malformedLines += 1;
        continue;
      }
      const scope = deferred[1] !== undefined ? "task" : "final";
      push({
        type: "deferred",
        line,
        scope,
        taskNumber,
        summary,
        raw: trimmed.slice(0, WORKFLOW_LIMITS.maxEvidenceChars),
      });
      continue;
    }

    if (LEDGER_LIKE_RE.test(trimmed)) {
      malformedLines += 1;
    }
  }

  return { planPath, entries, malformedLines, totalLines: lines.length, truncated };
}
