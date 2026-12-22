---
title: Dialogs and Approvals
description: How Pi extension dialogs, Superpowers approvals, and explicit operator decisions work.
outline: deep
---

# Dialogs and approvals

Pi extensions can ask the operator for structured input. Superpowers workflows also ask for
approval at design, plan, finish, and security-sensitive decision points. Both appear in the
console, and neither is ever approved automatically.

## Extension dialogs

A blocking dialog is represented by an `extension_ui_request` event. The console supports:

| Method | Operator action | Response payload |
|---|---|---|
| `select` | Choose one of the offered options | `{ "value": "<option>" }` |
| `confirm` | Approve or decline | `{ "confirmed": true }` or `{ "confirmed": false }` |
| `input` | Enter a single-line response | `{ "value": "<text>" }` |
| `editor` | Enter a multi-line response | `{ "value": "<text>" }` |

Every blocking dialog also offers cancellation, sent as `{ "cancelled": true }`. Cancellation,
expiration, or timeout is **not approval**.

Non-blocking extension UI methods such as `notify`, `setStatus`, `setWidget`, `setTitle`, and
`set_editor_text` update status or display only. They do not wait for an operator response.

A dialog is resolved once. A second response fails with `DIALOG_ALREADY_RESOLVED`; an unknown
request ID fails with `DIALOG_NOT_FOUND`. Responses are validated against the dialog method and
size bounds.

### Serialized dialog lane

`dialog_response` commands use a dedicated serialized lane. An extension tool call can be waiting
for the dialog response while Pi's prompt request is still open; putting dialog responses behind
ordinary commands can deadlock. The lane separation is intentional and must be preserved.

## Superpowers approvals

The companion extension registers `request_superpowers_approval`, which asks Pi to present a
structured dialog and report the request. The dashboard shows an approval card only when there is a
pending approval backed by a dialog. Approval kinds are:

- `design`
- `plan`
- `finish`
- `security_sensitive`

The approval card displays the summary, artifact path when present, and the actual dialog controls.
If Pi has reported an approval request but has not presented its dialog yet, the card says it is
waiting and offers no response button.

### What counts as approval

- An explicit `select` choice with an approval meaning, or `confirm: true`.
- An answered dialog that the projector can associate with the approval request.
- An approval role for `finish` and `security_sensitive` decisions in the control plane.

The following are **not** approvals:

- A design or plan document existing in the repository.
- A normal text message or feedback in an input/editor dialog.
- A cancelled, expired, or timed-out dialog.
- A previously approved, unrelated request.
- An agent-reported phase saying "complete" or "approved".
- A successful command or test unrelated to the decision.

Input and editor responses are labelled as feedback, not approval. The finish card similarly offers
an explicit cancel option labelled **Cancel (no push/merge)**.

For hosted publication, a finish approval is bound to the exact host-observed committed candidate:
the finish card shows repository base ref/SHA, feature branch, head SHA, candidate hash, clean-tree
status, protected-path warnings, bounded diff preview, and verification evidence. Selecting the
push/PR option sends the displayed publication request ID and candidate hash with the dialog
response; the server revalidates binding, role, candidate state, and one-shot approval rules.
Generic confirm, design/plan approvals, free text, keep branch, cancellation, decline, timeout, or
later non-approval never unlock publication, and any candidate change after approval requires a
fresh candidate and approval. In hosted `factory_v1` publication mode the companion guard blocks
agent-side `git push`/`gh pr create` even after approval because only the fixed control-plane
publisher performs the write; legacy/manual runs keep their existing opt-in behavior.

## Companion extension tools

Load `packages/pi-extension/src/index.ts` alongside Superpowers:

- `report_superpowers_phase` records an agent-reported phase, status, bounded summary, and optional
  artifact path. It is an acknowledgement, not proof of completion or approval.
- `report_verification` records a verification command, optional suite, outcome (`passed`, `failed`,
  or `unknown`), evidence, and optional artifact path. It is marked agent-reported and not
  independently verified by the dashboard.
- `request_superpowers_approval` presents structured approval dialogs.
- `/superpowers-companion-status` reports companion context.

The extension also injects context that survives compaction and installs a defense-in-depth command
guard for destructive Git operations, `gh pr merge`, and push/PR actions until an explicit finish
choice is approved. The guard is a pattern-based safety layer, not a sandbox.

## Role requirements

In the control plane:

- `viewer` can view runs and approvals.
- `operator` can answer ordinary dialogs (`dialog_response`) and supervise prompts.
- `approver` is required for `finish` and `security_sensitive` approval decisions.

Role checks are repeated for each WebSocket message against current repository permission, using a
bounded permission cache. Losing access denies further actions within that bound.

## Rendering safety

Dialog titles, messages, options, and artifact paths are rendered as plain text. They never inject
HTML, execute scripts, or fetch remote images. Only `https://` pull-request links become clickable.

See [Authorization and roles](/reference/authorization#role-matrix) and the
[workflow dashboard guide](/console/workflow-dashboard).
