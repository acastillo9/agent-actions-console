import { describe, expect, it } from "vitest";
import {
  PROTOCOL_VERSION,
  type BridgeEvent,
  type WorkflowArtifactSnapshot,
  type WorkflowProjectionSnapshot,
} from "@agent-actions-console/protocol";
import { EventSequencer } from "./sequence";
import { RunStore } from "./run";

function projection(phase: string): WorkflowProjectionSnapshot {
  return {
    schemaVersion: 1,
    currentPhase: phase as never,
    currentPhaseSource: "reported",
    phases: [],
    approvals: [],
    tasks: [],
    findings: [],
    verifications: [],
    artifacts: [],
    artifactLimit: null,
    execution: {
      selectedMode: "inline",
      source: "observed",
      subagentAvailable: false,
      taskToolAvailable: false,
      notes: [],
    },
    finish: {
      environment: "detached_ci",
      options: [],
      selectedOption: null,
      selectedChoice: null,
      source: "unknown",
      approved: null,
      branch: null,
      commit: null,
      pullRequest: null,
      parked: [],
      deferred: [],
      updatedAt: "2026-12-20T00:00:00.000Z",
    },
    capabilities: {
      detachedCi: true,
      finishPublishEnabled: false,
      executionMode: "inline",
      companionConfigured: true,
      subagentAvailable: false,
      taskToolAvailable: false,
    },
    conflicts: [],
    notes: [],
    updatedAt: "2026-12-20T00:00:00.000Z",
  };
}

function artifact(revision: string, content: string): WorkflowArtifactSnapshot {
  return {
    path: "docs/superpowers/specs/d.md",
    kind: "spec",
    revision,
    sha256: revision === "a" ? "a".repeat(64) : "b".repeat(64),
    bytes: content.length,
    truncated: false,
    binary: false,
    source: "observed",
    content,
    contentChars: content.length,
    contentLimit: 24_000,
    observedAt: "2026-12-20T00:00:00.000Z",
  };
}

function ev<T extends BridgeEvent["type"]>(
  sequence: number,
  type: T,
  payload: Extract<BridgeEvent, { type: T }>["payload"],
): BridgeEvent {
  return {
    protocolVersion: PROTOCOL_VERSION,
    runId: "run-1",
    sequence,
    timestamp: `2026-12-20T00:00:${String(sequence).padStart(2, "0")}.000Z`,
    type,
    payload,
  } as BridgeEvent;
}

describe("workflow reducer and replay", () => {
  it("applies workflow projection/artifact events idempotently across replays and sequenced duplicates", () => {
    const events: BridgeEvent[] = [
      ev(1, "workflow_artifact", artifact("a", "# first")),
      ev(2, "workflow_projection", projection("design_review")),
      ev(3, "workflow_artifact", artifact("b", "# revised")),
      ev(4, "workflow_projection", projection("execution")),
      ev(5, "workflow_report", {
        reportType: "verification",
        source: "observed",
        toolCallId: "t1",
        command: "node --test",
        suite: null,
        outcome: "passed",
        evidence: "ok",
        independentlyVerified: true,
      }),
    ];
    const store = new RunStore();
    store.applyEvent(ev(0, "connection_state", {
      connected: true,
      activeClients: 1,
      latestSequence: 5,
      oldestSequence: 1,
    }));
    for (const event of events) store.applyEvent(event);
    const first = store.getSnapshot();
    expect(first.workflowProjection?.currentPhase).toBe("execution");
    expect(first.workflowArtifacts["docs/superpowers/specs/d.md"]?.content).toBe("# revised");
    expect(first.lastSequence).toBe(5);

    // Exact replay is idempotent.
    for (const event of events) store.applyEvent(event);
    expect(store.getSnapshot().workflowProjection).toEqual(first.workflowProjection);
    expect(store.getSnapshot().workflowArtifacts).toEqual(first.workflowArtifacts);
    expect(store.getSnapshot().lastSequence).toBe(5);
  });

  it("deduplicates overlapping HTTP history and live WebSocket events via EventSequencer", () => {
    const history = [
      ev(1, "workflow_projection", projection("brainstorming")),
      ev(2, "workflow_artifact", artifact("a", "# first")),
    ];
    const live = [
      ev(3, "workflow_projection", projection("design_review")),
      ev(2, "workflow_artifact", artifact("a", "# first")),
      ev(4, "workflow_artifact", artifact("b", "# revised")),
      ev(4, "workflow_artifact", artifact("b", "# revised")),
    ];
    const sequencer = new EventSequencer(0);
    const store = new RunStore();
    for (const event of history) {
      for (const delivered of sequencer.push(event)) store.applyEvent(delivered);
    }
    // Reconnect/replay overlaps already-seen events and duplicates.
    for (const event of [...history, ...live]) {
      for (const delivered of sequencer.push(event)) store.applyEvent(delivered);
    }
    const state = store.getSnapshot();
    expect(state.lastSequence).toBe(4);
    expect(state.workflowProjection?.currentPhase).toBe("design_review");
    expect(state.workflowArtifacts["docs/superpowers/specs/d.md"]?.content).toBe("# revised");
  });

  it("resets workflow state when a replay gap changes run baseline", () => {
    const store = new RunStore();
    store.applyEvent(ev(1, "workflow_projection", projection("execution")));
    store.applyEvent(
      ev(0, "replay_gap", {
        reason: "cursor_before_oldest",
        requestedAfterSequence: 0,
        oldestSequence: 10,
        latestSequence: 12,
      }),
    );
    const state = store.getSnapshot();
    expect(state.workflowProjection).toBeNull();
    expect(state.workflowArtifacts).toEqual({});
    expect(state.lastSequence).toBe(9);
  });
});
