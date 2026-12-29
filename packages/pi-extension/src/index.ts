import type { PiExtensionApi } from "./types.ts";
import {
  createApprovalState,
  registerApprovalTool,
  registerToolCallGuard,
} from "./approvals.ts";
import {
  COMPANION_INSTRUCTIONS_MARKER,
  registerCompanionContext,
} from "./context.ts";
import { registerReportingTools } from "./reporting.ts";

export const COMPANION_TOOL_NAMES = [
  "report_superpowers_phase",
  "request_superpowers_approval",
  "report_verification",
  "todo_write",
] as const;

export { COMPANION_INSTRUCTIONS_MARKER, COMPANION_INSTRUCTIONS } from "./context.ts";
export {
  createApprovalState,
  evaluateToolCallSafety,
  parseFinishPublishPolicy,
  parseFinishPublishEnabled,
  finishChoiceIsPushPr,
} from "./approvals.ts";
export { parseApprovalArgs, executeApprovalTool } from "./approvals.ts";
export {
  parsePhaseReportArgs,
  parseTodoWriteArgs,
  parseVerificationReportArgs,
} from "./reporting.ts";
export { applyCompanionContext } from "./context.ts";
export {
  isSafeRepoRelativePath,
  validateRepoRelativePath,
  normalizeApprovalChoices,
} from "./validation.ts";

/**
 * Companion Pi extension for Superpowers dashboard reporting, structured
 * approvals, honest verification reports, and finish-action safety guards.
 * Loads alongside the pinned Superpowers extension without modifying it.
 */
export default function superpowersDashboardCompanionExtension(pi: PiExtensionApi): void {
  const approvalState = createApprovalState();
  registerReportingTools(pi);
  registerApprovalTool(pi, approvalState);
  registerCompanionContext(pi);
  registerToolCallGuard(pi, approvalState);
  pi.registerCommand("superpowers-companion-status", {
    description: "Report companion dashboard extension status (RPC UI diagnostics)",
    handler: async (_args, ctx) => {
      ctx.ui.notify(
        JSON.stringify({
          extension: "superpowers-dashboard-companion",
          marker: COMPANION_INSTRUCTIONS_MARKER,
          tools: [...COMPANION_TOOL_NAMES],
          mode: ctx.mode,
          hasUI: ctx.hasUI,
        }),
        "info",
      );
    },
  });
}
