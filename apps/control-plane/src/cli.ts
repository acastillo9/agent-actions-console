#!/usr/bin/env node
import {
  ControlPlaneConfigError,
  describeConfig,
  loadControlPlaneConfigFromEnv,
} from "./config.js";
import { runRetentionCleanupFromConfig } from "./retention.js";
import { ControlPlaneServer } from "./server.js";

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv.includes("--help") || argv.includes("-h")) {
    process.stdout.write(
      [
        "Usage: agent-actions-console-control-plane [options]",
        "",
        "Options:",
        "  --retention-cleanup   Run run/artifact/audit retention deletion and exit",
        "  --help                Show this help",
        "",
        "Configuration is read strictly from environment variables; shared tokens are",
        "rejected when NODE_ENV=production or CONTROL_PLANE_ENV=production.",
      ].join("\n") + "\n",
    );
    return;
  }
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

  if (argv.includes("--retention-cleanup")) {
    try {
      const result = await runRetentionCleanupFromConfig(config, process.env);
      process.stdout.write(`${JSON.stringify(result)}\n`);
      return;
    } catch {
      process.stderr.write("Retention cleanup failed\n");
      process.exitCode = 1;
      return;
    }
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
