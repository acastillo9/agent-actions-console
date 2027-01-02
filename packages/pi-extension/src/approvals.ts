import type {
  PiDialogMethod,
  PiDialogOptions,
  PiExtensionApi,
  PiExtensionContext,
  PiToolResult,
} from "./types.ts";
import { textResult } from "./reporting.ts";
import {
  APPROVAL_DIALOG_METHODS,
  APPROVAL_KINDS,
  ArgumentError,
  LIMITS,
  isRecord,
  normalizeApprovalChoices,
  parseTimeoutMs,
  rejectUnknownKeys,
  requireBoundedString,
  requireEnum,
  validateRepoRelativePath,
  type ApprovalKind,
  type ApprovalOutcome,
  type NormalizedApprovalChoice,
} from "./validation.ts";

export type FinishPublishPolicy = "hosted" | "local_enabled" | "local_disabled";

export interface ApprovalState {
  factorySupervised: boolean;
  prFollowup: boolean;
  finishApproved: boolean;
  finishSelection: string | null;
  finishPushPrApproved: boolean;
  publicationPolicy: FinishPublishPolicy;
  finishPublishEnabled: boolean;
}

export function parseFinishPublishPolicy(env: NodeJS.ProcessEnv = process.env): FinishPublishPolicy {
  const raw = env.RUN_FINISH_PUBLISH_POLICY;
  if (raw === "hosted" || raw === "local_enabled" || raw === "local_disabled") return raw;
  return "local_disabled";
}

export function parseFinishPublishEnabled(
  policy: FinishPublishPolicy,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (env.RUN_FINISH_PUBLISH_ENABLED === "true") return true;
  if (env.RUN_FINISH_PUBLISH_ENABLED === "false") return false;
  return policy === "local_enabled";
}

export function createApprovalState(env: NodeJS.ProcessEnv = process.env): ApprovalState {
  const publicationPolicy = parseFinishPublishPolicy(env);
  return {
    prFollowup: env.RUN_SUPERVISION_POLICY === "factory_pr_followup_v1",
    factorySupervised: env.RUN_SUPERVISION_POLICY === "factory_v1" ||
      env.RUN_SUPERVISION_POLICY === "factory_pr_followup_v1",
    finishApproved: false,
    finishSelection: null,
    finishPushPrApproved: false,
    publicationPolicy,
    finishPublishEnabled: parseFinishPublishEnabled(publicationPolicy, env),
  };
}

export function finishChoiceIsPushPr(choice: string | null): boolean {
  if (choice === null) return false;
  if (/keep|as[- ]is|no push|branch only/i.test(choice)) return false;
  if (/merge/i.test(choice)) return false;
  return /push|pull\s*request|\bpr\b|publish|create\s+pr/i.test(choice);
}

const approvalToolParameters = {
  type: "object",
  additionalProperties: false,
  properties: {
    kind: { type: "string", enum: APPROVAL_KINDS },
    summary: { type: "string", maxLength: LIMITS.maxSummaryChars },
    artifactPath: { type: "string", maxLength: LIMITS.maxPathChars },
    choices: {
      type: "array",
      minItems: 1,
      maxItems: LIMITS.maxChoices,
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          label: { type: "string", maxLength: LIMITS.maxChoiceChars },
          approved: { type: "boolean" },
        },
        required: ["label"],
      },
    },
    dialog: { type: "string", enum: APPROVAL_DIALOG_METHODS },
    timeoutMs: { type: "integer", minimum: 0, maximum: 600_000 },
  },
  required: ["kind", "summary"],
} as const;

export interface ParsedApprovalArgs {
  kind: ApprovalKind;
  summary: string;
  artifactPath?: string;
  choices: NormalizedApprovalChoice[];
  dialog: PiDialogMethod;
  timeoutMs?: number;
}

