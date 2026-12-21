export class OidcTokenError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OidcTokenError";
  }
}

export interface GitHubOidcTokenRequest {
  requestUrl: string;
  requestToken: string;
  audience: string;
}

/**
 * Requests a fresh GitHub Actions OIDC token for the control-plane-specific
 * audience. The request token is read from environment/secrets and is only
 * sent in the Authorization header; neither token is logged or returned in
 * errors.
 */
export async function requestGitHubOidcToken(
  options: GitHubOidcTokenRequest,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<string> {
  let url: URL;
  try {
    url = new URL(options.requestUrl);
  } catch {
    throw new OidcTokenError("OIDC request URL is invalid");
  }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && (url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "::1" || url.hostname === "[::1]"))) {
    throw new OidcTokenError("OIDC request URL must use https://");
  }
  if (url.username !== "" || url.password !== "") {
    throw new OidcTokenError("OIDC request URL must not contain credentials");
  }
  if (options.audience.length === 0 || options.audience.length > 256 || /[\s\0]/.test(options.audience)) {
    throw new OidcTokenError("OIDC audience is invalid");
  }
  url.searchParams.set("audience", options.audience);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  timer.unref?.();
  let response: Response;
  try {
    response = await fetchImpl(url.toString(), {
      method: "GET",
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${options.requestToken}`,
        "User-Agent": "agent-actions-console-runner",
      },
      signal: controller.signal,
    });
  } catch {
    throw new OidcTokenError("Failed to request GitHub OIDC token");
  } finally {
    clearTimeout(timer);
  }
  if (!response.ok) {
    throw new OidcTokenError(`GitHub OIDC token request failed with HTTP ${response.status}`);
  }
  let parsed: unknown;
  try {
    parsed = await response.json();
  } catch {
    throw new OidcTokenError("GitHub OIDC token response was invalid JSON");
  }
  const value =
    typeof parsed === "object" && parsed !== null
      ? (parsed as Record<string, unknown>).value
      : undefined;
  if (typeof value !== "string" || value.length < 32 || value.length > 8_192 || value.split(".").length !== 3) {
    throw new OidcTokenError("GitHub OIDC token response did not contain a valid JWT");
  }
  return value;
}

export interface RunnerOidcAuthConfig {
  staticToken?: string;
  requestUrl?: string;
  requestToken?: string;
  audience?: string;
  fetchImpl?: typeof fetch;
}

export function createRunnerOidcAuthProvider(
  config: RunnerOidcAuthConfig,
): ((forceRefresh: boolean) => Promise<string>) | undefined {
  if (config.staticToken !== undefined) {
    const token = config.staticToken;
    return async () => token;
  }
  const requestUrl = config.requestUrl;
  const requestToken = config.requestToken;
  const audience = config.audience;
  if (requestUrl !== undefined || requestToken !== undefined) {
    if (!requestUrl || !requestToken || !audience) {
      throw new OidcTokenError(
        "ACTIONS_ID_TOKEN_REQUEST_URL, ACTIONS_ID_TOKEN_REQUEST_TOKEN, and CONTROL_PLANE_OIDC_AUDIENCE are all required for GitHub OIDC",
      );
    }
    return async () =>
      requestGitHubOidcToken(
        { requestUrl, requestToken, audience },
        config.fetchImpl ?? globalThis.fetch,
      );
  }
  return undefined;
}
