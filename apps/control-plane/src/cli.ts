#!/usr/bin/env node
import { describeConfig, loadControlPlaneConfigFromEnv, ControlPlaneConfigError } from "./config.js";
import { ControlPlaneServer } from "./server.js";

async function main(): Promise<void> {
  let config;
  try {
    config = loadControlPlaneConfigFromEnv(process.env);
  } catch (error) {
    const message =
      error instanceof ControlPlaneConfigError ? error.message : "Invalid configuration";
    process.stderr.write(`Configuration error: ${message}\n`);
    process.exitCode = 1;
    return;
  }

  const server = new ControlPlaneServer({ config });
  let shuttingDown = false;
  const shutdown = async (reason: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    process.stdout.write(`Control plane shutting down (${reason})...\n`);
    await server.close().catch(() => undefined);
    process.exit(0);
  };
  process.on("SIGINT", () => {
    void shutdown("SIGINT");
  });
  process.on("SIGTERM", () => {
    void shutdown("SIGTERM");
  });

  try {
    const address = await server.listen();
    process.stdout.write(
      `agent-actions-console control plane listening on ${address.url} (${describeConfig(config)})\n`,
    );
  } catch {
    process.stderr.write("Failed to start control plane\n");
    process.exit(1);
  }

  void server.closed.then(() => {
    if (!shuttingDown) process.exit(0);
  });
}

void main();
