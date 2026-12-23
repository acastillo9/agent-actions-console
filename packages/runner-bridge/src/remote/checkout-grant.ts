import { appendFileSync } from "node:fs";
import {
  PROTOCOL_VERSION,
  RunnerCheckoutGrantRequestSchema,
  RunnerCheckoutGrantResponseSchema,
  type RunnerCheckoutGrantRequest,
  type RunnerCheckoutGrantResponse,
} from "@agent-actions-console/protocol";
import { requestGitHubOidcToken } from "../auth/oidc.js";
import { normalizeControlPlaneUrl } from "./registration.js";

export class CheckoutGrantClientError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CheckoutGrantClientError";
  }
}

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name];
  if (value === undefined || value.length === 0) {
    throw new CheckoutGrantClientError(`${name} is required`);
  }
  return value;
}

function requiredPositiveInt(env: NodeJS.ProcessEnv, name: string): number {
  const raw = required(env, name);
  if (!/^\d+$/.test(raw)) {
    throw new CheckoutGrantClientError(`${name} must be a positive integer`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new CheckoutGrantClientError(`${name} must be a positive integer`);
  }
  return value;
}

export function checkoutGrantRequestFromEnv(env: NodeJS.ProcessEnv): RunnerCheckoutGrantRequest {
  const owner = required(env, "RUN_REPOSITORY_OWNER");
  const name = required(env, "RUN_REPOSITORY_NAME");
  const parsed = RunnerCheckoutGrantRequestSchema.safeParse({
    protocolVersion: PROTOCOL_VERSION,
    controlPlaneRunId: required(env, "RUN_CONTROL_PLANE_RUN_ID"),
    checkoutNonce: required(env, "RUN_CHECKOUT_NONCE"),
    repository: {
      owner,
      name,
      id: requiredPositiveInt(env, "RUN_REPOSITORY_ID"),
    },
    ref: required(env, "RUN_REF"),
    githubRunId: requiredPositiveInt(env, "RUN_GITHUB_RUN_ID"),
    githubRunAttempt: requiredPositiveInt(env, "RUN_GITHUB_RUN_ATTEMPT"),
  });
  if (!parsed.success) {
    throw new CheckoutGrantClientError("Checkout grant request environment is invalid");
  }
  return parsed.data;
}

async function obtainOidcToken(
  env: NodeJS.ProcessEnv,
  fetchImpl: typeof fetch,
): Promise<string> {
  const staticToken = env.RUNNER_OIDC_TOKEN;
  if (staticToken !== undefined && staticToken.length > 0) {
    return staticToken;
  }
  const requestUrl = required(env, "ACTIONS_ID_TOKEN_REQUEST_URL");
  const requestToken = required(env, "ACTIONS_ID_TOKEN_REQUEST_TOKEN");
  const audience = required(env, "CONTROL_PLANE_OIDC_AUDIENCE");
  try {
    return await requestGitHubOidcToken({ requestUrl, requestToken, audience }, fetchImpl);
  } catch {
    throw new CheckoutGrantClientError("Unable to obtain GitHub OIDC token for checkout grant");
  }
}

export async function requestCheckoutGrant(
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<RunnerCheckoutGrantResponse> {
  const controlPlane = normalizeControlPlaneUrl(required(env, "CONTROL_PLANE_URL"));
  const request = checkoutGrantRequestFromEnv(env);
  const oidcToken = await obtainOidcToken(env, fetchImpl);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15_000);
  timer.unref?.();
  let response: Response;
  try {
    response = await fetchImpl(`${controlPlane.controlPlaneUrl}/api/runner/checkout-grant`, {
      method: "POST",
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${oidcToken}`,
        "Content-Type": "application/json",
        "User-Agent": "agent-actions-console-checkout-grant",
      },
      body: JSON.stringify(request),
      signal: controller.signal,
    });
  } catch {
    throw new CheckoutGrantClientError("Checkout grant request failed");
  } finally {
    clearTimeout(timer);
  }
  if (!response.ok) {
    let code = "";
    try {
      const body = (await response.json()) as { error?: unknown };
      if (typeof body.error === "string" && /^[A-Z0-9_]{1,80}$/.test(body.error)) {
        code = ` ${body.error}`;
      }
    } catch {
      // Never echo response bodies.
    }
    throw new CheckoutGrantClientError(
      `Checkout grant was rejected (HTTP ${response.status}${code})`,
    );
  }
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new CheckoutGrantClientError("Checkout grant response was invalid JSON");
  }
  const parsed = RunnerCheckoutGrantResponseSchema.safeParse(body);
  if (!parsed.success) {
    throw new CheckoutGrantClientError("Checkout grant response was invalid");
  }
  if (
    parsed.data.repository.owner.toLowerCase() !== request.repository.owner.toLowerCase() ||
    parsed.data.repository.name.toLowerCase() !== request.repository.name.toLowerCase() ||
    parsed.data.repository.id !== request.repository.id
  ) {
    throw new CheckoutGrantClientError("Checkout grant repository mismatch");
  }
  return parsed.data;
}

function appendOutput(path: string, key: string, value: string): void {
  if (/[\r\n]/.test(path) || path.length === 0 || value.includes("\n") || value.includes("\r")) {
    throw new CheckoutGrantClientError("GitHub output context is invalid");
  }
  appendFileSync(path, `${key}=${value}\n`, { encoding: "utf8", mode: 0o600 });
}

export async function runCheckoutGrantCli(
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<void> {
  const grant = await requestCheckoutGrant(env, fetchImpl);
  const outputPath = required(env, "GITHUB_OUTPUT");
  // Mask before writing the step output; the token is never printed as a value.
  process.stdout.write(`::add-mask::${grant.token}\n`);
  appendOutput(outputPath, "token", grant.token);
  appendOutput(outputPath, "expires_at", grant.expiresAt);
  process.stdout.write("Checkout grant issued for the allowlisted target repository.\n");
}
