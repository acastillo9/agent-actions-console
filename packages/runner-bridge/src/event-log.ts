import {
  EVENT_LIMITS,
  type BridgeEvent,
} from "@agent-actions-console/protocol";

export interface EventLogOptions {
  maxEvents?: number;
  maxBytes?: number;
}

export interface EventLogReplay {
  events: BridgeEvent[];
  /** True when events after the cursor were evicted before replay. */
  gap: boolean;
  oldestSequence: number | null;
  latestSequence: number;
}

/**
 * Bounded, strictly ordered in-memory event log.
 * Events are assigned a monotonic sequence by the run before being appended.
 */
export class EventLog {
  private readonly maxEvents: number;
  private readonly maxBytes: number;
  private entries: Array<{ event: BridgeEvent; bytes: number }> = [];
  private totalBytes = 0;
  private latest = 0;
  private droppedAny = false;

  constructor(options: EventLogOptions = {}) {
    this.maxEvents = Math.max(1, options.maxEvents ?? EVENT_LIMITS.maxReplayEvents);
    this.maxBytes = Math.max(1, options.maxBytes ?? EVENT_LIMITS.maxReplayBytes);
  }

  append(event: BridgeEvent): void {
    if (!Number.isInteger(event.sequence) || event.sequence < 1) {
      throw new RangeError("Logged events must have a positive integer sequence");
    }
    if (event.sequence !== this.latest + 1) {
      throw new RangeError(
        `Event sequence must be monotonically increasing: expected ${this.latest + 1}, got ${event.sequence}`,
      );
    }
    this.latest = event.sequence;
    const bytes = byteLength(JSON.stringify(event));
    this.entries.push({ event, bytes });
    this.totalBytes += bytes;
    while (
      this.entries.length > 1 &&
      (this.entries.length > this.maxEvents || this.totalBytes > this.maxBytes)
    ) {
      const removed = this.entries.shift();
      if (removed) {
        this.totalBytes -= removed.bytes;
        this.droppedAny = true;
      }
    }
  }

  get latestSequence(): number {
    return this.latest;
  }

  get oldestSequence(): number | null {
    return this.entries[0]?.event.sequence ?? null;
  }

  get length(): number {
    return this.entries.length;
  }

  get sizeBytes(): number {
    return this.totalBytes;
  }

  eventsAfter(afterSequence: number): EventLogReplay {
    const oldestSequence = this.oldestSequence;
    const events = this.entries
      .filter((entry) => entry.event.sequence > afterSequence)
      .map((entry) => entry.event);
    let gap = false;
    if (this.droppedAny) {
      const firstNeeded = afterSequence + 1;
      if (oldestSequence === null) {
        gap = afterSequence < this.latest;
      } else {
        gap = firstNeeded < oldestSequence;
      }
    }
    return { events, gap, oldestSequence, latestSequence: this.latest };
  }

  allEvents(): BridgeEvent[] {
    return this.entries.map((entry) => entry.event);
  }
}

function byteLength(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}
