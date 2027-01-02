import type { BridgeEvent, ControlToRunnerFrame, RunTimer } from "@agent-actions-console/protocol";

export interface RunnerConnection {
  readonly connectionId: string;
  readonly runId: string;
  readonly socket: { readyState: number; terminate: () => void; close: (code?: number, reason?: string) => void };
  readonly readyForCommands?: boolean;
  isAlive: boolean;
  lastSeenAt: number;
  timer?: { reason: RunTimer["reason"]; expiresAt: number };
  send(frame: ControlToRunnerFrame): boolean;
  close(code: number, reason: string): void;
}

export interface OperatorConnection {
  readonly connectionId: string;
  readonly runId: string;
  deliverLive(event: BridgeEvent): void;
}

export interface RegisterRunnerResult {
  ok: boolean;
  existing?: RunnerConnection;
}

/**
 * In-memory active connection registry. One runner writer per run attempt;
 * operator sockets are keyed by the run they are bound to.
 */
export class RunRegistry {
  private readonly runners = new Map<string, RunnerConnection>();
  private readonly operators = new Map<string, Set<OperatorConnection>>();

  getRunner(runId: string): RunnerConnection | undefined {
    return this.runners.get(runId);
  }

  registerRunner(connection: RunnerConnection): RegisterRunnerResult {
    const existing = this.runners.get(connection.runId);
    if (existing) return { ok: false, existing };
    this.runners.set(connection.runId, connection);
    return { ok: true };
  }

  unregisterRunner(connection: RunnerConnection): boolean {
    if (this.runners.get(connection.runId) !== connection) return false;
    this.runners.delete(connection.runId);
    return true;
  }

  addOperator(connection: OperatorConnection): void {
    let set = this.operators.get(connection.runId);
    if (!set) {
      set = new Set();
      this.operators.set(connection.runId, set);
    }
    set.add(connection);
  }

  removeOperator(connection: OperatorConnection): void {
    const set = this.operators.get(connection.runId);
    if (!set) return;
    set.delete(connection);
    if (set.size === 0) this.operators.delete(connection.runId);
  }

  operatorCount(runId: string): number {
    return this.operators.get(runId)?.size ?? 0;
  }

  broadcast(runId: string, event: BridgeEvent): void {
    const set = this.operators.get(runId);
    if (!set) return;
    for (const operator of [...set]) {
      try {
        operator.deliverLive(event);
      } catch {
        // A slow or broken operator must never affect persistence or Pi draining.
      }
    }
  }

  runnersSnapshot(): RunnerConnection[] {
    return [...this.runners.values()];
  }

  allOperators(): OperatorConnection[] {
    const result: OperatorConnection[] = [];
    for (const set of this.operators.values()) {
      for (const op of set) result.push(op);
    }
    return result;
  }
}
