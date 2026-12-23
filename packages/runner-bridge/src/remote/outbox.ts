import type { BridgeEvent } from "@agent-actions-console/protocol";

export interface OutboxOptions {
  maxEvents?: number;
  maxBytes?: number;
  onOverflow?: (message: string) => void;
}

interface PendingEntry {
  event: BridgeEvent;
  bytes: number;
}

interface AckWaiter {
  sequence: number;
  resolve: (acked: boolean) => void;
  timer: ReturnType<typeof setTimeout>;
}

export class Outbox {
  private readonly maxEvents: number;
  private readonly maxBytes: number;
  private readonly onOverflow?: (message: string) => void;
  private readonly pending = new Map<number, PendingEntry>();
  private readonly waiters = new Set<AckWaiter>();
  private totalBytes = 0;
  private lastAcked = 0;
  private overflowed = false;

  constructor(options: OutboxOptions = {}) {
    this.maxEvents = Math.max(1, options.maxEvents ?? 10_000);
    this.maxBytes = Math.max(1_024, options.maxBytes ?? 32 * 1024 * 1024);
    if (options.onOverflow) this.onOverflow = options.onOverflow;
  }

  get lastAckedSequence(): number {
    return this.lastAcked;
  }

  get pendingCount(): number {
    return this.pending.size;
  }

  get pendingBytes(): number {
    return this.totalBytes;
  }

  get isOverflowed(): boolean {
    return this.overflowed;
  }

  get oldestPendingSequence(): number | null {
    let oldest: number | null = null;
    for (const sequence of this.pending.keys()) {
      if (oldest === null || sequence < oldest) oldest = sequence;
    }
    return oldest;
  }

  enqueue(event: BridgeEvent): boolean {
    if (this.overflowed) return false;
    if (event.sequence <= this.lastAcked) return true;
    const serialized = JSON.stringify(event);
    const bytes = Buffer.byteLength(serialized, "utf8");
    const existing = this.pending.get(event.sequence);
    if (!existing) {
      if (
        this.pending.size + 1 > this.maxEvents ||
        this.totalBytes + bytes > this.maxBytes
      ) {
        this.overflowed = true;
        this.onOverflow?.(
          `Runner outbox exceeded its bounds (${this.maxEvents} events / ${this.maxBytes} bytes)`,
        );
        return false;
      }
      this.pending.set(event.sequence, { event, bytes });
      this.totalBytes += bytes;
    } else {
      this.totalBytes -= existing.bytes;
      this.pending.set(event.sequence, { event, bytes });
      this.totalBytes += bytes;
      if (this.totalBytes > this.maxBytes) {
        this.overflowed = true;
        this.onOverflow?.(
          `Runner outbox exceeded its bounds (${this.maxEvents} events / ${this.maxBytes} bytes)`,
        );
        return false;
      }
    }
    return true;
  }

  acknowledge(sequence: number): void {
    if (!Number.isInteger(sequence) || sequence <= this.lastAcked) return;
    this.lastAcked = sequence;
    for (const [seq, entry] of this.pending) {
      if (seq <= sequence) {
        this.pending.delete(seq);
        this.totalBytes -= entry.bytes;
      }
    }
    for (const waiter of [...this.waiters]) {
      if (this.lastAcked >= waiter.sequence) {
        this.waiters.delete(waiter);
        clearTimeout(waiter.timer);
        waiter.resolve(true);
      }
    }
  }

  /**
   * Advances the acknowledged baseline using the control plane's durable
   * high-water mark after a reconnect, dropping events already persisted. A
   * pending `run_finalized` event is preserved until its explicit
   * acknowledgment with the canonical accepted outcome arrives, so reconnect
   * retries the final event idempotently instead of losing the outcome.
   */
  resync(lastPersistedSequence: number): void {
    if (!Number.isInteger(lastPersistedSequence) || lastPersistedSequence <= this.lastAcked) {
      return;
    }
    const pendingFinal = [...this.pending.entries()].find(
      ([sequence, entry]) =>
        sequence <= lastPersistedSequence && entry.event.type === "run_finalized",
    );
    if (pendingFinal === undefined) {
      this.acknowledge(lastPersistedSequence);
      // Defensive: pending entries at or below the baseline must never be resent.
      for (const [seq, entry] of this.pending) {
        if (seq <= this.lastAcked) {
          this.pending.delete(seq);
          this.totalBytes -= entry.bytes;
        }
      }
      return;
    }
    const [finalSequence] = pendingFinal;
    const baseline = Math.min(lastPersistedSequence, finalSequence - 1);
    this.acknowledge(baseline);
    for (const [seq, entry] of [...this.pending]) {
      if (seq <= lastPersistedSequence && seq !== finalSequence) {
        this.pending.delete(seq);
        this.totalBytes -= entry.bytes;
      }
    }
  }

  pendingEvents(): BridgeEvent[] {
    return [...this.pending.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([, entry]) => entry.event);
  }

  hasPending(sequence: number): boolean {
    return this.pending.has(sequence);
  }

  waitForAck(sequence: number, timeoutMs: number): Promise<boolean> {
    if (this.lastAcked >= sequence) return Promise.resolve(true);
    if (timeoutMs <= 0) return Promise.resolve(false);
    return new Promise<boolean>((resolve) => {
      const waiter: AckWaiter = {
        sequence,
        resolve,
        timer: setTimeout(() => {
          this.waiters.delete(waiter);
          resolve(false);
        }, timeoutMs),
      };
      this.waiters.add(waiter);
    });
  }
}
