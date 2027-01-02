import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "./tests/docs/dev",
  outputDir: "./.local/docs-test-results-dev",
  timeout: 45_000,
  expect: { timeout: 15_000 },
  fullyParallel: false,
  workers: 1,
  reporter: [["list"]],
  use: {
    baseURL: "http://127.0.0.1:4322",
    trace: "retain-on-failure",
    launchOptions: process.env.AAC_TEST_SYSTEM_CHROMIUM === "1" ? { executablePath: "/usr/bin/chromium" } : {},
  },
  webServer: {
    command: "pnpm docs:dev",
    url: "http://127.0.0.1:4322",
    reuseExistingServer: false,
    timeout: 120_000,
  },
});
