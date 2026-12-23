import { describe, expect, it } from "vitest";
import { PROTOCOL_VERSION, type BridgeEvent } from "@agent-actions-console/protocol";
import { Outbox } from "../../src/remote/outbox.js";

function event(sequence: number, message = `event-${sequence}`): BridgeEvent {
  return {
    protocolVersion: PROTOCOL_VERSION,
    runId: "run-1",
    sequence,
    timestamp: new Date(1_700_000_000_000 + sequence * 1000).toISOString(),
    type: "diagnostic",
    payload: { level: "info", source: "process", message },
  };
}

describe("runner outbox", () => {
  it("tracks unacknowledged events and drops acknowledged prefixes", () => {
    const outbox = new Outbox();
    expect(outbox.enqueue(event(1))).toBe(true);
    expect(outbox.enqueue(event(2))).toBe(true);
    expect(outbox.enqueue(event(1))).toBe(true); // duplicate same sequence
    expect(outbox.pendingCount).toBe(2);
    expect(outbox.pendingEvents().map((item) => item.sequence)).toEqual([1, 2]);

    outbox.acknowledge(1);
    expect(outbox.lastAckedSequence).toBe(1);
    expect(outbox.pendingEvents().map((item) => item.sequence)).toEqual([2]);
    // Late/duplicate events at or below the ack baseline are ignored.
    expect(outbox.enqueue(event(1, "late"))).toBe(true);
    expect(outbox.pendingEvents().map((item) => item.sequence)).toEqual([2]);
    outbox.acknowledge(1);
    expect(outbox.lastAckedSequence).toBe(1);
    outbox.acknowledge(2);
    expect(outbox.pendingCount).toBe(0);
    expect(outbox.pendingBytes).toBe(0);
  });

  it("resyncs to the control plane's durable high-water mark", () => {
    const outbox = new Outbox();
    for (let i = 1; i <= 4; i += 1) outbox.enqueue(event(i));
    outbox.resync(2);
    expect(outbox.lastAckedSequence).toBe(2);
    expect(outbox.pendingEvents().map((item) => item.sequence)).toEqual([3, 4]);
    // A lower persisted mark never lowers the local baseline.
    outbox.resync(1);
    expect(outbox.lastAckedSequence).toBe(2);
  });

  it("bounds memory and reports overflow exactly once", () => {
    const overflowMessages: string[] = [];
    const outbox = new Outbox({ maxEvents: 2, onOverflow: (message) => overflowMessages.push(message) });
    expect(outbox.enqueue(event(1))).toBe(true);
    expect(outbox.enqueue(event(2))).toBe(true);
    expect(outbox.enqueue(event(3))).toBe(false);
    expect(outbox.isOverflowed).toBe(true);
    expect(outbox.pendingCount).toBe(2);
    expect(outbox.enqueue(event(4))).toBe(false);
    expect(overflowMessages).toHaveLength(1);

    const byteBounded = new Outbox({ maxBytes: 1_024 });
    expect(byteBounded.enqueue(event(1, "x".repeat(100)))).toBe(true);
    expect(byteBounded.enqueue(event(2, "x".repeat(2_000)))).toBe(false);
    expect(byteBounded.pendingBytes).toBeLessThanOrEqual(1_024);
  });

  it("resolves waiters on ack or timeout", async () => {
    const outbox = new Outbox();
    outbox.enqueue(event(1));
    outbox.enqueue(event(2));
    const wait1 = outbox.waitForAck(1, 500);
    outbox.acknowledge(2);
    await expect(wait1).resolves.toBe(true);
    outbox.enqueue(event(3));
    await expect(outbox.waitForAck(3, 30)).resolves.toBe(false);
    await expect(outbox.waitForAck(2, 10)).resolves.toBe(true);
  });

  it("preserves a pending run_finalized event across resync until it is explicitly acknowledged", () => {
    const outbox = new Outbox();
    const finalEvent: BridgeEvent = {
      protocolVersion: PROTOCOL_VERSION,
      runId: "run-1",
      sequence: 2,
      timestamp: new Date(1_700_000_002_000).toISOString(),
      type: "run_finalized",
      payload: {
        status: "completed",
        reason: "normal_completion",
        summary: "done",
        branch: null,
        pullRequest: null,
        artifacts: [],
        error: null,
      },
    };
    outbox.enqueue(event(1));
    outbox.enqueue(finalEvent);
    outbox.resync(3);
    expect(outbox.lastAckedSequence).toBe(1);
    expect(outbox.pendingEvents().map((item) => item.sequence)).toEqual([2]);
    expect(outbox.pendingEvents()[0]?.type).toBe("run_finalized");
    outbox.acknowledge(2);
    expect(outbox.pendingCount).toBe(0);
    expect(outbox.lastAckedSequence).toBe(2);
  });
});