export function parseApprovalArgs(
  params: unknown,
  ctx: Pick<PiExtensionContext, "cwd">,
): ParsedApprovalArgs {
  if (!isRecord(params)) throw new ArgumentError("arguments must be an object");
  rejectUnknownKeys(params, ["kind", "summary", "artifactPath", "choices", "dialog", "timeoutMs"]);
  const kind = requireEnum("kind", params.kind, APPROVAL_KINDS);
  const summary = requireBoundedString("summary", params.summary, LIMITS.maxSummaryChars, {
    trim: true,
  });
  const artifactPath = validateRepoRelativePath("artifactPath", params.artifactPath, ctx.cwd);
  const providedChoices = normalizeApprovalChoices(params.choices);
  const explicitDialog =
    params.dialog === undefined
      ? undefined
      : requireEnum("dialog", params.dialog, APPROVAL_DIALOG_METHODS);
  const dialog: PiDialogMethod = explicitDialog ?? (providedChoices ? "select" : "confirm");
  if (dialog === "select" && (providedChoices === undefined || providedChoices.length === 0)) {
    throw new ArgumentError("select dialogs require at least one allowed choice");
  }
  const timeoutMs = parseTimeoutMs(params.timeoutMs);
  const choices =
    providedChoices ??
    (dialog === "confirm"
      ? [
          { label: "Approve", approved: true },
          { label: "Decline", approved: false },
        ]
      : []);
  return {
    kind,
    summary,
    ...(artifactPath !== undefined ? { artifactPath } : {}),
    choices,
    dialog,
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  };
}

function kindTitle(kind: ApprovalKind): string {
  switch (kind) {
    case "design":
      return "Design approval";
    case "plan":
      return "Plan approval";
    case "finish":
      return "Finish approval";
    case "security_sensitive":
      return "Security-sensitive action approval";
  }
}

interface ApprovalResult {
  approvalKind: ApprovalKind;
  summary: string;
  artifactPath?: string;
  choices: NormalizedApprovalChoice[];
  dialog: PiDialogMethod;
  outcome: ApprovalOutcome;
  selectedChoice: string | null;
  approved: boolean;
  cancelled: boolean;
  timedOut: boolean;
}

function cancelledResult(
  args: ParsedApprovalArgs,
  outcome: ApprovalOutcome,
  options: { cancelled: boolean; timedOut: boolean },
): ApprovalResult {
  return {
    approvalKind: args.kind,
    summary: args.summary,
    ...(args.artifactPath !== undefined ? { artifactPath: args.artifactPath } : {}),
    choices: args.choices,
    dialog: args.dialog,
    outcome,
    selectedChoice: null,
    approved: false,
    cancelled: options.cancelled,
    timedOut: options.timedOut,
  };
}

// Pi RPC supplies a request/response transport through ui.input. This reserved
// query goes only to the paired bridge; readiness never answers a human dialog.
const FINISH_CHECK = "superpowers-dashboard:finish-check:v1";
const FINISH_GUIDANCE: Record<string, string> = {
  bootstrap: "Wait for the host to accept the original objective.",
  design_approval: "Obtain structured design approval.",
  plan_approval: "Obtain structured plan approval.",
  execution: 'After implementation, call report_superpowers_phase({"phase":"execution","status":"completed"}).',
  review: 'After review, call report_superpowers_phase({"phase":"review","status":"completed"}).',
  verification: "Resolve failed checks and use report_verification for the actual results, or obtain an authorized host exception.",
};

function finishBlockedMessage(reply: string | undefined, prFollowup: boolean): string {
  const missing = typeof reply === "string" && reply.length <= 128 && reply.startsWith("missing:")
    ? reply.slice(8).split(",") : [];
  if (!missing.length || missing.some((key) => !Object.hasOwn(FINISH_GUIDANCE, key))) {
    return "Finish approval blocked: the host could not confirm workflow readiness. Ask the operator to check the run.";
  }
  const guidance = missing.map((key) => prFollowup && key === "verification"
    ? "Resolve failed checks and use report_verification for the passing results."
    : FINISH_GUIDANCE[key]).join(" ");
  return `Finish approval blocked. Missing: ${missing.join(", ")}. ${guidance} Request finish again only after resolving these requirements.`;
}

