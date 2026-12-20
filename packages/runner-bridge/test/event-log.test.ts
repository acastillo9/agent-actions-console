import { describe, expect, it } from "vitest";
import { PROTOCOL_VERSION, type BridgeEvent } from "@agent-actions-console/protocol";
import { EventLog } from "../src/event-log.js";

function diagnosticEvent(sequence: number, message = "x"): BridgeEvent {
  return {
    protocolVersion: PROTOCOL_VERSION,
    runId: "run-1",
    sequence,
    timestamp: "2026-12-20T00:00:00.000Z",
    type: "diagnostic",
    payload: { level: "info", source: "stderr", message },
  };
}

describe("EventLog", () => {
  it("stores strictly ordered events and replays only later events", () => {
    const log = new EventLog({ maxEvents: 10 });
    for (let sequence = 1; sequence <= 5; sequence += 1) log.append(diagnosticEvent(sequence));
    expect(log.latestSequence).toBe(5);
    expect(log.oldestSequence).toBe(1);

    const replay = log.eventsAfter(2);
    expect(replay.gap).toBe(false);
    expect(replay.events.map((event) => event.sequence)).toEqual([3, 4, 5]);

    const all = log.eventsAfter(0);
    expect(all.events.map((event) => event.sequence)).toEqual([1, 2, 3, 4, 5]);
    expect(log.eventsAfter(5).events).toEqual([]);
  });

  it("rejects non-monotonic or non-positive sequences", () => {
    const log = new EventLog();
    expect(() => log.append(diagnosticEvent(0))).toThrow(RangeError);
    log.append(diagnosticEvent(1));
    expect(() => log.append(diagnosticEvent(3))).toThrow(RangeError);
    expect(() => log.append(diagnosticEvent(1))).toThrow(RangeError);
  });

  it("bounds by event count and reports a replay gap", () => {
    const log = new EventLog({ maxEvents: 3 });
    for (let sequence = 1; sequence <= 6; sequence += 1) log.append(diagnosticEvent(sequence));
    expect(log.length).toBe(3);
    expect(log.oldestSequence).toBe(4);
    expect(log.latestSequence).toBe(6);

    expect(log.eventsAfter(3)).toMatchObject({ gap: false });
    expect(log.eventsAfter(3).events.map((event) => event.sequence)).toEqual([4, 5, 6]);

    const fromStart = log.eventsAfter(0);
    expect(fromStart.gap).toBe(true);
    expect(fromStart.events.map((event) => event.sequence)).toEqual([4, 5, 6]);

    const fromTwo = log.eventsAfter(2);
    expect(fromTwo.gap).toBe(true);
  });

  it("bounds by bytes while keeping at least the newest event", () => {
    const log = new EventLog({ maxEvents: 100, maxBytes: 400 });
    for (let sequence = 1; sequence <= 20; sequence += 1) {
      log.append(diagnosticEvent(sequence, "y".repeat(120)));
    }
    expect(log.latestSequence).toBe(20);
    expect(log.eventsAfter(0).events.some((event) => event.sequence === 20)).toBe(true);
    expect(log.length).toBeLessThan(20);
    expect(log.eventsAfter(0).gap).toBe(true);
  });
});
