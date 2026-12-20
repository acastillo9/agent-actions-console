import { describe, expect, it } from "vitest";
import {
  OPERATOR_COOKIE_NAME,
  buildClearSessionCookie,
  buildSessionCookie,
  hasTokenQueryParameter,
  isAllowedOrigin,
  isOperatorAuthorized,
  isRunnerAuthorized,
  isValidOperatorCookie,
  operatorSessionCookieValue,
  parseBearerToken,
  parseCookies,
  safeEqual,
} from "../src/index.js";

const OPERATOR = "operator-token-0123456789abcdef";
const RUNNER = "runner-token-0123456789abcdefghij";

describe("control plane auth helpers", () => {
  it("compares tokens safely and parses bearer/cookie headers", () => {
    expect(safeEqual("abc", "abc")).toBe(true);
    expect(safeEqual("abc", "abd")).toBe(false);
    expect(safeEqual("abc", "abcd")).toBe(false);
    expect(parseBearerToken("Bearer abc")).toBe("abc");
    expect(parseBearerToken("bearer abc")).toBe("abc");
    expect(parseBearerToken("Basic abc")).toBeUndefined();
    expect(parseBearerToken(undefined)).toBeUndefined();
    expect(parseCookies("a=1; b=two%20words")).toEqual({ a: "1", b: "two words" });
  });

  it("validates operator cookies and distinguishes runner tokens", () => {
    const value = operatorSessionCookieValue(OPERATOR);
    expect(isValidOperatorCookie(value, OPERATOR)).toBe(true);
    expect(isValidOperatorCookie(value, `${OPERATOR}x`)).toBe(false);
    expect(isValidOperatorCookie(undefined, OPERATOR)).toBe(false);
    expect(
      isOperatorAuthorized({ authorization: `Bearer ${OPERATOR}` }, OPERATOR),
    ).toBe(true);
    expect(
      isOperatorAuthorized({ cookie: `${OPERATOR_COOKIE_NAME}=${value}` }, OPERATOR),
    ).toBe(true);
    expect(
      isOperatorAuthorized({ authorization: `Bearer ${RUNNER}` }, OPERATOR),
    ).toBe(false);
    expect(isRunnerAuthorized({ authorization: `Bearer ${RUNNER}` }, RUNNER)).toBe(true);
    expect(isRunnerAuthorized({ authorization: `Bearer ${OPERATOR}` }, RUNNER)).toBe(false);
  });

  it("builds HttpOnly SameSite cookies with secure flag when TLS is used", () => {
    const insecure = buildSessionCookie(OPERATOR, { secure: false });
    expect(insecure).toContain("HttpOnly");
    expect(insecure).toContain("SameSite=Strict");
    expect(insecure).not.toContain("Secure");
    const secure = buildSessionCookie(OPERATOR, { secure: true });
    expect(secure).toContain("; Secure");
    expect(buildClearSessionCookie({ secure: true })).toContain("Max-Age=0");
  });

  it("rejects tokens placed in URL query parameters", () => {
    expect(hasTokenQueryParameter("/ws?token=abc")).toBe(true);
    expect(hasTokenQueryParameter("/ws?runId=x&access_token=abc")).toBe(true);
    expect(hasTokenQueryParameter("/ws?runId=x")).toBe(false);
    expect(hasTokenQueryParameter("/ws")).toBe(false);
  });

  it("restricts browser origins to the public origin or same host", () => {
    expect(isAllowedOrigin(undefined, "https://console.example.com", "console.example.com")).toBe(
      true,
    );
    expect(
      isAllowedOrigin("https://console.example.com", "https://console.example.com", undefined),
    ).toBe(true);
    expect(
      isAllowedOrigin("https://evil.example.com", "https://console.example.com", "console.example.com"),
    ).toBe(false);
    expect(isAllowedOrigin("not-a-url", "https://console.example.com", undefined)).toBe(false);
  });
});