export async function executeApprovalTool(
  params: unknown,
  ctx: PiExtensionContext,
  state: ApprovalState,
  callerSignal?: AbortSignal,
  toolCallId?: string,
): Promise<PiToolResult> {
  const args = parseApprovalArgs(params, ctx);

  // Never auto-approve: without an interactive dialog-capable mode the request
  // is cancelled immediately and reported as non-approved.
  if (!ctx.hasUI || (ctx.mode !== "rpc" && ctx.mode !== "tui")) {
    const result = cancelledResult(args, "cancelled", { cancelled: true, timedOut: false });
    updateFinishState(state, args.kind, result);
    return approvalResult(result);
  }

  if (args.kind === "finish" && state.factorySupervised && ctx.mode === "rpc") {
    const reply = toolCallId && !callerSignal?.aborted
      ? await ctx.ui.input(FINISH_CHECK, toolCallId, { timeout: 5_000, signal: callerSignal }).catch(() => undefined)
      : undefined;
    if (reply !== "ready" || callerSignal?.aborted) {
      const result = cancelledResult(args, "error", { cancelled: false, timedOut: false });
      updateFinishState(state, args.kind, result);
      return approvalResult(result, finishBlockedMessage(reply, state.prFollowup));
    }
  }

  const title = `${kindTitle(args.kind)}: ${args.summary}`;
  const controller = new AbortController();
  const options: PiDialogOptions = { signal: controller.signal };
  if (args.timeoutMs !== undefined && args.timeoutMs > 0) options.timeout = args.timeoutMs;
  if (args.kind === "security_sensitive") options.blockedKind = "permission";

  let timer: ReturnType<typeof setTimeout> | null = null;
  let timedOut = false;
  const onCallerAbort = (): void => controller.abort();
  if (callerSignal !== undefined) {
    if (callerSignal.aborted) controller.abort();
    else callerSignal.addEventListener("abort", onCallerAbort, { once: true });
  }
  if (args.timeoutMs !== undefined && args.timeoutMs > 0) {
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, Math.max(0, args.timeoutMs - 5));
  }

  let callResult: string | undefined | boolean | null = null;
  try {
    switch (args.dialog) {
      case "select": {
        const labels = args.choices.map((choice) => choice.label);
        callResult = await ctx.ui.select(title, labels, options);
        break;
      }
      case "confirm": {
        callResult = await ctx.ui.confirm(kindTitle(args.kind), args.summary, options);
        break;
      }
      case "input": {
        callResult = await ctx.ui.input(
          title,
          "Optional feedback (not an approval)",
          options,
        );
        break;
      }
      case "editor": {
        callResult = await ctx.ui.editor(title, "", options);
        break;
      }
    }
  } finally {
    if (timer) clearTimeout(timer);
    callerSignal?.removeEventListener("abort", onCallerAbort);
  }

  let result: ApprovalResult;
  if (args.dialog === "confirm") {
    if (timedOut) {
      result = cancelledResult(args, "expired", { cancelled: false, timedOut: true });
    } else if (callResult === true) {
      result = {
        approvalKind: args.kind,
        summary: args.summary,
        ...(args.artifactPath !== undefined ? { artifactPath: args.artifactPath } : {}),
        choices: args.choices,
        dialog: args.dialog,
        outcome: "approved",
        selectedChoice: args.choices[0]?.label ?? "Approve",
        approved: true,
        cancelled: false,
        timedOut: false,
      };
    } else if (callResult === false) {
      result = {
        approvalKind: args.kind,
        summary: args.summary,
        ...(args.artifactPath !== undefined ? { artifactPath: args.artifactPath } : {}),
        choices: args.choices,
        dialog: args.dialog,
        outcome: "declined",
        selectedChoice: null,
        approved: false,
        cancelled: false,
        timedOut: false,
      };
    } else {
      result = cancelledResult(args, "cancelled", { cancelled: true, timedOut: false });
    }
  } else if (typeof callResult === "string" && args.dialog !== "input" && args.dialog !== "editor") {
    const selected = args.choices.find((choice) => choice.label === callResult);
    if (selected) {
      result = {
        approvalKind: args.kind,
        summary: args.summary,
        ...(args.artifactPath !== undefined ? { artifactPath: args.artifactPath } : {}),
        choices: args.choices,
        dialog: args.dialog,
        outcome: selected.approved ? "approved" : "answered",
        selectedChoice: selected.label,
        approved: selected.approved,
        cancelled: false,
        timedOut: false,
      };
    } else {
      result = {
        approvalKind: args.kind,
        summary: args.summary,
        ...(args.artifactPath !== undefined ? { artifactPath: args.artifactPath } : {}),
        choices: args.choices,
        dialog: args.dialog,
        outcome: "unknown",
        selectedChoice: callResult.slice(0, LIMITS.maxChoiceChars),
        approved: false,
        cancelled: false,
        timedOut: false,
      };
    }
  } else if (typeof callResult === "string") {
    result = {
      approvalKind: args.kind,
      summary: args.summary,
      ...(args.artifactPath !== undefined ? { artifactPath: args.artifactPath } : {}),
      choices: args.choices,
      dialog: args.dialog,
      outcome: "answered",
      selectedChoice: callResult.slice(0, LIMITS.maxChoiceChars),
      approved: false,
      cancelled: false,
      timedOut: false,
    };
  } else if (timedOut) {
    result = cancelledResult(args, "expired", { cancelled: false, timedOut: true });
  } else {
    result = cancelledResult(args, "cancelled", { cancelled: true, timedOut: false });
  }

  if (
    args.kind === "finish" &&
    result.approved === true &&
    finishChoiceIsPushPr(result.selectedChoice) &&
    (!state.finishPublishEnabled || state.publicationPolicy === "local_disabled")
  ) {
    // Keep the UI finishPublishEnabled capability and extension approval result
    // aligned: an unavailable push/PR choice must never report approved=true.
    result = {
      ...result,
      outcome: "unknown",
      approved: false,
    };
  }
  updateFinishState(state, args.kind, result);
  return approvalResult(result);
}

