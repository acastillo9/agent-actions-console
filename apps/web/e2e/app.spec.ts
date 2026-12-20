import { expect, test } from "@playwright/test";

test("prompt -> stream -> tool -> dialog -> response -> settled, then refresh during streaming", async ({
  page,
}) => {
  await page.goto("/");
  await expect(page.getByTestId("connection-status")).toContainText("Connected");
  await expect(page.getByTestId("agent-status")).toContainText("Not started");

  await page.getByTestId("start-button").click();
  await expect(page.getByTestId("agent-status")).toContainText("Agent ready");

  await page.getByTestId("composer-input").fill("e2e greeting");
  await page.getByTestId("composer-send").click();
  await expect(
    page.getByTestId("message-user").filter({ hasText: "e2e greeting" }),
  ).toBeVisible();
  await expect(page.getByTestId("message-assistant").first().getByTestId("assistant-text")).toContainText(
    "Hello",
  );

  const tool = page.getByTestId("tool-item").first();
  await expect(tool).toBeVisible();
  await expect(tool.getByTestId("tool-name")).toHaveText("bash");
  await expect(tool).toHaveAttribute("data-state", "completed");

  await expect(page.getByTestId("dialog-title")).toHaveText("Proceed with plan?");
  await page.getByTestId("dialog-confirm-yes").click();
  await expect(page.getByTestId("dialog")).toHaveCount(0);

  await expect(
    page.getByTestId("message-assistant").filter({ hasText: "Confirmed: proceeding." }),
  ).toBeVisible();
  await expect(page.getByTestId("agent-status")).toContainText("Agent ready");
  await expect(page.getByTestId("message-user")).toHaveCount(1);

  // Start a long streaming run, then refresh the browser while it is active.
  await page.getByTestId("composer-input").fill("long running stream");
  await page.getByTestId("composer-send").click();
  await expect(
    page.getByTestId("message-user").filter({ hasText: "long running stream" }),
  ).toBeVisible();
  await expect(page.getByTestId("agent-status")).toContainText("Agent streaming");
  await expect(page.getByTestId("streaming-indicator")).toBeVisible();
  await expect(
    page.getByTestId("message-assistant").last().getByTestId("assistant-text"),
  ).toContainText("tick");

  await page.reload();
  await expect(page.getByTestId("connection-status")).toContainText("Connected");
  await expect(
    page.getByTestId("message-user").filter({ hasText: "e2e greeting" }),
  ).toBeVisible();
  await expect(
    page.getByTestId("message-user").filter({ hasText: "long running stream" }),
  ).toHaveCount(1);
  await expect(page.getByTestId("agent-status")).toContainText("Agent streaming");
  await expect(
    page.getByTestId("message-assistant").last().getByTestId("assistant-text"),
  ).toContainText("tick");

  // Streaming requires explicit steer/follow-up selection.
  await page.getByTestId("composer-input").fill("change direction");
  await expect(page.getByTestId("composer-send")).toBeDisabled();
  await page.getByTestId("composer-mode-steer").check();
  await expect(page.getByTestId("composer-send")).toBeEnabled();

  await page.getByTestId("clear-queue-checkbox").check();
  await page.getByTestId("stop-button").click();
  await expect(page.getByTestId("agent-status")).toContainText("Agent stopped");
  await expect(page.getByTestId("connection-status")).toContainText("Connected");
  await expect(page.getByTestId("agent-stopped-notice")).toBeVisible();

  // Refresh did not duplicate the prompt or replay it to Pi.
  await expect(
    page.getByTestId("message-user").filter({ hasText: "long running stream" }),
  ).toHaveCount(1);

  await page.getByTestId("shutdown-button").click();
  await expect(page.getByTestId("connection-status")).toContainText("Disconnected");
  await expect(page.getByTestId("agent-status")).toContainText("Agent stopped");
});
