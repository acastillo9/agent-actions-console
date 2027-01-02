import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "./tests/docs",
  testIgnore: ["dev/**"],
  outputDir: "./.local/docs-test-results",
  timeout: 45_000,
  expect: { timeout: 10_000 },
  fullyParallel: false,
  workers: 1,
  reporter: [["list"]],
  use: {
    baseURL: "http://127.0.0.1:4322",
    trace: "retain-on-failure",
    launchOptions: process.env.AAC_TEST_SYSTEM_CHROMIUM === "1" ? { executablePath: "/usr/bin/chromium" } : {},
  },
  webServer: {
    command: "pnpm docs:preview",
    url: "http://127.0.0.1:4322",
    reuseExistingServer: false,
    timeout: 120_000,
  },
});
