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
    include: ["tests/integration/**/*.test.ts"],
    testTimeout: 30_000,
    hookTimeout: 30_000,
    // Integration tests spawn processes and bind ephemeral loopback ports.
    pool: "forks",
    fileParallelism: false,
  },
});
