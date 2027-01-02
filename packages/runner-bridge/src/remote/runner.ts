import { isDeepStrictEqual } from "node:util";
import {
  CHECKPOINT_LIMITS,
  PUBLICATION_LIMITS,
  RELAY_LIMITS,
  finalizedOutcomeFromPayload,
  type AcceptedFinalOutcome,
  type BridgeEventFor,
  type BrowserCommand,
  type CheckpointResumeDescriptor,
  type CheckpointSummary,
  type CheckpointVersions,
  type FactoryVerificationException,
  type PublicationFailure,
  type PublicationPolicy,
  type RunnerPublicationUpdate,
  type SupervisionPolicy,
  type ThinkingLevel,
} from "@agent-actions-console/protocol";

import { createRunnerOidcAuthProvider } from "../auth/oidc.js";
import { BRIDGE_VERSION, decodeCheckpointArtifacts } from "../checkpoint.js";
import type { BridgeConfig } from "../config.js";
import { LifecycleController } from "../lifecycle.js";
import {
  PublicationCaptureError,
  capturePublicationCandidate,
  createPublicationBundle,
  publicationCandidateHash,
  prepareFollowupBranch,
  type PublicationCaptureInput,
} from "../publication.js";
import { redactError } from "../redact.js";
import { LocalRun, type CheckpointContext } from "../run.js";
import { RemoteClient, type RemoteClientRegistrationInfo } from "./client.js";
import { Outbox } from "./outbox.js";
import type { RemoteRunnerConfig } from "./registration.js";

/**
 * The CLI parses --model as a remote registration field, not a local bridge
 * flag. Apply that authoritative dispatched model to the bridge configuration
 * so LocalRun passes it to the spawned Pi process via buildPiArgs().
 */
export function bridgeConfigWithRegistrationModel(
  config: BridgeConfig,
  model: string | undefined,
  thinkingLevel?: ThinkingLevel,
): BridgeConfig {
  const nextModel = model !== undefined && model.length > 0 ? model : config.model;
  const nextThinking = thinkingLevel ?? config.thinkingLevel;
  if (nextModel === config.model && nextThinking === config.thinkingLevel) return config;
  return {
    ...config,
    ...(nextModel !== undefined ? { model: nextModel } : {}),
    ...(nextThinking !== undefined ? { thinkingLevel: nextThinking } : {}),
  };
}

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

function canonicalOutcomeValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => canonicalOutcomeValue(item));
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return Object.fromEntries(
      Object.keys(record)
        .sort()
        .map((key) => [key, canonicalOutcomeValue(record[key])]),
    );
  }
  return value;
}

