// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { Login } from "./Login";

afterEach(() => cleanup());

describe("Login", () => {
  it("shows GitHub OAuth sign-in in production auth mode and keeps token form for development", () => {
    const { rerender } = render(<Login authMode="github" onAuthenticated={() => undefined} />);
    const link = screen.getByTestId("github-login");
    expect(link.getAttribute("href")).toBe("/api/auth/github/start");
    expect(screen.queryByTestId("login-token")).toBeNull();
    rerender(<Login authMode="token" onAuthenticated={() => undefined} />);
    expect(screen.getByTestId("login-token")).toBeTruthy();
    expect(screen.getByTestId("login-submit")).toBeTruthy();
  });
});
