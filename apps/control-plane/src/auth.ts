import { createHmac, timingSafeEqual } from "node:crypto";

export const OPERATOR_COOKIE_NAME = "aac_operator_session";
const SESSION_COOKIE_MAX_AGE_SECONDS = 12 * 60 * 60;

export function safeEqual(left: string, right: string): boolean {
  const a = Buffer.from(left, "utf8");
  const b = Buffer.from(right, "utf8");
  const leftDigest = createHmac("sha256", "aac-compare").update(a).digest();
  const rightDigest = createHmac("sha256", "aac-compare").update(b).digest();
  // Equalize lengths (both digests are 32 bytes) and compare without early exit.
  return timingSafeEqual(leftDigest, rightDigest) && a.length === b.length;
}

export function operatorSessionCookieValue(operatorToken: string): string {
  return createHmac("sha256", operatorToken).update("aac-operator-session:v1").digest("hex");
}

export function isValidOperatorCookie(cookieValue: string | undefined, operatorToken: string): boolean {
  if (cookieValue === undefined || cookieValue.length === 0) return false;
  return safeEqual(cookieValue, operatorSessionCookieValue(operatorToken));
}

export function parseCookies(header: string | undefined): Record<string, string> {
  const cookies: Record<string, string> = {};
  if (!header) return cookies;
  for (const part of header.split(";")) {
    const index = part.indexOf("=");
    if (index <= 0) continue;
    const name = part.slice(0, index).trim();
    const value = part.slice(index + 1).trim();
    if (name.length === 0) continue;
    try {
      cookies[name] = decodeURIComponent(value);
    } catch {
      cookies[name] = value;
    }
  }
  return cookies;
}

export function parseBearerToken(header: string | undefined): string | undefined {
  if (!header) return undefined;
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  return match?.[1];
}

export function isOperatorAuthorized(
  headers: { authorization?: string | undefined; cookie?: string | undefined },
  operatorToken: string,
): boolean {
  const bearer = parseBearerToken(headers.authorization);
  if (bearer !== undefined && safeEqual(bearer, operatorToken)) return true;
  const cookies = parseCookies(headers.cookie);
  return isValidOperatorCookie(cookies[OPERATOR_COOKIE_NAME], operatorToken);
}

export function isRunnerAuthorized(
  headers: { authorization?: string | undefined },
  runnerToken: string,
): boolean {
  const bearer = parseBearerToken(headers.authorization);
  return bearer !== undefined && safeEqual(bearer, runnerToken);
}

export function buildSessionCookie(
  operatorToken: string,
  options: { secure: boolean; maxAgeSeconds?: number },
): string {
  const value = operatorSessionCookieValue(operatorToken);
  const parts = [
    `${OPERATOR_COOKIE_NAME}=${value}`,
    "HttpOnly",
    "SameSite=Strict",
    "Path=/",
    `Max-Age=${options.maxAgeSeconds ?? SESSION_COOKIE_MAX_AGE_SECONDS}`,
  ];
  if (options.secure) parts.push("Secure");
  return parts.join("; ");
}

export function buildClearSessionCookie(options: { secure: boolean }): string {
  const parts = [
    `${OPERATOR_COOKIE_NAME}=`,
    "HttpOnly",
    "SameSite=Strict",
    "Path=/",
    "Max-Age=0",
  ];
  if (options.secure) parts.push("Secure");
  return parts.join("; ");
}

export function hasTokenQueryParameter(rawUrl: string | undefined): boolean {
  if (!rawUrl || !rawUrl.includes("?")) return false;
  const query = rawUrl.slice(rawUrl.indexOf("?") + 1).split("#")[0] ?? "";
  for (const pair of query.split("&")) {
    const key = decodeURIComponent((pair.split("=")[0] ?? "").replace(/\+/g, " ")).toLowerCase();
    if (
      key === "token" ||
      key === "access_token" ||
      key === "authorization" ||
      key === "auth" ||
      key === "runner_token" ||
      key === "operator_token"
    ) {
      return true;
    }
  }
  return false;
}

export function isAllowedOrigin(
  origin: string | undefined,
  publicUrl: string,
  hostHeader: string | undefined,
): boolean {
  // Non-browser clients (tests, runner, scripts) omit Origin.
  if (origin === undefined) return true;
  let parsedOrigin: URL;
  try {
    parsedOrigin = new URL(origin);
  } catch {
    return false;
  }
  const publicOrigin = new URL(publicUrl).origin;
  if (parsedOrigin.origin === publicOrigin) return true;
  if (hostHeader !== undefined) {
    const host = hostHeader.split(",")[0]?.trim();
    if (host !== undefined && parsedOrigin.host === host) return true;
  }
  return false;
}