function updateFinishState(
  state: ApprovalState,
  kind: ApprovalKind,
  result: ApprovalResult,
): void {
  if (kind !== "finish") return;
  state.finishApproved = result.approved === true;
  state.finishSelection = result.selectedChoice;
  state.finishPushPrApproved =
    result.approved === true && finishChoiceIsPushPr(result.selectedChoice);
}

function approvalResult(result: ApprovalResult, message?: string): PiToolResult {
  const verdict = result.approved
    ? "approved"
    : result.timedOut
      ? "expired (not approved)"
      : result.cancelled
        ? "cancelled (not approved)"
        : `${result.outcome} (not approved)`;
  const selected = result.selectedChoice !== null ? ` Selection: ${result.selectedChoice}.` : "";
  return textResult(
    message ?? `Approval request (${result.approvalKind}): ${verdict}.${selected}`,
    {
      kind: "approval",
      approval: {
        approvalKind: result.approvalKind,
        summary: result.summary,
        ...(result.artifactPath !== undefined ? { artifactPath: result.artifactPath } : {}),
        choices: result.choices,
        dialog: result.dialog,
        outcome: result.outcome,
        selectedChoice: result.selectedChoice,
        approved: result.approved,
        cancelled: result.cancelled,
        timedOut: result.timedOut,
      },
    },
  );
}

export function registerApprovalTool(pi: PiExtensionApi, state: ApprovalState): void {
  pi.registerTool({
    name: "request_superpowers_approval",
    label: "Request Superpowers approval",
    description:
      "Ask the human operator for an explicit structured decision using a supported dialog " +
      "(select, confirm, input, or editor). Returns approved=true only when the operator explicitly " +
      "selects an approved choice or confirms; cancellation and timeout are never approval. " +
      "Use for design, plan, finish (push/PR), and security-sensitive actions. For design or plan " +
      "approval, output the full design or implementation plan in a visible assistant chat message " +
      "and call request_superpowers_approval in the same assistant turn (never rely only on " +
      "thinking blocks or the short summary, and never end a turn asking for approval in chat " +
      "without calling this tool). Never ask for " +
      "approval of ordinary brainstorming questions as a hard gate—ask those in chat.",
    promptSnippet:
      "Request explicit operator approvals for design, plan, finish, or security-sensitive actions with request_superpowers_approval.",
    promptGuidelines: [
      "When requesting kind='design' or kind='plan' approval, write the full design or implementation plan in a visible assistant chat message AND call request_superpowers_approval in the same assistant turn so the operator sees both the full content and the Approve dialog (never rely solely on thinking blocks or the short approval summary, and never end a turn asking for approval in plain chat text without calling request_superpowers_approval).",
      "Call request_superpowers_approval before finalizing a design or plan and before any push, branch publish, or pull request.",
      "Only proceed with a finish/publish action when the tool result has approved === true; cancellation, dismissal, or timeout is not approval.",
      "Ordinary brainstorming questions belong in normal chat responses, not approval dialogs.",
    ],
    parameters: approvalToolParameters,
    executionMode: "sequential",
    async execute(toolCallId, params, signal, _onUpdate, ctx) {
      return executeApprovalTool(params, ctx, state, signal, toolCallId);
    },
  });
}

// ---------------------------------------------------------------------------
// Tool-call safety guard: no auto-push/PR/merge and no destructive workspace
// reset/cleanup through bash/powershell commands.
// ---------------------------------------------------------------------------

function splitShellSegments(command: string): string[] {
  return command.split(/\s*(?:&&|\|\||;|\n|\|)\s*/).filter((segment) => segment.length > 0);
}

