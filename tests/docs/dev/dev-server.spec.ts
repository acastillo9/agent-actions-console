import { expect, test } from "@playwright/test";

test("VitePress dev server mounts the app and renders Mermaid without client errors", async ({
  page,
}) => {
  const pageErrors: string[] = [];
  const consoleErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(`${error.name}: ${error.message}`));
  page.on("console", (message) => {
    if (message.type() === "error") consoleErrors.push(message.text());
  });

  await page.goto("/");
  await expect(
    page.getByRole("heading", { name: /Supervise coding agents without losing the thread/ }),
  ).toBeVisible();
  await expect(page.locator(".VPFeature")).toHaveCount(6);

  await page.goto("/architecture");
  await expect(page.locator(".mermaid svg").first()).toBeVisible({ timeout: 20_000 });

  expect(pageErrors, "uncaught client errors in VitePress dev mode").toEqual([]);
  expect(consoleErrors, "console errors in VitePress dev mode").toEqual([]);
});
