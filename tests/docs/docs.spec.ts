import { expect, test } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";

test.describe("documentation site", () => {
  test("renders the landing page and primary calls to action", async ({ page }) => {
    await page.goto("/");

    await expect(page).toHaveTitle(/Agent Actions Console/);
    await expect(
      page.getByRole("heading", { name: /Supervise coding agents without losing the thread/ }),
    ).toBeVisible();
    await expect(page.getByRole("link", { name: "Get started" }).first()).toBeVisible();
    await expect(page.getByRole("link", { name: "Quick start" }).first()).toBeVisible();
    await expect(page.getByRole("link", { name: "Protocol reference" }).first()).toBeVisible();
    await expect(page.getByText("Start locally. Scale to trusted Actions runners.")).toBeVisible();
    await expect(page.getByText("Operate with a disposable repository")).toBeVisible();
    await expect(page.locator(".VPFeature")).toHaveCount(6);
  });

  test("navigates from the guide to installation and protocol commands", async ({ page }) => {
    await page.goto("/guide/introduction");
    await expect(page.getByRole("heading", { name: "Introduction", level: 1 })).toBeVisible();

    await page.getByRole("link", { name: "Installation", exact: true }).click();
    await expect(page).toHaveURL(/\/guide\/installation$/);
    await expect(page.getByRole("heading", { name: "Installation", level: 1 })).toBeVisible();
    await expect(page.getByText("pnpm install", { exact: false }).first()).toBeVisible();

    await page.goto("/reference/protocol");
    await expect(page.getByRole("heading", { name: "Protocol model", level: 1 })).toBeVisible();
    await page
      .locator("#VPSidebarNav")
      .getByRole("link", { name: "Commands", exact: true })
      .click();
    await expect(page).toHaveURL(/\/reference\/commands$/);
    await expect(page.getByRole("heading", { name: "Commands", level: 1 })).toBeVisible();
    await expect(page.getByText("STREAMING_MODE_REQUIRED").first()).toBeVisible();
  });

  test("finds protocol content with local search", async ({ page }) => {
    await page.goto("/guide/introduction");
    await page.locator(".DocSearch-Button").click();

    const input = page.locator("#localsearch-input");
    await expect(input).toBeVisible();
    await input.fill("STREAMING_MODE_REQUIRED");

    const results = page.locator(".VPLocalSearchBox .result");
    await expect(results.first()).toBeVisible();
    await expect(page.locator(".VPLocalSearchBox")).toContainText("STREAMING_MODE_REQUIRED");
  });

  test("renders Mermaid architecture diagrams", async ({ page }) => {
    await page.goto("/architecture");

    const diagram = page.locator(".mermaid svg").first();
    await expect(diagram).toBeVisible({ timeout: 20_000 });
    await expect(diagram).toContainText("Operator browser");
  });

  test("supports mobile navigation and dark mode", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/");

    await page.locator(".VPNavBarHamburger").click();
    const screen = page.locator(".VPNavScreen");
    await expect(screen).toBeVisible();
    await expect(screen.getByRole("link", { name: "Guide" })).toBeVisible();
    await expect(screen.getByRole("link", { name: "Reference" })).toBeVisible();

    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto("/");
    await page.locator(".VPNavBar .VPSwitchAppearance:visible").click();
    await expect(page.locator("html")).toHaveClass(/dark/);
    await page.reload();
    await expect(page.locator("html")).toHaveClass(/dark/);
  });

  test("shows a helpful not-found page", async ({ page }) => {
    const response = await page.goto("/this-route-does-not-exist");
    expect(response?.status()).toBe(404);
    await expect(page.getByText("Page not found")).toBeVisible();
    await page.getByRole("link", { name: "Return to the documentation home" }).click();
    await expect(page).toHaveURL(/\/$/);
  });

  test("resolves internal links from primary documentation pages", async ({ page, request }) => {
    const startingPages = [
      "/",
      "/guide/introduction",
      "/guide/installation",
      "/guide/remote-runs",
      "/console/",
      "/console/checkpoints-and-resume",
      "/deployment/",
      "/deployment/github-setup",
      "/reference/",
      "/reference/protocol",
      "/reference/http-api",
      "/reference/configuration",
      "/development/",
      "/development/testing",
    ];
    const checked = new Set<string>();

    for (const start of startingPages) {
      await page.goto(start);
      const hrefs = await page
        .locator("main a[href]")
        .evaluateAll((anchors) => anchors.map((anchor) => anchor.getAttribute("href") ?? ""));

      for (const href of hrefs) {
        if (href.startsWith("#") || href.startsWith("mailto:")) continue;
        const url = new URL(href, "http://127.0.0.1:4322");
        if (url.origin !== "http://127.0.0.1:4322") continue;
        const path = `${url.pathname}${url.search}`;
        if (checked.has(path)) continue;
        checked.add(path);

        const response = await request.get(path);
        expect(response.status(), `${start} links to ${href}`).toBeLessThan(400);
      }
    }

    expect(checked.size).toBeGreaterThan(20);
  });

  test("covers every documentation page in navigation and resolves every route", async ({
    request,
  }) => {
    const docsRoot = path.resolve(process.cwd(), "docs");
    const config = fs.readFileSync(path.join(docsRoot, ".vitepress", "config.ts"), "utf8");
    const internalLinks = [...config.matchAll(/link:\s*"(\/[^"#]*)"/g)].map(
      (match) => match[1] ?? "",
    );
    const navigationBases = new Set(
      internalLinks.map((link) => link.replace(/^\/|\/$/g, "")).filter(Boolean),
    );
    const pages: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === ".vitepress" || entry.name === "public") continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.name.endsWith(".md")) pages.push(full);
      }
    };
    walk(docsRoot);

    const routes = pages.map((file) => {
      const relative = path.relative(docsRoot, file).replaceAll(path.sep, "/");
      if (relative === "index.md") return "/";
      const route = relative.replace(/\.md$/, "").replace(/\/index$/, "/");
      return route.startsWith("/") ? route : `/${route}`;
    });
    const uncovered = routes.filter((route) => {
      if (route === "/") return false;
      const base = route.replace(/^\/|\/$/g, "");
      return !navigationBases.has(base);
    });
    expect(uncovered, "Markdown pages missing from VitePress navigation").toEqual([]);

    for (const route of routes) {
      const response = await request.get(route);
      expect(response.status(), `route ${route}`).toBeLessThan(400);
    }
    for (const link of internalLinks) {
      const response = await request.get(link);
      expect(response.status(), `navigation link ${link}`).toBeLessThan(400);
    }
  });
});
