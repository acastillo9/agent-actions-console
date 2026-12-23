import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import {
  CHECKOUT_GRANT_LIMITS,
  RunnerCheckoutGrantRequestSchema,
  type RunnerCheckoutGrantRequest,
} from "@agent-actions-console/protocol";
import type { GitHubOidcVerifier, OidcClaims, OidcReplayRepository } from "../auth/github-oidc.js";
import type { GitHubClient } from "../auth/github-api.js";
import { sha256Hex } from "../auth/crypto.js";
import { findAllowedRepository } from "../auth/policy.js";
import type { AuditRepository } from "../audit.js";
import type { ControlPlaneConfig } from "../config.js";
import { withTransaction } from "../db/migrations.js";
import type { RunsRepository } from "../runs/repository.js";

export class CheckoutGrantError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "CheckoutGrantError";
  }
}

function claimsMatchRequest(claims: OidcClaims, request: RunnerCheckoutGrantRequest): boolean {
  return (
    claims.runId === request.githubRunId &&
    claims.runAttempt === request.githubRunAttempt
  );
}

export class CheckoutGrantService {
  constructor(
    private readonly deps: {
      config: ControlPlaneConfig;
      pool: Pool;
      runs: RunsRepository;
      github: GitHubClient;
      oidcVerifier?: GitHubOidcVerifier;
      oidcReplays: OidcReplayRepository;
      audit: AuditRepository;
      metrics: {
        inc(name: string, value?: number): void;
      };
      now?: () => number;
    },
  ) {}

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  async issue(
    rawBody: unknown,
    bearerToken: string | undefined,
  ): Promise<{
    token: string;
    expiresAt: string;
    repository: { owner: string; name: string; id: number };
    permission: "contents:read";
  }> {
    const config = this.deps.config;
    if (
      config.githubWorkflowRepository === undefined ||
      config.githubApp === undefined ||
      this.deps.oidcVerifier === undefined
    ) {
      throw new CheckoutGrantError(503, "CHECKOUT_NOT_CONFIGURED", "Checkout grant is not configured");
    }
    const parsed = RunnerCheckoutGrantRequestSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new CheckoutGrantError(400, "INVALID_REQUEST", "Checkout grant request is invalid");
    }
    const request = parsed.data;
    if (bearerToken === undefined || bearerToken.length === 0 || bearerToken.length > 8_192) {
      throw new CheckoutGrantError(401, "UNAUTHORIZED", "Runner OIDC is required");
    }

    let claims: OidcClaims;
    try {
      claims = await this.deps.oidcVerifier.verify(bearerToken);
    } catch {
      throw new CheckoutGrantError(401, "UNAUTHORIZED", "Runner OIDC is invalid");
    }
    if (!claimsMatchRequest(claims, request)) {
      throw new CheckoutGrantError(
        403,
        "INVALID_REGISTRATION",
        "OIDC run identity does not match checkout request",
      );
    }
    const workflowRepository = config.githubWorkflowRepository;
    if (
      claims.repository.toLowerCase() !==
        `${workflowRepository.owner}/${workflowRepository.name}`.toLowerCase() ||
      claims.repositoryId !== workflowRepository.id ||
      claims.repositoryOwner.toLowerCase() !== workflowRepository.owner.toLowerCase()
    ) {
      throw new CheckoutGrantError(
        403,
        "INVALID_REGISTRATION",
        "OIDC identity is not the trusted workflow repository",
      );
    }
    const allowed = findAllowedRepository(
      config,
      request.repository.owner,
      request.repository.name,
    );
    if (
      allowed === null ||
      allowed.id === undefined ||
      allowed.id !== request.repository.id
    ) {
      throw new CheckoutGrantError(403, "REPOSITORY_NOT_ALLOWED", "Target repository is not allowlisted");
    }
    if (
      claims.repositoryId === request.repository.id &&
      claims.repository.toLowerCase() ===
        `${request.repository.owner}/${request.repository.name}`.toLowerCase()
    ) {
      // Same-repository operation remains supported with the same immutable checks.
    }