function acceptedOutcomeMatchesAttempted(
  accepted: AcceptedFinalOutcome,
  attempted: AcceptedFinalOutcome,
): boolean {
  return (
    JSON.stringify(canonicalOutcomeValue(accepted)) ===
    JSON.stringify(canonicalOutcomeValue(attempted))
  );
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
  private publicationPolicy: PublicationPolicy | null = null;
  private publicationUpdate: RunnerPublicationUpdate | null = null;
  private readonly uploadedPublicationRequests = new Set<string>();
  private readonly pendingPublicationUploads = new Set<string>();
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
      timerSnapshot: () => this.lifecycle?.timerSnapshot(),
      onRegistered: async (info) => {
        try {
          await this.handleRegistered(info);
        } catch {
          this.log("Runner registration or pinned checkout preparation failed");
          this.finish({ exitCode: 1, runId: info.runId });
        }
      },
      onCommand: (command) => this.handleCommand(command),
      onPolicy: (policy) => {
        const followup = this.publicationPolicy?.followup;
        if (
          (policy.supervisionPolicy === "factory_pr_followup_v1") !== (followup !== undefined) ||
          (policy.publicationPolicy && !isDeepStrictEqual(policy.publicationPolicy.followup, followup))
        ) {
          this.finish({ exitCode: 1 });
          return;
        }
        this.supervisionPolicy = policy.supervisionPolicy;
        this.verificationException = policy.verificationException;
        if (policy.publicationPolicy !== undefined) {
          this.publicationPolicy = policy.publicationPolicy;
        }
        this.lifecycle?.updateRunnerPolicy(policy);
      },
      onPublication: (update) => {
        this.handlePublicationUpdate(update);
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
      thinkingLevel: registration.thinkingLevel ?? this.bridgeConfig.thinkingLevel ?? null,
    };
  }

  private async handleRegistered(info: RemoteClientRegistrationInfo): Promise<void> {
    if (this.runId !== undefined && this.runId !== info.runId) {
      this.finish({ exitCode: 1, runId: this.runId });
      return;
    }
    this.runId = info.runId;
    if (this.localRun) {
      // Reconnects (including final replay) must not touch a live or modified worktree.
      if (info.publicationPolicy && !isDeepStrictEqual(info.publicationPolicy.followup, this.publicationPolicy?.followup)) {
        throw new Error("Follow-up target changed on reconnect");
      }
      return;
    }
    if (info.publicationPolicy !== undefined) {
      this.publicationPolicy = info.publicationPolicy;
    }
    const followup = info.publicationPolicy?.followup;
    if (followup) {
      const registration = this.remoteConfig.registration;
      if (
        !info.publicationPolicy?.hosted || info.resume || registration.controlPlaneRunId !== info.runId ||
        registration.startMode !== "automatic" || registration.supervisionPolicy !== "factory_v1" ||
        registration.ref !== followup.priorHeadSha || registration.sha !== followup.priorHeadSha
      ) {
        throw new Error("Invalid follow-up registration");
      }
      await prepareFollowupBranch(this.bridgeConfig.cwd, followup);
      if (this.finishedResult) return;
      this.supervisionPolicy = "factory_pr_followup_v1";
    } else if (info.publicationPolicy?.hosted && this.remoteConfig.registration.supervisionPolicy === undefined) {
      // Pi captures this environment before the subsequent runner_policy frame.
      this.supervisionPolicy = "factory_v1";
    }

    const resume = info.firstRegistration ? info.resume : undefined;
    // The checkpoint supplies the session. No automatic start/prompt pair is expected on restore.
    const startMode = resume ? "manual" : this.remoteConfig.registration.startMode ?? "manual";
    const publishSettings = this.effectivePublishSettings();
    const piEnv = {
      ...this.env,
      RUN_FINISH_PUBLISH_POLICY: publishSettings.envPolicy,
      RUN_FINISH_PUBLISH_ENABLED: publishSettings.enabled ? "true" : "false",
    };
    const effectiveBridgeConfig = bridgeConfigWithRegistrationModel(
      this.bridgeConfig,
      this.remoteConfig.registration.model,
      this.remoteConfig.registration.thinkingLevel,
    );
    const run = new LocalRun({
      config: effectiveBridgeConfig,
      runId: info.runId,
      env: piEnv,
      ...(publishSettings.hosted || this.supervisionPolicy !== "legacy" ? {
        factoryPolicy: () => ({
          supervisionPolicy: this.supervisionPolicy,
          startMode,
          verificationException: this.verificationException !== null,
        }),
      } : {}),
      workflow: {
        detachedCi: true,
        executionMode: this.remoteConfig.registration.executionMode ?? "inline",
        finishPublishEnabled: publishSettings.enabled,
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
      onFinishApprovalRequested: ({ toolCallId }) => {
        if (publishSettings.hosted && publishSettings.enabled) {
          void this.captureAndSubmitPublicationCandidate(toolCallId);
        }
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
      checkpointStorageAvailable: () => this.client.checkpointStorageAvailable,
      awaitingHumanTimeoutMs: this.remoteConfig.awaitingHumanTimeoutMs,
      deadlineMs: this.remoteConfig.deadlineMs,
      settleTimeoutMs: this.remoteConfig.settleTimeoutMs,
      publicationWaitTimeoutMs: this.remoteConfig.publicationWaitTimeoutMs,
      startMode,
      supervisionPolicy: this.supervisionPolicy,
      verificationException: this.verificationException,
      env: piEnv,
      onFinalized: (event) => this.handleFinalized(event),
      onError: (message) => this.log(message),
    });
    this.lifecycle = lifecycle;

    run.subscribe((event) => {
      this.outbox.enqueue(event);
      this.client.flushOutbox();
      if (event.type === "run_state" || event.type === "checkpoint_restored") {
        this.client.queueTimerUpdate();
      }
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
    if (!run || this.finishedResult) return;
    this.lifecycle?.recordActivity();
    // LocalRun serializes command lanes internally; do not await long-running
    // commands such as a prompt whose response waits on a dialog.
    void run.handleClientMessage(JSON.stringify(command)).catch((error: unknown) => {
      this.log(`Command handling error: ${redactError(error, 500, this.env)}`);
    });
  }

  private effectivePublishSettings(): {
    hosted: boolean;
    enabled: boolean;
    envPolicy: "hosted" | "local_enabled" | "local_disabled";
  } {
    if (this.publicationPolicy?.hosted === true) {
      return {
        hosted: true,
        enabled: this.publicationPolicy.publishAvailable,
        envPolicy: "hosted",
      };
    }
    const enabled = this.remoteConfig.finishPublishEnabled;
    return {
      hosted: false,
      enabled,
      envPolicy: enabled ? "local_enabled" : "local_disabled",
    };
  }

  private handlePublicationUpdate(update: RunnerPublicationUpdate): void {
    this.publicationUpdate = update;
    this.lifecycle?.updatePublication(update);
    this.client.queueTimerUpdate();
    if (
      update.action === "upload_bundle" &&
      update.requestId !== null &&
      update.candidateHash !== null &&
      !this.uploadedPublicationRequests.has(update.requestId) &&
      !this.pendingPublicationUploads.has(update.requestId)
    ) {
      void this.uploadPublicationBundle(update.requestId, update.candidateHash);
    }
  }

  private publicationCaptureInput(): PublicationCaptureInput {
    const registration = this.remoteConfig.registration;
    const followup = this.publicationPolicy?.followup;
    return {
      cwd: this.bridgeConfig.cwd,
      runId: this.runId ?? "",
      repository: registration.repository,
      baseRef: followup?.baseRef ?? this.publicationPolicy?.resumeBaseRef ?? registration.ref,
      baseSha: followup?.baseSha ?? registration.sha,
      ...(followup ? { followup } : {}),
    };
  }

  private async captureAndSubmitPublicationCandidate(toolCallId: string): Promise<void> {
    if (this.runId === undefined) return;
    try {
      const candidate = await capturePublicationCandidate({
        ...this.publicationCaptureInput(),
        runId: this.runId,
      });
      await this.runnerFetch(
        "/api/runner/publication/candidates",
        {
          method: "POST",
          body: JSON.stringify({ toolCallId, candidate }),
        },
        30_000,
      );
    } catch (error) {
      if (error instanceof PublicationCaptureError) {
        const failure: PublicationFailure = {
          code: error.code,
          message: redactError(error.message, 1_000, this.env),
          retryable:
            error.code === "candidate_dirty_tree" ||
            error.code === "candidate_limit" ||
            error.code === "candidate_too_large",
        };
        await this.runnerFetch(
          "/api/runner/publication/candidates",
          {
            method: "POST",
            body: JSON.stringify({ toolCallId, failure }),
          },
          30_000,
        ).catch((submitError: unknown) => {
          this.log(
            `Publication candidate failure submit error: ${redactError(submitError, 300, this.env)}`,
          );
        });
        return;
      }
      this.log(
        `Publication candidate capture error: ${redactError(error, 300, this.env)}`,
      );
    }
  }

  private async reportPublicationFailure(
    requestId: string,
    failure: PublicationFailure,
  ): Promise<void> {
    await this.runnerFetch(
      `/api/runner/publication-requests/${encodeURIComponent(requestId)}/failure`,
      {
        method: "POST",
        body: JSON.stringify(failure),
      },
      30_000,
    );
  }

  private async uploadPublicationBundle(
    requestId: string,
    expectedCandidateHash: string,
  ): Promise<void> {
    this.pendingPublicationUploads.add(requestId);
    try {
      const input = this.publicationCaptureInput();
      const candidate = await capturePublicationCandidate(input);
      const actualHash = publicationCandidateHash(candidate);
      if (actualHash !== expectedCandidateHash) {
        await this.reportPublicationFailure(requestId, {
          code: "candidate_changed",
          message: "Candidate changed after approval; a fresh approval is required",
          retryable: false,
        });
        this.uploadedPublicationRequests.add(requestId);
        return;
      }
      if (!candidate.cleanTree) {
        await this.reportPublicationFailure(requestId, {
          code: "candidate_changed",
          message: "Worktree is no longer clean after approval; a fresh approval is required",
          retryable: false,
        });
        this.uploadedPublicationRequests.add(requestId);
        return;
      }
      if (candidate.protectedPaths.length > 0) {
        await this.reportPublicationFailure(requestId, {
          code: "protected_path",
          message: "Candidate modifies protected workflow paths; manual handling is required",
          retryable: false,
        });
        this.uploadedPublicationRequests.add(requestId);
        return;
      }
      const bundle = await createPublicationBundle({
        cwd: input.cwd,
        candidate,
      });
      if (bundle.bytes > PUBLICATION_LIMITS.maxBundleBytes) {
        throw new PublicationCaptureError(
          "bundle_too_large",
          `Candidate bundle exceeds the ${PUBLICATION_LIMITS.maxBundleBytes}-byte limit`,
        );
      }
      const body = JSON.stringify({
        candidate,
        bundle: {
          bytes: bundle.bytes,
          sha256: bundle.sha256,
          data: bundle.data.toString("base64"),
        },
      });
      await this.runnerFetch(
        `/api/runner/publication-requests/${encodeURIComponent(requestId)}/bundle`,
        { method: "PUT", body },
        120_000,
      );
      this.uploadedPublicationRequests.add(requestId);
      this.log(`Publication bundle uploaded (requestId=${requestId})`);
    } catch (error) {
      if (error instanceof PublicationCaptureError) {
        await this.reportPublicationFailure(requestId, {
          code: error.code,
          message: redactError(error.message, 1_000, this.env),
          retryable: false,
        })
          .then(() => {
            this.uploadedPublicationRequests.add(requestId);
          })
          .catch(() => undefined);
        return;
      }
      this.log(
        `Publication bundle upload error: ${redactError(error, 300, this.env)}`,
      );
    } finally {
      this.pendingPublicationUploads.delete(requestId);
    }
  }

  private async runnerFetch(path: string, init: RequestInit, timeoutMs: number): Promise<unknown> {
    const token = this.client.getSessionToken();
    if (token === undefined || token.length === 0) {
      throw new Error("Runner session is not established");
    }
    let response = await this.sendRunnerFetch(path, init, timeoutMs, token);
    if (response.status === 401) {
      let refreshed = this.client.getSessionToken();
      if (refreshed === undefined || refreshed === token) {
        try {
          refreshed = await this.client.refreshSessionToken(
            Math.min(Math.max(timeoutMs, 1_000), 15_000),
          );
        } catch {
          throw new Error("Control-plane request failed (HTTP 401; runner session refresh failed)");
        }
      }
      response = await this.sendRunnerFetch(path, init, timeoutMs, refreshed);
    }
    if (!response.ok) {
      let code = "";
      try {
        const body = (await response.json()) as { error?: unknown };
        if (typeof body.error === "string") code = ` ${body.error.slice(0, 64)}`;
      } catch {
        // Ignore error body.
      }
      throw new Error(`Control-plane request failed (HTTP ${response.status}${code})`);
    }
    try {
      return await response.json();
    } catch {
      throw new Error("Control-plane response was invalid JSON");
    }
  }

  private async sendRunnerFetch(
    path: string,
    init: RequestInit,
    timeoutMs: number,
    token: string,
  ): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref?.();
    try {
      return await fetch(`${this.remoteConfig.controlPlaneUrl}${path}`, {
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
      throw new Error("Control-plane request failed");
    } finally {
      clearTimeout(timer);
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
    const runId = this.runId ?? event.runId;
    if (this.runId === undefined) {
      this.log("Final run event was not sent for a registered run");
      this.lifecycle?.dispose();
      this.finish({ exitCode: 1, finalSequence: event.sequence });
      return;
    }
    // The LocalRun subscription enqueues this event synchronously before the
    // lifecycle callback reaches here.
    void (async () => {
      const outcome = await this.client.waitForFinalOutcome(
        runId,
        event.sequence,
        this.remoteConfig.finalAckTimeoutMs,
      );
      if (!outcome.ok) {
        this.log(
          `Final run event was not accepted with a durable final outcome (${outcome.reason})`,
        );
        this.finish({
          exitCode: 1,
          ...(this.runId !== undefined ? { runId: this.runId } : {}),
          finalSequence: event.sequence,
        });
        return;
      }
      const accepted = outcome.outcome;
      const attempted = finalizedOutcomeFromPayload(runId, event.payload);
      if (!acceptedOutcomeMatchesAttempted(accepted, attempted)) {
        this.lifecycle?.rewriteArtifactsForAcceptedOutcome(accepted, attempted);
      }
      this.log(
        `Run finalized (${accepted.status}); terminal event persisted (reason=${accepted.reason}${
          accepted.finishOption != null ? `, finishOption=${accepted.finishOption}` : ""
        })`,
      );
      this.finish({
        exitCode: accepted.status === "failed" ? 1 : 0,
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
