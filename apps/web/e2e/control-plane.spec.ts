import { expect, test } from "@playwright/test";

const CP_URL = "http://127.0.0.1:4318";
const OPERATOR_TOKEN = "e2e-operator-token-0123456789abcdef";
const RUNNER_TOKEN = "e2e-runner-token-0123456789abcdefghij";

test("login, run list, hydrate, dialog, refresh, completion, and history after runner exit", async ({
  page,
}) => {
  await page.goto(`${CP_URL}/`);
  await expect(page.getByTestId("login-page")).toBeVisible();
  await page.getByTestId("login-token").fill(OPERATOR_TOKEN);
  await page.getByTestId("login-submit").click();

  await expect(page.getByTestId("run-list")).toBeVisible();
  await expect(page.getByTestId("run-item")).toHaveCount(1);
  const runItem = page.getByTestId("run-item").first();
  await expect(runItem.getByTestId("run-item-repo")).toContainText("acme/target");
  await expect(runItem.getByTestId("run-item-status")).toHaveText("ready");
  const bodyText = await page.locator("body").innerText();
  expect(bodyText).not.toContain(OPERATOR_TOKEN);
  expect(bodyText).not.toContain(RUNNER_TOKEN);
  expect(bodyText).not.toContain("payload");

  // Run list HTTP response exposes summaries only: no events/payloads/tokens.
  const runsResponse = await page.request.get(`${CP_URL}/api/runs`);
  expect(runsResponse.status()).toBe(200);
  const runsJson = await runsResponse.text();
  expect(runsJson).not.toContain("payload");
  expect(runsJson).not.toContain('"events"');
  expect(runsJson).not.toContain(OPERATOR_TOKEN);
  expect(runsJson).not.toContain(RUNNER_TOKEN);
  const runsBody = JSON.parse(runsJson) as { runs: Array<{ id: string }> };
  const runId = runsBody.runs[0]?.id;
  expect(runId).toBeTruthy();

  const hydrationRequests: string[] = [];
  const snapshotPath = `/api/runs/${runId}/snapshot`;
  let hydrating = true;
  // The previous document can still poll run detail while reload is starting.
  // Count all run requests from the new document's commit until its socket opens.
  page.on("framenavigated", (frame) => {
    if (frame === page.mainFrame()) hydrating = true;
  });
  page.on("request", (request) => {
    const path = new URL(request.url()).pathname;
    if (hydrating && path.startsWith(`/api/runs/${runId}`)) hydrationRequests.push(path);
  });
  page.on("websocket", () => { hydrating = false; });
  await runItem.locator("a").click();
  await expect(page).toHaveURL(new RegExp(`/runs/${runId}$`));
  await expect(page.getByTestId("run-detail-header")).toBeVisible();
  await expect(page.getByTestId("connection-status")).toContainText("Connected");
  expect(hydrationRequests).toEqual([snapshotPath]);
  await expect(page.getByTestId("agent-status")).toContainText("Not started");
  await expect(page.getByTestId("run-status")).toHaveText("ready");
  await expect(page.getByTestId("orchestration-card")).toBeVisible();
  await expect(page.getByTestId("orchestration-start-mode")).toHaveText("manual");
  await expect(page.getByTestId("orchestration-supervision-policy")).toHaveText("legacy");

  await page.getByTestId("start-button").click();
  await expect(page.getByTestId("agent-status")).toContainText("Agent ready");

  // Dialog behavior.
  await page.getByTestId("composer-input").fill("e2e greeting");
  await page.getByTestId("composer-send").click();
  await expect(
    page.getByTestId("message-user").filter({ hasText: "e2e greeting" }),
  ).toBeVisible();
  await expect(page.getByTestId("dialog-title")).toHaveText("Proceed with plan?");
  await page.getByTestId("dialog-confirm-yes").click();
  await expect(page.getByTestId("dialog")).toHaveCount(0);
  await expect(
    page.getByTestId("message-assistant").filter({ hasText: "Confirmed: proceeding." }),
  ).toBeVisible();
  await expect(page.getByTestId("agent-status")).toContainText("Agent ready");
  await expect(page.getByTestId("run-status")).toHaveText("ready");

  // Streaming, refresh/hydration from durable history, and no duplicate messages.
  await page.getByTestId("composer-input").fill("long running stream");
  await page.getByTestId("composer-send").click();
  await expect(page.getByTestId("agent-status")).toContainText("Agent streaming");
  await expect(page.getByTestId("streaming-indicator")).toBeVisible();
  await expect(
    page.getByTestId("message-assistant").last().getByTestId("assistant-text"),
  ).toContainText("tick");

  await page.reload();
  await expect(page.getByTestId("connection-status")).toContainText("Connected");
  expect(hydrationRequests).toEqual([snapshotPath, snapshotPath]);
  await expect(
    page.getByTestId("message-user").filter({ hasText: "e2e greeting" }),
  ).toBeVisible();
  await expect(
    page.getByTestId("message-user").filter({ hasText: "long running stream" }),
  ).toHaveCount(1);
  await expect(page.getByTestId("agent-status")).toContainText("Agent streaming");
  await expect(page.getByTestId("run-status")).toHaveText("running");
  await expect(
    page.getByTestId("message-assistant").last().getByTestId("assistant-text"),
  ).toContainText("tick");

  // Steer/follow-up queues and abort while streaming.
  await page.getByTestId("composer-input").fill("change direction");
  await page.getByTestId("composer-mode-steer").check();
  await page.getByTestId("composer-send").click();
  await expect(page.getByTestId("queue-status")).toContainText("Queued steer: 1");
  await page.getByTestId("composer-input").fill("after you finish");
  await page.getByTestId("composer-mode-follow-up").check();
  await page.getByTestId("composer-send").click();
  await expect(page.getByTestId("queue-status")).toContainText("Queued follow-ups: 1");
  await page.getByTestId("clear-queue-checkbox").check();
  await page.getByTestId("stop-button").click();
  await expect(page.getByTestId("agent-status")).toContainText("Agent stopped");
  await expect(page.getByTestId("queue-status")).toHaveCount(0);
  await expect(page.getByTestId("run-status")).toHaveText("ready");

  // Finish the run explicitly; the durable result appears without leaving the console.
  await page.getByTestId("shutdown-button").click();
  await expect(page.getByTestId("run-result")).toBeVisible();
  await expect(page.getByTestId("result-status")).toHaveText("completed");
  await expect(page.getByTestId("run-status")).toHaveText("completed");
  await expect(page.getByTestId("result-artifacts")).toContainText("run-summary.json");
  await expect(page.getByTestId("result-branch-none")).toBeVisible();
  await expect(page.getByTestId("result-pr-none")).toBeVisible();
  await expect(page.getByTestId("connection-status")).toContainText("Connected");

  // Refresh after completion hydrates the durable result and history exactly once.
  await page.reload();
  await expect(page.getByTestId("connection-status")).toContainText("Connected");
  expect(hydrationRequests).toEqual([snapshotPath, snapshotPath, snapshotPath]);
  await expect(page.getByTestId("result-status")).toHaveText("completed");
  await expect(page.getByTestId("run-status")).toHaveText("completed");
  await expect(page.getByTestId("result-artifacts")).toContainText("run-summary.json");
  await expect(
    page.getByTestId("message-user").filter({ hasText: "e2e greeting" }),
  ).toHaveCount(1);
  await expect(
    page.getByTestId("message-user").filter({ hasText: "long running stream" }),
  ).toHaveCount(1);
  const detailText = await page.locator("body").innerText();
  expect(detailText).not.toContain(OPERATOR_TOKEN);
  expect(detailText).not.toContain(RUNNER_TOKEN);

  // Run list reflects terminal status after returning, and logout ends the session.
  await page.getByTestId("back-to-runs").click();
  await expect(page.getByTestId("run-list")).toBeVisible();
  await expect(page.getByTestId("run-item-status")).toHaveText("completed");
  await page.getByTestId("logout-button").click();
  await expect(page.getByTestId("login-page")).toBeVisible();
  const unauthenticated = await page.request.get(`${CP_URL}/api/runs`);
  expect(unauthenticated.status()).toBe(401);
});