    const run = await this.deps.runs.findById(request.controlPlaneRunId);
    if (run === null) {
      throw new CheckoutGrantError(404, "RUN_NOT_FOUND", "Pending run was not found");
    }
    if (
      run.repositoryOwner.toLowerCase() !== request.repository.owner.toLowerCase() ||
      run.repositoryName.toLowerCase() !== request.repository.name.toLowerCase() ||
      run.repositoryId !== request.repository.id ||
      run.ref !== request.ref
    ) {
      throw new CheckoutGrantError(
        403,
        "INVALID_REGISTRATION",
        "Checkout request does not match the pending target run",
      );
    }
    if (
      run.checkoutBindingHash === null ||
      sha256Hex(request.checkoutNonce) !== run.checkoutBindingHash
    ) {
      throw new CheckoutGrantError(
        403,
        "CHECKOUT_BINDING_INVALID",
        "Checkout request does not carry the pending dispatch binding",
      );
    }
    if (
      run.workflowRepository?.owner.toLowerCase() !== workflowRepository.owner.toLowerCase() ||
      run.workflowRepository.name.toLowerCase() !== workflowRepository.name.toLowerCase() ||
      run.workflowRepository.id !== workflowRepository.id ||
      (run.workflowRef !== null && run.workflowRef !== claims.ref) ||
      (run.workflowSha !== null && run.workflowSha !== claims.sha)
    ) {
      throw new CheckoutGrantError(
        403,
        "INVALID_REGISTRATION",
        "Pending run workflow identity does not match OIDC",
      );
    }
    if (
      run.dispatchState === "failed" ||
      run.dispatchState === "cancelled" ||
      run.endedAt !== null ||
      run.result !== null ||
      run.status === "completed" ||
      run.status === "failed" ||
      run.status === "cancelled" ||
      run.status === "checkpointed"
    ) {
      throw new CheckoutGrantError(409, "RUN_ALREADY_FINISHED", "Pending run is no longer eligible");
    }
    if (
      (run.dispatchState !== null &&
        run.dispatchState !== "pending" &&
        run.dispatchState !== "dispatched") ||
      (run.githubRunId !== null && run.githubRunId !== request.githubRunId) ||
      (run.githubRunAttempt !== null && run.githubRunAttempt !== request.githubRunAttempt)
    ) {
      throw new CheckoutGrantError(
        409,
        "CHECKOUT_GRANT_CONFLICT",
        "Pending run is already bound to another workflow attempt",
      );
    }

    const now = this.now();
    const expiresAt = new Date(
      now + CHECKOUT_GRANT_LIMITS.defaultTokenTtlMs,
    ).toISOString();
    const grantId = randomUUID();
    try {
      await withTransaction(this.deps.pool, async (client) => {
        const consumed = await this.deps.oidcReplays.consume(client, claims, bearerToken, now);
        if (!consumed) {
          throw new CheckoutGrantError(
            401,
            "UNAUTHORIZED",
            "Runner OIDC token replay detected",
          );
        }
        const bound = await this.deps.runs.bindWorkflowAttempt(
          run.id,
          {
            githubRunId: request.githubRunId,
            githubRunAttempt: request.githubRunAttempt,
            workflowRef: claims.ref,
            workflowSha: claims.sha,
            workflowRepository,
          },
          client,
        );
        if (bound === null) {
          throw new CheckoutGrantError(
            409,
            "CHECKOUT_GRANT_CONFLICT",
            "Pending run cannot bind to this workflow attempt",
          );
        }
        const result = await client.query(
          `INSERT INTO runner_checkout_grants
             (id, run_id, workflow_repository_id, github_run_id, github_run_attempt,
              repository_owner, repository_name, repository_id, ref, issued_at, expires_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
           ON CONFLICT DO NOTHING`,
          [
            grantId,
            run.id,
            workflowRepository.id,
            request.githubRunId,
            request.githubRunAttempt,
            request.repository.owner,
            request.repository.name,
            request.repository.id,
            request.ref,
            new Date(now).toISOString(),
            expiresAt,
          ],
        );
        if ((result.rowCount ?? 0) !== 1) {
          throw new CheckoutGrantError(
            409,
            "CHECKOUT_GRANT_ALREADY_USED",
            "Checkout grant was already issued for this workflow attempt",
          );
        }
      });
    } catch (error) {
      if (error instanceof CheckoutGrantError) throw error;
      const record = error as { code?: string };
      if (record.code === "23505") {
        throw new CheckoutGrantError(
          409,
          "CHECKOUT_GRANT_CONFLICT",
          "Checkout grant conflicts with another run attempt",
        );
      }
      throw error;
    }

    let issued: Awaited<ReturnType<GitHubClient["createRepositoryCheckoutToken"]>>;
    try {
      issued = await this.deps.github.createRepositoryCheckoutToken(request.repository);
    } catch {
      this.deps.metrics.inc("checkout_grant_failures_total");
      throw new CheckoutGrantError(
        502,
        "CHECKOUT_GRANT_FAILED",
        "Target checkout token could not be issued",
      );
    }
    if (issued.repository.id !== request.repository.id) {
      throw new CheckoutGrantError(
        502,
        "CHECKOUT_GRANT_FAILED",
        "Target checkout token identity mismatch",
      );
    }
    this.deps.metrics.inc("checkout_grants_issued_total");
    await this.deps.audit.recordBestEffort({
      actor: {
        type: "runner",
        id: String(workflowRepository.id),
        login: `${workflowRepository.owner}/${workflowRepository.name}`,
      },
      runId: run.id,
      action: "checkout_grant",
      target: `${request.repository.owner}/${request.repository.name}`,
      result: "success",
      details: {
        runId: run.id,
        workflowRunId: request.githubRunId,
        workflowRunAttempt: request.githubRunAttempt,
        repositoryId: request.repository.id,
        permission: "contents:read",
      },
    });
    return {
      token: issued.token,
      expiresAt: issued.expiresAt,
      repository: issued.repository,
      permission: "contents:read",
    };
  }
}
