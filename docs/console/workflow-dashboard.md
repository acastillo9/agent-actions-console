---
title: Workflow Dashboard
description: Read Superpowers phases, evidence, tasks, reviews, verification, artifacts, diffs, execution mode, and finish decisions.
outline: deep
---

# Workflow dashboard

The workflow dashboard turns durable Pi and companion events into a bounded, deterministic view of a
Superpowers run. It is a **projection**, not a second source of truth: every item carries an evidence
source, conflicts are preserved, and workflow phases never replace run or connection status.

## Evidence sources

| Source | Meaning | Examples |
|---|---|---|
| `reported` | Claimed by the agent or companion tool | A phase report or agent-reported verification. |
| `observed` | Derived from host-observed events or read-only repository inspection | Tool calls, bounded artifact reads, Git diff/status. |
| `inferred` | Derived indirectly from available signals | A phase inferred from artifact presence or tool activity. |
| `unknown` | Evidence is missing or contradictory | No reliable signal, or a conflict that cannot be resolved. |

Evidence labels communicate provenance; they do **not** grant authority. A `reported` completion
does not prove tests passed. An observed successful command does not prove it tested the right
suite. Only an answered dialog backs an approval.

## Workflow phases

The pipeline phases are:

`brainstorming` → `design_review` → `planning` → `plan_review` → `execution` → `review` → `finishing` → `complete`

Special phases are `blocked` and `unknown`. Phase statuses are `pending`, `active`,
`waiting_for_approval`, `completed`, `blocked`, and `unknown`.

A phase can include a summary, artifact path, source event sequence, source tool call ID, and
timestamp. The **PhaseStepper** shows the current phase, status, and evidence source. When reports
disagree, the projection keeps the conflict instead of overwriting history.

## Dashboard components

### Host orchestration

The **OrchestrationCard** displays host-owned policy state separately from the evidence-based
phase stepper: start mode (`manual`/`automatic`), supervision policy (`legacy`/`factory_v1`),
bootstrap state/error and deterministic command ids, objective hash, factory state
(`bootstrapping`, `active`, `waiting_for_human_input`, `waiting_for_approval`, `ready_for_finish`,
terminal outcomes), gate states, finish option, unresolved failed verification, durable decision
records (kind/choice/actor role/revision), and an explicit authorized verification exception badge
that is visibly distinct from observed/reported green tests. The run list also shows additive
start/policy/bootstrap/factory metadata; phase projection semantics are unchanged.

**Blocked — verification failed** means the agent has settled with one or more unresolved checks.
Select **View verification** to inspect the evidence. Ask the agent to resolve the failures and
request a new finish decision. **Waiting for approval** indicates a pending approval request;
**Waiting for input** indicates an ordinary dialog. Jira can show **Waiting for Human** for all
three cases.

For a blocked `factory_v1` run, repository approvers and admins can select **Verification exception**.
Review the unresolved checks, explain why the exception is justified in up to 500 characters and
choose **Record exception**. This waives verification for the rest of this run, including later
checks. The dashboard keeps the failed results and displays the exception and its author. Ask the
agent to request a fresh finish decision when the other requirements are met. The exception grants
no permission to publish and does not carry over to a resume. PR follow-ups require passing checks.

### Approvals

The **ApprovalCard** renders pending approvals backed by their live dialog. See
[Dialogs and approvals](/console/dialogs-and-approvals).

### Tasks

The **TaskBoard** displays bounded task items derived from plans, ledgers, or reports. Each task has
a title, status (`pending`, `in_progress`, `completed`, `parked`, `deferred`, or `unknown`),
evidence source, and optional artifact path, line number, checkbox state, and evidence note.

### Reviews and findings

The **ReviewTimeline** shows review findings with summary, status (`open`, `resolved`, `parked`,
`deferred`, `ruled`, or `unknown`), severity (`critical`, `important`, `minor`, or `unknown`), source,
and optional artifact reference. Parked and deferred items remain visible rather than disappearing.

### Verification

The **VerificationPanel** lists verification commands with suite, outcome (`passed`, `failed`, or
`unknown`), evidence text, source, timestamp, and an `independentlyVerified` flag. The companion
tool reports `independentlyVerified: false`; the dashboard does not turn agent claims into
independent proof.

### Artifacts

The **ArtifactPanel** and **MarkdownArtifact** display metadata and bounded text previews for
discovered specs, plans, ledgers, reviews, tests, diffs, and other artifacts. The collector:

- Reads only known Superpowers locations and bounded safe repository-relative paths.
- Rejects traversal, symlinks that escape the repository, absolute paths, and `.git` content.
- Caps artifacts per run, per-file bytes, display characters, and diff size.
- Marks binary, oversized, truncated, or count-limited content explicitly.
- Stores previews as bounded durable events after redaction.

Raw HTML and remote images are never rendered. Markdown is shown as safe text rather than converted
to raw HTML.

### Diffs and Git status

The **DiffPanel** shows a bounded, read-only diff and Git status snapshot. Git commands are bounded
in time and output. Untracked files and binary changes are represented without forcing content into
the view.

### Execution mode

The **ExecutionModeCard** shows the selected mode (`inline` or `subagent`) and whether subagent and
task/todo tools were observed as available. Inline executing-plans is the baseline; selecting
`execution_mode=subagent` in the central workflow loads the pinned `pi-subagents` extension
(`0.91.0`), and the card flips `subagentAvailable` once a `subagent` / `subagent_*` tool call is
observed. The companion Pi extension also exposes an in-memory `todo_write` tool so the agent can
update the **Tasks** tab live (labeled `agent-reported`) without writing extra plan or `TODO.md`
files into the target repository. A mode is metadata and a declared capability, not proof that a
subagent tool actually ran.

### Finish decisions

The **FinishCard** appears during finishing or completion, or when finish approvals exist. It shows
the environment (`local` or `detached_ci`), finish options, their availability and reasons,
selected option, approval state, branch, commit, pull-request link, and any parked findings or
deferred minima. For hosted publication it displays the bounded host-observed candidate preview
(repository, base ref/SHA, feature branch, head SHA, candidate hash, clean-tree status,
protected-path warnings, diff summary/verification evidence) and binds `push_pr` approval to the
displayed request/candidate IDs; the result panel distinguishes agent-reported PR links from
verified host/GitHub receipts.

### Jira sync and rollout

`RolloutBadge` visibly reflects `/api/session` rollout flags (`jiraEnabled`, `jiraDryRun`,
`jiraSyncMode`, `publishingEnabled`). `JiraSyncCard` shows issue/site linkage, desired/applied
state/version, outbox operation/attempts/next retry, last transition/comment, dead-letter errors, and
verified PR evidence, with admin-only retry for the latest dead letter (no arbitrary payload
editing). See [Jira setup](/deployment/jira-setup).

See [Results and finishing](/console/results-and-finishing#finish-decisions).

## Projection guarantees

- **Deterministic:** the same durable event sequence produces the same projection.
- **Bounded:** phases, approvals, tasks, findings, verifications, artifacts, conflicts, and notes
  have explicit count and text limits.
- **Evidence-preserving:** conflicts are retained with source sequences; missing data becomes
  `unknown`, not a guessed success.
- **Separate from transport:** a `running` run can be in the `review` phase; a `checkpointed` run
  can be mid-workflow.
- **Private by default:** artifact previews and checkpoint metadata are bounded and redacted, and
  session JSONL never enters the dashboard.

For the exact schema, see [Events](/reference/events#workflow-events) and the source contract in
`packages/protocol/src/workflow.ts`.