function gitSubcommand(segment: string): { subcommand: string; rest: string } | null {
  const match = /(?:^|\s)git\b(.*)$/i.exec(segment);
  if (!match) return null;
  const tokens = (match[1] ?? "").trim().split(/\s+/).filter(Boolean);
  let index = 0;
  while (index < tokens.length) {
    const token = tokens[index] as string;
    if (token.startsWith("-")) {
      if (token === "-C" || token === "-c" || token === "--git-dir" || token === "--work-tree") {
        index += 2;
        continue;
      }
      index += 1;
      continue;
    }
    return { subcommand: token.toLowerCase(), rest: tokens.slice(index + 1).join(" ") };
  }
  return null;
}

export function evaluateToolCallSafety(
  event: { toolName: string; input: Record<string, unknown> },
  state: ApprovalState,
): { block: true; reason: string } | undefined {
  if (event.toolName !== "bash" && event.toolName !== "powershell") return undefined;
  const command =
    typeof event.input.command === "string"
      ? event.input.command
      : typeof event.input.cmd === "string"
        ? event.input.cmd
        : null;
  if (command === null || command.trim().length === 0) return undefined;

  for (const segment of splitShellSegments(command)) {
    const git = gitSubcommand(segment);
    if (git) {
      const { subcommand, rest } = git;
      if (["clean", "reset", "checkout", "restore", "stash", "merge", "rebase"].includes(subcommand)) {
        return {
          block: true,
          reason: `Blocked destructive Git command "git ${subcommand}" to protect workspace files.`,
        };
      }
      if (subcommand === "switch" && !/(?:^|\s)-[cC](?:\s|$)/.test(rest)) {
        return {
          block: true,
          reason: "Blocked Git switch that could overwrite workspace files; create a new branch instead.",
        };
      }
      if (subcommand === "branch" && /(?:^|\s)-[dD](?:\s|$)/.test(rest)) {
        return {
          block: true,
          reason: "Blocked destructive Git branch deletion.",
        };
      }
      if (subcommand === "push") {
        if (state.publicationPolicy === "hosted") {
          return {
            block: true,
            reason:
              "Blocked git push: hosted publication is performed only by the fixed control-plane publisher after candidate-bound approval.",
          };
        }
        if (!state.finishPublishEnabled || state.publicationPolicy === "local_disabled") {
          return {
            block: true,
            reason:
              "Blocked git push: finish publishing is disabled for this run (UI and host policy agree).",
          };
        }
        if (!state.finishPushPrApproved) {
          return {
            block: true,
            reason:
              "Blocked git push: finish/publish requires explicit operator approval by selecting the push/PR choice via request_superpowers_approval(kind=finish).",
          };
        }
        if (
          /(?:^|\s)(?:--force(?:-with-lease)?|-f|--delete|-d|--tags|--all|--mirror|--prune)(?:\s|=|$)/.test(
            rest,
          ) ||
          /(?:^|\s)\+/.test(rest) ||
          /(?:^|\s):/.test(rest) ||
          /refs\/tags\//.test(rest)
        ) {
          return {
            block: true,
            reason:
              "Blocked destructive/forced/tag/deletion git push; only the selected feature branch may be pushed.",
          };
        }
      }
      if (subcommand === "worktree" && /(?:^|\s)remove\b/.test(rest)) {
        return {
          block: true,
          reason: "Blocked Git worktree removal; workspace cleanup is never automatic.",
        };
      }
    }
    if (/\bgh\s+pr\s+merge\b/i.test(segment)) {
      return { block: true, reason: "Blocked automatic pull request merge." };
    }
    if (/\bgh\s+pr\s+create\b/i.test(segment)) {
      if (state.publicationPolicy === "hosted") {
        return {
          block: true,
          reason:
            "Blocked gh pr create: hosted publication creates the PR only through the fixed control-plane publisher.",
        };
      }
      if (!state.finishPublishEnabled || state.publicationPolicy === "local_disabled") {
        return {
          block: true,
          reason: "Blocked gh pr create: finish publishing is disabled for this run.",
        };
      }
      if (!state.finishPushPrApproved) {
        return {
          block: true,
          reason:
            "Blocked gh pr create: pull request creation requires explicit operator approval by selecting the push/PR finish choice via request_superpowers_approval(kind=finish).",
        };
      }
    }
  }
  return undefined;
}

export function registerToolCallGuard(pi: PiExtensionApi, state: ApprovalState): void {
  pi.on("tool_call", async (event) => {
    if (!isRecord(event.input)) return undefined;
    return evaluateToolCallSafety(
      { toolName: event.toolName, input: event.input as Record<string, unknown> },
      state,
    );
  });
}
