import {
  RELAY_LIMITS,
  type BridgeEventFor,
  type BrowserCommand,
} from "@agent-actions-console/protocol";

import type { BridgeConfig } from "../config.js";
import { LifecycleController } from "../lifecycle.js";
import { redactError } from "../redact.js";
import { LocalRun } from "../run.js";
import { RemoteClient } from "./client.js";
import { Outbox } from "./outbox.js";
import type { RemoteRunnerConfig } from "./registration.js";

export interface RemoteRunnerOptions {
  bridgeConfig: BridgeConfig;
  remoteConfig: RemoteRunnerConfig;
  env?: NodeJS.ProcessEnv;
  onLog?: (line: string) => void;
}

export interface RemoteRunnerResult {
  exitCode: number;
  runId?: string;
  finalSequence?: number;
}

export class RemoteRunner {
  private readonly bridgeConfig: BridgeConfig;
  private readonly remoteConfig: RemoteRunnerConfig;
  private readonly env: NodeJS.ProcessEnv;
  private readonly onLog: (line: string) => void;
  private readonly outbox: Outbox;
  private readonly client: RemoteClient;
  private localRun: LocalRun | null = null;
  private lifecycle: LifecycleController | null = null;
  private runId: string | undefined;
  private finalSequence: number | undefined;
  private finishedResult: RemoteRunnerResult | null = null;
  private readonly resolveStopped: (result: RemoteRunnerResult) => void;
  readonly stopped: Promise<RemoteRunnerResult>;

  constructor(options: RemoteRunnerOptions) {
    this.bridgeConfig = options.bridgeConfig;
    this.remoteConfig = options.remoteConfig;
    this.env = options.env ?? {};
    this.onLog = options.onLog ?? (() => undefined);

    let resolveStopped!: (result: RemoteRunnerResult) => void;
    this.stopped = new Promise<RemoteRunnerResult>((resolve) => {
      resolveStopped = resolve;
    });
    this.resolveStopped = resolveStopped;

    this.outbox = new Outbox({
      maxEvents: this.remoteConfig.outboxMaxEvents,
      maxBytes: this.remoteConfig.outboxMaxBytes,
      onOverflow: (message) => this.handleOutboxOverflow(message),
    });

    this.client = new RemoteClient({
      url: this.remoteConfig.runnerSocketUrl,
      token: this.remoteConfig.runnerToken,
      registration: this.remoteConfig.registration,
      outbox: this.outbox,
      reconnectBaseDelayMs: this.remoteConfig.reconnectBaseDelayMs,
      reconnectMaxDelayMs: this.remoteConfig.reconnectMaxDelayMs,
      initialHeartbeatIntervalMs: this.remoteConfig.heartbeatIntervalMs,
      onRegistered: (info) => this.handleRegistered(info.runId, info.firstRegistration),
      onCommand: (command) => this.handleCommand(command),
      onFatalError: (error) => {
        this.log(`Runner connection rejected (${error.code}): ${error.message}`);
        this.finish({ exitCode: 1, ...(this.runId !== undefined ? { runId: this.runId } : {}) });
      },
      onDisconnect: () => {
        this.log("Runner connection lost; reconnecting without stopping Pi");
      },
      onError: (message) => this.log(message),
    });
  }

  get currentRunId(): string | undefined {
    return this.runId;
  }

  start(): void {
    this.client.start();
  }

  async cancel(reason = "cancelled"): Promise<RemoteRunnerResult> {
    if (this.finishedResult) return this.finishedResult;
    if (this.lifecycle) {
      this.lifecycle.recordActivity();
      await this.lifecycle.cancel(reason);
      return this.stopped;
    }
    this.finish({ exitCode: 0 });
    return this.stopped;
  }

  private handleRegistered(runId: string, firstRegistration: boolean): void {
    if (this.runId !== undefined && this.runId !== runId) {
      this.finish({ exitCode: 1, runId: this.runId });
      return;
    }
    this.runId = runId;
    if (!firstRegistration && this.localRun) return;
    if (this.localRun) return;

    const run = new LocalRun({
      config: this.bridgeConfig,
      runId,
      env: this.env,
      workflow: {
        detachedCi: true,
        executionMode: this.remoteConfig.registration.executionMode ?? "inline",
        finishPublishEnabled: this.remoteConfig.finishPublishEnabled,
        companionConfigured: this.bridgeConfig.companionExtensionConfigured,
      },
      onShutdownRequested: () => {
        void this.handleShutdownRequested();
      },
      beforeShutdown: async (activeRun) => {
        await this.lifecycle?.prepareNormalShutdown(activeRun);
      },
    });
    this.localRun = run;
    const lifecycle = new LifecycleController({
      run,
      artifactDir: this.remoteConfig.artifactDir,
      inactivityTimeoutMs: this.remoteConfig.inactivityTimeoutMs,
      settleTimeoutMs: this.remoteConfig.settleTimeoutMs,
      env: this.env,
      onFinalized: (event) => this.handleFinalized(event),
      onError: (message) => this.log(message),
    });
    this.lifecycle = lifecycle;

    run.subscribe((event) => {
      this.outbox.enqueue(event);
      this.client.flushOutbox();
    });
    lifecycle.start();

    // Include the initial run_state event emitted in the LocalRun constructor.
    for (const event of run.eventsSnapshot()) {
      this.outbox.enqueue(event);
    }
    this.client.flushOutbox();
    this.log(`Runner registered (runId=${runId})`);
  }

  private handleCommand(command: BrowserCommand): void {
    const run = this.localRun;
    if (!run) return;
    this.lifecycle?.recordActivity();
    // LocalRun serializes command lanes internally; do not await long-running
    // commands such as a prompt whose response waits on a dialog.
    void run.handleClientMessage(JSON.stringify(command)).catch((error: unknown) => {
      this.log(`Command handling error: ${redactError(error, 500, this.env)}`);
    });
  }

  private async handleShutdownRequested(): Promise<void> {
    if (!this.lifecycle) {
      this.finish({ exitCode: 0, ...(this.runId !== undefined ? { runId: this.runId } : {}) });
      return;
    }
    await this.lifecycle.finalizeAfterShutdown().catch(() => null);
  }

  private handleFinalized(event: BridgeEventFor<"run_finalized">): void {
    if (this.finishedResult) return;
    this.finalSequence = event.sequence;
    const status = event.payload.status;
    // The LocalRun subscription enqueues this event synchronously before the
    // lifecycle callback reaches here.
    void (async () => {
      const acked = await this.outbox.waitForAck(event.sequence, this.remoteConfig.finalAckTimeoutMs);
      if (!acked) {
        this.log("Final run event was not acknowledged before timeout");
      } else {
        this.log(`Run finalized (${status}); terminal event persisted`);
      }
      this.finish({
        exitCode: acked && status !== "failed" ? 0 : 1,
        ...(this.runId !== undefined ? { runId: this.runId } : {}),
        finalSequence: event.sequence,
      });
    })();
    this.lifecycle?.dispose();
  }

  private handleOutboxOverflow(message: string): void {
    this.log(message);
    if (this.lifecycle) {
      void this.lifecycle.failRun("outbox_overflow", message);
    } else {
      this.finish({ exitCode: 1, ...(this.runId !== undefined ? { runId: this.runId } : {}) });
    }
  }

  private finish(result: RemoteRunnerResult): void {
    if (this.finishedResult) return;
    this.finishedResult = result;
    this.client.stop();
    this.lifecycle?.dispose();
    this.resolveStopped(result);
  }

  private log(line: string): void {
    this.onLog(line);
  }
}

export const REMOTE_LIMITS = RELAY_LIMITS;
