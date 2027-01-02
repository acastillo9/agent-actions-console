import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "./e2e",
  timeout: 45_000,
  expect: { timeout: 10_000 },
  fullyParallel: false,
  workers: 1,
  reporter: [["list"]],
  use: {
    baseURL: "http://127.0.0.1:4317",
    trace: "retain-on-failure",
    launchOptions: process.env.AAC_TEST_SYSTEM_CHROMIUM === "1" ? { executablePath: "/usr/bin/chromium" } : {},
  },
  webServer: [
    {
      command:
        "node ../../packages/runner-bridge/dist/cli.js --host 127.0.0.1 --port 4317 --cwd ../../tests/fixtures/target-repo --session-dir ../../.local/e2e-sessions --pi-bin ../../tests/fixtures/fake-pi.ts --extension ../../tests/fixtures/extensions/rpc-dialogs.ts --web-dir ./dist --shutdown-grace-ms 300 --shutdown-term-ms 300 --shutdown-kill-ms 300",
      url: "http://127.0.0.1:4317/healthz",
      reuseExistingServer: false,
      timeout: 30_000,
    },
    {
      command: "../../node_modules/.bin/tsx ../../tests/fixtures/e2e-control-plane.ts",
      url: "http://127.0.0.1:4318/readyz",
      reuseExistingServer: false,
      timeout: 30_000,
    },
    {
      command: "../../node_modules/.bin/tsx ../../tests/fixtures/e2e-jira.ts",
      url: "http://127.0.0.1:4320/readyz",
      reuseExistingServer: false,
      timeout: 30_000,
    },
  ],
});
