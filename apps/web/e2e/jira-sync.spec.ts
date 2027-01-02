import { expect, test, type BrowserContext } from "@playwright/test";

const CP_URL = "http://127.0.0.1:4320";
const WAITING_RUN = "11111111-1111-4111-8111-111111111111";
const DEAD_RUN = "22222222-2222-4222-8222-222222222222";
const VERIFIED_RUN = "33333333-3333-4333-8333-333333333333";
const VIEWER_DEAD_RUN = "44444444-4444-4444-8444-444444444444";
const VERIFICATION_RUN = "55555555-5555-4555-8555-555555555555";
const VERIFIED_PR = "https://github.com/acme/target/pull/77";
const REPORTED_PR = "https://github.com/acme/target/pull/999";
const JIRA_WEBHOOK_SECRET = "e2e-jira-webhook-secret-0123456789abcdef";
const JIRA_API_TOKEN = "e2e-jira-api-token-0123456789abcdef";

function setCookiesFrom(response: Response): string[] {
  const headers = response.headers as Headers & { getSetCookie?: () => string[] };
  if (typeof headers.getSetCookie === "function") return headers.getSetCookie();
  const raw = headers.get("set-cookie");
  return raw === null ? [] : [raw];
}

function cookieValue(cookies: string[], name: string): string | null {
  for (const header of cookies) {
    const first = header.split(";")[0] ?? "";
    const prefix = `${name}=`;
    if (first.startsWith(prefix)) return first.slice(prefix.length);
  }
  return null;
}

async function loginWithGithub(
  context: BrowserContext,
  code: string,
): Promise<{ login: string }> {
  const start = await fetch(`${CP_URL}/api/auth/github/start`, { redirect: "manual" });
  expect(start.status).toBe(302);
  const location = start.headers.get("location");
  expect(location).toBeTruthy();
  const state = new URL(location as string).searchParams.get("state");
  expect(state).toBeTruthy();
  const stateCookie = cookieValue(setCookiesFrom(start), "aac_oauth_state");
  expect(stateCookie).toBeTruthy();

  const callbackUrl = new URL(`${CP_URL}/api/auth/github/callback`);
  callbackUrl.searchParams.set("code", code);
  callbackUrl.searchParams.set("state", state as string);
  const callback = await fetch(callbackUrl, {
    redirect: "manual",
    headers: { Cookie: `aac_oauth_state=${stateCookie as string}` },
  });
  expect(callback.status).toBe(302);
  const session = cookieValue(setCookiesFrom(callback), "aac_operator_session");
  expect(session).toBeTruthy();
  await context.addCookies([
    {
      name: "aac_operator_session",
      value: session as string,
      url: CP_URL,
      httpOnly: true,
      sameSite: "Strict",
    },
  ]);
  const sessionResponse = await context.request.get(`${CP_URL}/api/session`);
  expect(sessionResponse.status()).toBe(200);
  const body = (await sessionResponse.json()) as {
    authenticated: boolean;
    user?: { login: string };
    rollout?: Record<string, unknown>;
  };
  expect(body.authenticated).toBe(true);
  expect(body.user?.login).toBeTruthy();
  return { login: body.user!.login };
}

