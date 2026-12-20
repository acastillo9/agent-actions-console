import type { BridgeEvent } from "@agent-actions-console/protocol";

const MAX_BUFFERED_EVENTS = 5_000;

/**
 * Orders logged events by per-run sequence and removes duplicates. This makes
 * reconnect replay safe even when live events race ahead of replayed history.
 */
export class EventSequencer {
  private nextSequence: number;
  private readonly buffer = new Map<number, BridgeEvent>();

  constructor(initialBaseline = 0) {
    this.nextSequence = initialBaseline + 1;
  }

  reset(baseline: number): void {
    this.nextSequence = Math.max(0, baseline) + 1;
    this.buffer.clear();
  }

  get baseline(): number {
    return this.nextSequence - 1;
  }

  push(event: BridgeEvent): BridgeEvent[] {
    if (event.sequence < this.nextSequence) return [];
    this.buffer.set(event.sequence, event);
    if (this.buffer.size > MAX_BUFFERED_EVENTS) {
      const oldest = Math.min(...this.buffer.keys());
      if (oldest > this.nextSequence) {
        this.buffer.clear();
        return [];
      }
    }

    const delivered: BridgeEvent[] = [];
    for (;;) {
      const next = this.buffer.get(this.nextSequence);
      if (!next) break;
      this.buffer.delete(this.nextSequence);
      delivered.push(next);
      this.nextSequence += 1;
    }
    return delivered;
  }
}
