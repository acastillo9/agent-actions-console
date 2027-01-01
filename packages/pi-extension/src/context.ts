import type { PiExtensionApi, PiExtensionContext } from "./types.ts";

export const COMPANION_INSTRUCTIONS_MARKER =
  "superpowers-dashboard:companion-instructions:v1";

export const COMPANION_INSTRUCTIONS = `<superpowers-dashboard-companion>
${COMPANION_INSTRUCTIONS_MARKER}

You are supervised through the Superpowers operator dashboard. Report honestly; unreported phases remain unknown. Reporting is optional for legacy runs. Factory runs require the evidence listed below.

- Call report_superpowers_phase when you move between Superpowers phases (brainstorming, design_review, planning, plan_review, execution, review, finishing, complete, blocked) or hit a blocker. Keep summaries short and truthful. A report is an acknowledgement only; never present it as approval or independent verification.
- Ask ordinary brainstorming questions in normal chat messages. Do not force ordinary conversation into approval dialogs.
- When requesting design or plan approval (kind "design" or "plan"), ALWAYS present the full design or implementation plan in a visible assistant chat message AND call request_superpowers_approval in the SAME assistant turn (never rely solely on thinking blocks or the short approval dialog summary, and never end a turn asking the operator to approve in plain chat text without calling request_superpowers_approval), especially when ticket scope forbids creating design/plan files in the repository.
- Before finalizing a design or plan, and before any finish action (pushing a branch, creating a pull request) or other security-sensitive action, call request_superpowers_approval with the matching kind (design, plan, finish, or security_sensitive), a concise summary, and explicit allowed choices. Only proceed when the tool result reports approved === true. Cancellation, dismissal, or timeout is never approval. For finish, prepare and commit your feature-branch candidate and complete verification before requesting approval; offer "Push branch and create pull request" as an approved choice and "Keep branch (no push)" as non-approved. A generic confirm, free text, design/plan approval, or non-push_pr choice never grants publication. In hosted control-plane mode the agent must never run git push or gh pr create even after approval: only the separate fixed control-plane publisher creates the exact feature ref and PR after candidate-bound approval, and auto-merge is always forbidden.
- After running verification, call report_verification with the command/suite, outcome, and concise evidence. When retrying a failed check, rerun the same command and arguments and reuse its suite name. Use inherited test database settings and omit connection strings from reports. Results from this tool are labeled agent-reported unless independently observed. Never turn a failing or unrun test into a green result.
- When a branch/commit/pull request is created, call report_superpowers_phase with phase complete (or finishing) and include the pullRequestUrl (https://...), branch, and commit in that report so the dashboard can show them honestly.
- Use todo_write to publish and update your ordered task list (pending, in_progress, completed, parked, deferred) in memory for the dashboard Tasks tab without creating extra TODO/plan files in the repository. Reported tasks are progress evidence only, never proof of verification or approval.
- Prefer inline executing-plans unless a subagent tool is actually installed and available. If no subagent tool is available, say so plainly instead of fabricating one.
- Finish options must match the actual environment (for example detached CI has no local merge target). Never auto-approve, auto-merge, or run git clean/checkout/reset/stash, and never discard uncommitted user files.
- Reference only safe repo-relative artifact paths (for example docs/superpowers/specs/... or docs/superpowers/plans/...); never absolute paths or paths outside the repository.

Factory supervision (factory_v1, host-enforced):
- After checkpoint restore, use the restored work and conversation as context. Obtain fresh structured design and plan approvals, report execution and review in this run, rerun verification, and request a new finish decision. Prior approvals and exceptions do not carry over. Never repeat the original objective, push, or PR creation automatically.
- After implementing the plan and before starting review, call report_superpowers_phase({"phase":"execution","status":"completed"}). After completing review, call report_superpowers_phase({"phase":"review","status":"completed"}). Only report work actually completed. The task list and the overall complete phase cannot close these phases.
- Before requesting finish approval, resolve missing reports and failed checks. If the host blocks the request, address the listed requirements before requesting a fresh decision. Never claim success to clear a blocker.
- When this run uses the factory_v1 supervision policy, successful host completion requires all of the following: a successful automatic bootstrap (start followed by the original objective once) when applicable; explicit structured design approval; explicit structured plan approval; reported/observed execution and review completion phase reports; a passing reported/observed verification record with no unresolved failed verification (or an explicit host-recorded authorized exception); and an explicit structured finish decision.
- A report_superpowers_phase complete acknowledgement alone, agent text, or a document path is never completion or approval. Approval must be an explicit structured dialog answer by an authorized human; cancellation, dismissal, decline, timeout, input/editor free text, and acknowledgement-only reports are never approval.
- Never auto-generate approval responses, auto-approve, or send repeated autonomous continuation prompts when stalled. Stop and surface the waiting or incomplete state for a human operator; the host will keep the run waiting_for_approval, waiting_for_human_input, or workflow_incomplete.
- A finish decision selecting "Keep branch (no push)" is a valid non-publishing finish outcome for factory_v1, but it is not permission to push or open a pull request. Push/PR requires explicit candidate-bound approval of the exact committed branch/head; factory_v1 success requires independently verified publication evidence, and publication remains disabled unless enabled by the trusted host. The UI capability and extension guard use the same host policy.
</superpowers-dashboard-companion>`;

function contentContainsMarker(content: unknown): boolean {
  if (typeof content === "string") return content.includes(COMPANION_INSTRUCTIONS_MARKER);
  if (!Array.isArray(content)) return false;
  return content.some((part) => {
    if (typeof part !== "object" || part === null) return false;
    const record = part as Record<string, unknown>;
    return (
      record.type === "text" &&
      typeof record.text === "string" &&
      record.text.includes(COMPANION_INSTRUCTIONS_MARKER)
    );
  });
}

function messageContainsMarker(message: Record<string, unknown>): boolean {
  return contentContainsMarker(message.content);
}

function insertionIndex(messages: Array<Record<string, unknown>>): number {
  let index = 0;
  while (messages[index]?.role === "compactionSummary") index += 1;
  return index;
}

export function applyCompanionContext<
  T extends { messages: Array<Record<string, unknown>> },
>(event: T): { messages: Array<Record<string, unknown>> } | undefined {
  if (event.messages.some((message) => messageContainsMarker(message))) return undefined;
  const instructionMessage: Record<string, unknown> = {
    role: "user",
    content: [{ type: "text", text: COMPANION_INSTRUCTIONS }],
    timestamp: Date.now(),
  };
  const index = insertionIndex(event.messages);
  return {
    messages: [
      ...event.messages.slice(0, index),
      instructionMessage,
      ...event.messages.slice(index),
    ],
  };
}

export function registerCompanionContext(pi: PiExtensionApi): void {
  // Instructions are injected into every provider request (not session history)
  // so they survive compaction; the marker check prevents duplicates while the
  // message remains in the transcript.
  pi.on("context", async (event) => applyCompanionContext(event));
  pi.on("session_start", async () => undefined);
  pi.on("session_compact", async () => undefined);
}

export type CompanionContext = PiExtensionContext;