test("Jira-linked run list/detail shows waiting, sync, dead-letter, verified PR evidence, and admin retry", async ({
  page,
  context,
}) => {
  const session = await loginWithGithub(context, "e2e-admin-code");
  expect(session.login).toBe("admin");
  await page.goto(`${CP_URL}/`);
  await expect(page.getByTestId("signed-in-user")).toHaveText("admin");
  await expect(page.getByTestId("run-list")).toBeVisible();
  await expect(page.getByTestId("run-item")).toHaveCount(5);
  const rollout = page.getByTestId("rollout-mode");
  await expect(rollout).toBeVisible();
  await expect(rollout).toHaveAttribute("data-jira-sync-mode", "enabled");
  await expect(rollout).toHaveAttribute("data-jira-dry-run", "false");
  await expect(rollout).toContainText("sync: enabled");

  const waitingRow = page.getByTestId("run-item").filter({ hasText: "PROJ-1001" });
  await expect(waitingRow.getByTestId("run-item-factory")).toContainText("Waiting for approval");
  await expect(waitingRow.getByTestId("run-item-factory")).toHaveAttribute(
    "data-factory-state",
    "waiting_for_approval",
  );
  await expect(waitingRow.getByTestId("run-item-jira-sync")).toHaveAttribute(
    "data-desired-state",
    "waiting_for_human",
  );
  await expect(waitingRow.getByTestId("run-item-jira-sync")).toHaveAttribute(
    "data-applied-state",
    "waiting_for_human",
  );
  const deadRow = page.getByTestId("run-item").filter({ hasText: "PROJ-1002" });
  await expect(deadRow.getByTestId("run-item-jira-sync")).toHaveAttribute(
    "data-dead-letter",
    "true",
  );
  const verifiedRow = page.getByTestId("run-item").filter({ hasText: "PROJ-1003" });
  const verifiedListLink = verifiedRow.getByTestId("run-item-verified-pr").getByRole("link");
  await expect(verifiedListLink).toHaveAttribute("href", VERIFIED_PR);
  await expect(verifiedRow.getByTestId("run-item-verified-pr")).not.toContainText(REPORTED_PR);

  // Lookup/filter by Jira issue key and clear.
  await page.getByTestId("jira-filter-input").fill("PROJ-1002");
  await page.getByTestId("jira-filter-submit").click();
  await expect(page.getByTestId("run-item")).toHaveCount(1);
  await expect(page.getByTestId("run-item").first()).toContainText("PROJ-1002");
  await page.getByTestId("jira-filter-clear").click();
  await expect(page.getByTestId("run-item")).toHaveCount(5);

  // Waiting run detail preserves distinct factory and sync states.
  await waitingRow.locator(`a[href="/runs/${WAITING_RUN}"]`).click();
  await expect(page).toHaveURL(new RegExp(`/runs/${WAITING_RUN}$`));
  const waitingCard = page.getByTestId("jira-sync-card");
  await expect(waitingCard).toHaveAttribute("data-desired-state", "waiting_for_human");
  await expect(waitingCard).toHaveAttribute("data-applied-state", "waiting_for_human");
  await expect(waitingCard).toContainText("Waiting for Human");
  await expect(page.getByTestId("orchestration-factory-state")).toHaveText("Waiting for approval");
  await expect(page.getByTestId("orchestration-factory-state")).toHaveAttribute(
    "data-state",
    "waiting_for_approval",
  );
  await page.getByTestId("shutdown-button").click();
  await expect(page.getByTestId("shutdown-warning")).toContainText("execution completion report");
  await expect(page.getByRole("button", { name: "Finish anyway" })).toBeVisible();
  await page.getByRole("button", { name: "Keep working" }).click();
  await expect(page.getByRole("button", { name: "Finish anyway" })).toHaveCount(0);
  await expect(page.getByTestId("shutdown-button")).toBeEnabled();

  // Dead-letter run: admin retry recovers via durable outbox idempotency.
  await page.getByTestId("back-to-runs").click();
  await expect(page.getByTestId("run-list")).toBeVisible();
  const deadRowAgain = page.getByTestId("run-item").filter({ hasText: "PROJ-1002" });
  await deadRowAgain.locator(`a[href="/runs/${DEAD_RUN}"]`).click();
  await expect(page).toHaveURL(new RegExp(`/runs/${DEAD_RUN}$`));
  const deadCard = page.getByTestId("jira-sync-card");
  await expect(deadCard).toHaveAttribute("data-dead-letter", "true");
  await expect(deadCard).toHaveAttribute("data-operation-state", "dead_letter");
  await expect(page.getByTestId("jira-sync-error")).toContainText("validation");
  await expect(page.getByTestId("jira-sync-error")).toContainText("http_422");
  const retry = page.getByTestId("jira-sync-retry");
  await expect(retry).toBeVisible();
  await retry.click();
  await expect(deadCard).toHaveAttribute("data-operation-state", "completed", {
    timeout: 20_000,
  });
  await expect(deadCard).toHaveAttribute("data-applied-state", "in_progress");
  await expect(deadCard).toHaveAttribute("data-dead-letter", "false");
  await expect(page.getByTestId("jira-sync-desired")).toContainText("in_progress");

  // Verified PR run shows the server-verified receipt, not the reported fake-Pi URL.
  await page.getByTestId("back-to-runs").click();
  const verifiedRowAgain = page.getByTestId("run-item").filter({ hasText: "PROJ-1003" });
  await verifiedRowAgain.locator(`a[href="/runs/${VERIFIED_RUN}"]`).click();
  await expect(page).toHaveURL(new RegExp(`/runs/${VERIFIED_RUN}$`));
  const verifiedCard = page.getByTestId("jira-sync-card");
  await expect(verifiedCard).toHaveAttribute("data-desired-state", "in_review");
  await expect(verifiedCard).toHaveAttribute("data-applied-state", "in_review");
  await expect(page.getByTestId("jira-verified-pr")).toContainText(
    "Verified GitHub PR evidence",
  );
  await expect(page.getByTestId("jira-verified-pr-link")).toHaveAttribute(
    "href",
    VERIFIED_PR,
  );
  await expect(verifiedCard).not.toContainText(REPORTED_PR);
  await expect(page.getByTestId("result-pr-url")).toHaveAttribute("href", VERIFIED_PR);
  await expect(page.getByTestId("result-pr")).toHaveAttribute("data-pr-source", "verified");
  await expect(page.getByTestId("run-result")).not.toContainText(REPORTED_PR);
  await expect(page.getByTestId("shutdown-warning")).toHaveCount(0);
  const bodyText = await page.locator("body").innerText();
  const bodyHtml = await page.content();
  expect(bodyText).not.toContain(JIRA_WEBHOOK_SECRET);
  expect(bodyText).not.toContain(JIRA_API_TOKEN);
  expect(bodyHtml).not.toContain(JIRA_WEBHOOK_SECRET);
  expect(bodyHtml).not.toContain(JIRA_API_TOKEN);
});

