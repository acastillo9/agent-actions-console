import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const root = fileURLToPath(new URL(".", import.meta.url));

export default defineConfig({
  resolve: {
    alias: {
      "@agent-actions-console/protocol": fileURLToPath(
        new URL("./packages/protocol/src/index.ts", import.meta.url),
      ),
      "@agent-actions-console/runner-bridge": fileURLToPath(
        new URL("./packages/runner-bridge/src/index.ts", import.meta.url),
      ),
      "@agent-actions-console/control-plane": fileURLToPath(
        new URL("./apps/control-plane/src/index.ts", import.meta.url),
      ),
    },
  },
  test: {
    root,
    environment: "node",
    include: [
      "packages/**/test/**/*.test.ts",
      "apps/web/src/**/*.test.{ts,tsx}",
      "apps/control-plane/test/**/*.test.ts",
      "tests/static/**/*.test.ts",
      "tests/ops/**/*.test.ts",
    ],
    exclude: ["tests/integration/**", "apps/web/e2e/**", "**/node_modules/**", "**/dist/**"],
    maxWorkers: 4,
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
});
