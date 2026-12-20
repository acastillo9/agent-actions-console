import { describe, expect, it } from "vitest";
import { PROTOCOL_VERSION, type BridgeEvent } from "@agent-actions-console/protocol";
import { EventSequencer } from "./sequence";

function event(sequence: number, message = `m${sequence}`): BridgeEvent {
  return {
    protocolVersion: PROTOCOL_VERSION,
    runId: "run-1",
    sequence,
    timestamp: "2026-12-20T00:00:00.000Z",
    type: "diagnostic",
    payload: { level: "info", source: "stderr", message },
  };
}

describe("EventSequencer", () => {
  it("orders out-of-order events and drops duplicates", () => {
    const sequencer = new EventSequencer(0);
    expect(sequencer.push(event(2))).toEqual([]);
    expect(sequencer.push(event(1)).map((e) => e.sequence)).toEqual([1, 2]);
    expect(sequencer.push(event(2))).toEqual([]);
    expect(sequencer.push(event(1))).toEqual([]);
    expect(sequencer.push(event(4))).toEqual([]);
    expect(sequencer.push(event(3)).map((e) => e.sequence)).toEqual([3, 4]);
    expect(sequencer.baseline).toBe(4);
  });

  it("buffers live events that race ahead of replay", () => {
    const sequencer = new EventSequencer(10);
    expect(sequencer.push(event(13))).toEqual([]);
    expect(sequencer.push(event(12))).toEqual([]);
    expect(sequencer.push(event(11)).map((e) => e.sequence)).toEqual([11, 12, 13]);
    expect(sequencer.push(event(9))).toEqual([]);
  });

  it("resets to a new baseline after a replay gap", () => {
    const sequencer = new EventSequencer(0);
    sequencer.push(event(1));
    sequencer.push(event(3));
    sequencer.reset(4);
    expect(sequencer.baseline).toBe(4);
    expect(sequencer.push(event(3))).toEqual([]);
    expect(sequencer.push(event(5)).map((e) => e.sequence)).toEqual([5]);
  });
});
