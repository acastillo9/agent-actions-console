import {
  WORKFLOW_LIMITS,
  type WorkflowTask,
} from "@agent-actions-console/protocol";

export interface ParsedPlan {
  tasks: WorkflowTask[];
  malformedCheckboxLines: number;
  totalLines: number;
  truncated: boolean;
}

const HEADING_TASK_RE = /^#{1,6}\s+Task\s+(\d+)\b.*$/i;
const CHECKBOX_RE = /^\s*[-*]\s+\[([ xX])\]\s+(.+?)\s*$/;
const CHECKBOX_LIKE_RE = /^\s*[-*]\s+\[[^\]]*\]/;

/**
 * Parses only stable Markdown plan checkbox constructs. Raw content remains
 * available in the artifact snapshot; malformed/ambiguous lines are counted
 * rather than guessed.
 */
export function parsePlanMarkdown(
  content: string,
  artifactPath: string,
  options: { maxTasks?: number } = {},
): ParsedPlan {
  const maxTasks = options.maxTasks ?? WORKFLOW_LIMITS.maxTasksPerPlan;
  const lines = content.split(/\r?\n/);
  const tasks: WorkflowTask[] = [];
  let malformedCheckboxLines = 0;
  let taskNumber: number | undefined;
  let truncated = false;

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    const lineNumber = index + 1;
    const heading = HEADING_TASK_RE.exec(line);
    if (heading?.[1] !== undefined) {
      const parsed = Number(heading[1]);
      if (Number.isInteger(parsed) && parsed >= 0 && parsed <= 100_000) {
        taskNumber = parsed;
      }
      continue;
    }
    const checkbox = CHECKBOX_RE.exec(line);
    if (checkbox) {
      const mark = checkbox[1] ?? " ";
      const title = (checkbox[2] ?? "").trim();
      if (title.length === 0) {
        malformedCheckboxLines += 1;
        continue;
      }
      if (tasks.length >= maxTasks) {
        truncated = true;
        continue;
      }
      const checked = mark === "x" || mark === "X";
      const lineClash = `${artifactPath}:L${lineNumber}`;
      tasks.push({
        id: lineClash,
        ...(taskNumber !== undefined ? { taskNumber } : {}),
        title: title.slice(0, WORKFLOW_LIMITS.maxSummaryChars),
        status: checked ? "completed" : "pending",
        source: "inferred",
        artifactPath,
        line: lineNumber,
        checked,
        evidence: line.trim().slice(0, WORKFLOW_LIMITS.maxEvidenceChars),
      });
      continue;
    }
    if (CHECKBOX_LIKE_RE.test(line)) {
      malformedCheckboxLines += 1;
    }
  }

  return { tasks, malformedCheckboxLines, totalLines: lines.length, truncated };
}