test("viewer can read Jira-linked runs but cannot mutate dead-letter sync, and anonymous access is denied", async ({
  page,
  context,
}) => {
  const session = await loginWithGithub(context, "e2e-viewer-code");
  expect(session.login).toBe("viewer");
  const denial = await context.request.post(`${CP_URL}/api/runs/${VERIFICATION_RUN}/verification-exception`, {
    headers: { Origin: CP_URL }, data: { reason: "Viewer cannot grant an exception" },
  });
  expect(denial.status()).toBe(403);
  await page.goto(`${CP_URL}/`);
  await expect(page.getByTestId("signed-in-user")).toHaveText("viewer");
  await expect(page.getByTestId("run-list")).toBeVisible();
  await expect(page.getByTestId("run-item")).toHaveCount(5);

  const viewerDeadRow = page.getByTestId("run-item").filter({ hasText: "PROJ-1004" });
  await viewerDeadRow.locator(`a[href="/runs/${VIEWER_DEAD_RUN}"]`).click();
  await expect(page).toHaveURL(new RegExp(`/runs/${VIEWER_DEAD_RUN}$`));
  const card = page.getByTestId("jira-sync-card");
  await expect(card).toHaveAttribute("data-dead-letter", "true");
  await expect(card).toHaveAttribute("data-operation-state", "dead_letter");
  await expect(page.getByTestId("jira-sync-error")).toContainText("server_error");
  await expect(page.getByTestId("jira-sync-retry")).toHaveCount(0);

  const denied = await context.request.post(
    `${CP_URL}/api/runs/${VIEWER_DEAD_RUN}/jira-sync/retry`,
  );
  expect(denied.status()).toBe(403);
  await page.reload();
  await expect(page.getByTestId("jira-sync-card")).toHaveAttribute(
    "data-operation-state",
    "dead_letter",
  );

  await context.clearCookies();
  const unauthApi = await context.request.get(`${CP_URL}/api/runs`);
  expect(unauthApi.status()).toBe(401);
  expect(await unauthApi.text()).not.toContain("PROJ-1004");
  await page.goto(`${CP_URL}/`);
  await expect(page.getByTestId("login-page")).toBeVisible();
  const loginText = await page.locator("body").innerText();
  expect(loginText).not.toContain("PROJ-1004");
});

test("a blocked run counts down, accepts an authorized exception and still requires a new finish dialog", async ({ page, context }) => {
  await loginWithGithub(context, "e2e-admin-code");
  await page.goto(`${CP_URL}/runs/${VERIFICATION_RUN}`);
  await page.getByTestId("start-button").click();
  await page.getByTestId("composer-input").fill("factory:bad-verification");
  await page.getByTestId("composer-send").click();
  for (const label of ["Approve design", "Approve plan"]) {
    await expect(page.getByTestId("approval-choice-0")).toHaveText(label);
    await page.getByTestId("approval-choice-0").click();
  }
  await expect(page.getByTestId("run-timer")).toContainText("Idle checkpoint");
  await expect(page.getByTestId("timer-warning")).toBeVisible();
  await page.getByRole("button", { name: "Verification exception" }).click();
  await expect(page.getByRole("button", { name: "Record exception" })).toBeDisabled();
  await page.getByLabel("Reason for exception").fill("Verified the alternate browser in the test environment");
  await page.getByRole("button", { name: "Record exception" }).click();
  await expect(page.getByTestId("orchestration-verification-exception")).toContainText("alternate browser");
  await expect(page.getByTestId("finish-dialog-actions")).toHaveCount(0);
  await page.getByTestId("composer-input").fill("factory:retry-finish");
  await page.getByTestId("composer-send").click();
  await expect(page.getByTestId("run-timer")).toContainText("Dialog timeout");
  await page.getByTestId("finish-choice-1").click();
  await expect(page.getByTestId("orchestration-finish-option")).toContainText("keep_branch");
  await page.getByTestId("shutdown-button").click();
  await expect(page.getByTestId("result-status")).toHaveText("completed");
  await expect(page.getByTestId("run-timer")).toHaveCount(0);
});
