import {
  CHECKPOINT_LIMITS,
  RELAY_LIMITS,
  type BridgeEventFor,
  type BrowserCommand,
  type CheckpointResumeDescriptor,
  type CheckpointSummary,
  type CheckpointVersions,
  type FactoryVerificationException,
  type SupervisionPolicy,
} from "@agent-actions-console/protocol";

import { createRunnerOidcAuthProvider } from "../auth/oidc.js";
import { BRIDGE_VERSION, decodeCheckpointArtifacts } from "../checkpoint.js";
import type { BridgeConfig } from "../config.js";
import { LifecycleController } from "../lifecycle.js";
import { redactError } from "../redact.js";
import { LocalRun, type CheckpointContext } from "../run.js";
import { RemoteClient, type RemoteClientRegistrationInfo } from "./client.js";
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

function decodeDownloadArtifacts(value: unknown): Array<{ name: string; data: string }> {
  if (!Array.isArray(value) || value.length === 0 || value.length > CHECKPOINT_LIMITS.maxArtifacts) {
    throw new Error("Checkpoint download artifact list is invalid");
  }
  const result: Array<{ name: string; data: string }> = [];
  for (const item of value) {
    if (typeof item !== "object" || item === null) {
      throw new Error("Checkpoint download artifact entry is invalid");
    }
    const record = item as Record<string, unknown>;
    if (typeof record.name !== "string" || typeof record.data !== "string") {
      throw new Error("Checkpoint download artifact entry is invalid");
    }
    result.push({ name: record.name, data: record.data });
  }
  return result;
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
  private supervisionPolicy: SupervisionPolicy;
  private verificationException: FactoryVerificationException | null = null;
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
    this.supervisionPolicy = this.remoteConfig.registration.supervisionPolicy ?? "legacy";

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

    const authProvider = createRunnerOidcAuthProvider({
      ...(this.remoteConfig.oidcToken !== undefined
        ? { staticToken: this.remoteConfig.oidcToken }
        : {}),
      ...(this.remoteConfig.oidcRequestUrl !== undefined
        ? { requestUrl: this.remoteConfig.oidcRequestUrl }
        : {}),
      ...(this.remoteConfig.oidcRequestToken !== undefined
        ? { requestToken: this.remoteConfig.oidcRequestToken }
        : {}),
      ...(this.remoteConfig.oidcAudience !== undefined
        ? { audience: this.remoteConfig.oidcAudience }
        : {}),
    });

    this.client = new RemoteClient({
      url: this.remoteConfig.runnerSocketUrl,
      ...(this.remoteConfig.runnerToken !== undefined
        ? { token: this.remoteConfig.runnerToken }
        : {}),
      ...(authProvider !== undefined ? { authProvider } : {}),
      registration: this.remoteConfig.registration,
      outbox: this.outbox,
      reconnectBaseDelayMs: this.remoteConfig.reconnectBaseDelayMs,
      reconnectMaxDelayMs: this.remoteConfig.reconnectMaxDelayMs,
      initialHeartbeatIntervalMs: this.remoteConfig.heartbeatIntervalMs,
      onRegistered: (info) => this.handleRegistered(info),
      onCommand: (command) => this.handleCommand(command),
      onPolicy: (policy) => {
        this.supervisionPolicy = policy.supervisionPolicy;
        this.verificationException = policy.verificationException;
        this.lifecycle?.updateRunnerPolicy(policy);
      },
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

  private checkpointVersions(): CheckpointVersions {
    return {
      bridge: BRIDGE_VERSION,
      pi:
        typeof this.env.RUN_PI_VERSION === "string" && this.env.RUN_PI_VERSION.length > 0
          ? this.env.RUN_PI_VERSION
          : null,
      superpowers:
        typeof this.env.RUN_SUPERPOWERS_COMMIT === "string" &&
        this.env.RUN_SUPERPOWERS_COMMIT.length > 0
          ? this.env.RUN_SUPERPOWERS_COMMIT
          : null,
      companion: this.bridgeConfig.companionExtensionConfigured
        ? (typeof this.env.RUN_COMPANION_VERSION === "string" &&
          this.env.RUN_COMPANION_VERSION.length > 0
            ? this.env.RUN_COMPANION_VERSION
            : BRIDGE_VERSION)
        : null,
    };
  }

  private checkpointContext(resume: CheckpointResumeDescriptor | undefined): CheckpointContext {
    const registration = this.remoteConfig.registration;
    return {
      repository: registration.repository,
      baseSha: resume !== undefined ? resume.checkpoint.baseSha : registration.sha,
      lineage:
        resume !== undefined
          ? [...resume.checkpoint.lineage, resume.checkpoint.sourceRunId].slice(
              -CHECKPOINT_LIMITS.maxLineage,
            )
          : [],
      versions: this.checkpointVersions(),
      model: registration.model ?? this.bridgeConfig.model ?? null,
    };
  }

  private handleRegistered(info: RemoteClientRegistrationInfo): void {
    if (this.runId !== undefined && this.runId !== info.runId) {
      this.finish({ exitCode: 1, runId: this.runId });
      return;
    }
    this.runId = info.runId;
    if (!info.firstRegistration && this.localRun) return;
    if (this.localRun) return;

    const resume = info.firstRegistration ? info.resume : undefined;
    const run = new LocalRun({
      config: this.bridgeConfig,
      runId: info.runId,
      env: this.env,
      workflow: {
        detachedCi: true,
        executionMode: this.remoteConfig.registration.executionMode ?? "inline",
        finishPublishEnabled: this.remoteConfig.finishPublishEnabled,
        companionConfigured: this.bridgeConfig.companionExtensionConfigured,
      },
      checkpointContext: this.checkpointContext(resume),
      checkpointUploader: (summary, artifacts) => this.uploadCheckpoint(summary, artifacts),
      checkpointDownloader: (checkpoint) => this.downloadCheckpoint(checkpoint),
      ...(resume !== undefined ? { resume } : {}),
      onShutdownRequested: () => {
        void this.handleShutdownRequested();
      },
      onCheckpointRequested: (summary) => {
        void this.lifecycle?.finalizeCheckpointed(summary).catch((error: unknown) => {
          this.log(`Checkpoint finalization error: ${redactError(error, 500, this.env)}`);
        });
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
      awaitingHumanTimeoutMs: this.remoteConfig.awaitingHumanTimeoutMs,
      deadlineMs: this.remoteConfig.deadlineMs,
      settleTimeoutMs: this.remoteConfig.settleTimeoutMs,
      startMode: this.remoteConfig.registration.startMode ?? "manual",
      supervisionPolicy: this.supervisionPolicy,
      verificationException: this.verificationException,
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
    this.log(`Runner registered (runId=${info.runId})`);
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

  private async runnerFetch(path: string, init: RequestInit, timeoutMs: number): Promise<unknown> {
    const token = this.client.getSessionToken();
    if (token === undefined || token.length === 0) {
      throw new Error("Runner session is not established");
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref?.();
    let response: Response;
    try {
      response = await fetch(`${this.remoteConfig.controlPlaneUrl}${path}`, {
        ...init,
        headers: {
          Accept: "application/json",
          Authorization: `Bearer ${token}`,
          ...(init.body !== undefined ? { "Content-Type": "application/json" } : {}),
          ...(init.headers ?? {}),
        },
        signal: controller.signal,
      });
    } catch {
      throw new Error("Control-plane checkpoint request failed");
    } finally {
      clearTimeout(timer);
    }
    if (!response.ok) {
      let code = "";
      try {
        const body = (await response.json()) as { error?: unknown };
        if (typeof body.error === "string") code = ` ${body.error.slice(0, 64)}`;
      } catch {
        // Ignore error body.
      }
      throw new Error(`Control-plane checkpoint request failed (HTTP ${response.status}${code})`);
    }
    try {
      return await response.json();
    } catch {
      throw new Error("Control-plane checkpoint response was invalid JSON");
    }
  }

  private async uploadCheckpoint(
    summary: CheckpointSummary,
    artifacts: Array<{ name: string; data: Buffer }>,
  ): Promise<void> {
    let total = 0;
    const encodedArtifacts = artifacts.map((artifact) => {
      total += artifact.data.byteLength;
      return { name: artifact.name, data: artifact.data.toString("base64") };
    });
    if (total > CHECKPOINT_LIMITS.maxTotalBytes) {
      throw new Error("Checkpoint payload exceeds the size limit");
    }
    await this.runnerFetch(
      `/api/runner/checkpoints/${summary.checkpointId}`,
      {
        method: "PUT",
        body: JSON.stringify({ summary, artifacts: encodedArtifacts }),
      },
      60_000,
    );
  }

  private async downloadCheckpoint(checkpoint: CheckpointSummary): Promise<Record<string, Buffer>> {
    const body = await this.runnerFetch(
      `/api/runner/checkpoints/${checkpoint.checkpointId}`,
      { method: "GET" },
      60_000,
    );
    if (typeof body !== "object" || body === null) {
      throw new Error("Checkpoint download response is invalid");
    }
    const record = body as Record<string, unknown>;
    const artifacts = decodeDownloadArtifacts(record.artifacts);
    return decodeCheckpointArtifacts(checkpoint, artifacts);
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
