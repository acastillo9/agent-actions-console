#!/usr/bin/env node
import { ConfigError, getUsage, loadConfigFromArgv } from "./config.js";
import { BridgeServer } from "./server.js";
import { RemoteConfigError, createRemoteConfig, splitRemoteArgv } from "./remote/registration.js";
import { RemoteRunner } from "./remote/runner.js";
import { runCheckoutGrantCli } from "./remote/checkout-grant.js";

async function runRemote(argv: string[]): Promise<void> {
  let bridgeConfig;
  let remoteConfig;
  try {
    const split = splitRemoteArgv(argv);
    remoteConfig = createRemoteConfig(split.input, process.env, process.cwd());
    bridgeConfig = loadConfigFromArgv(split.remaining, process.cwd());
  } catch (error) {
    const message =
      error instanceof RemoteConfigError || error instanceof ConfigError
        ? error.message
        : "Invalid configuration";
    process.stderr.write(`Configuration error: ${message}\n`);
    process.exitCode = 1;
    return;
  }

  const runner = new RemoteRunner({
    bridgeConfig,
    remoteConfig,
    env: process.env,
    onLog: (line) => {
      process.stdout.write(`${line}\n`);
    },
  });

  process.on("SIGINT", () => {
    void runner.cancel("SIGINT");
  });
  process.on("SIGTERM", () => {
    void runner.cancel("SIGTERM");
  });

  runner.start();
  const result = await runner.stopped;
  process.exitCode = result.exitCode;
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv.includes("--checkout-grant")) {
    try {
      await runCheckoutGrantCli();
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "Checkout grant failed";
      process.stderr.write(`Checkout grant error: ${message}\n`);
      process.exitCode = 1;
    }
    return;
  }
  if (argv.includes("--remote")) {
    await runRemote(argv);
    return;
  }
  if (argv.includes("--help") || argv.includes("-h")) {
    process.stdout.write(getUsage());
    return;
  }

  let config;
  try {
    config = loadConfigFromArgv(argv);
  } catch (error) {
    const message = error instanceof ConfigError ? error.message : String(error);
    process.stderr.write(`Configuration error: ${message}\n\n${getUsage()}`);
    process.exitCode = 1;
    return;
  }

  const server = new BridgeServer({ config });
  let shuttingDown = false;

  const shutdown = async (reason: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    process.stdout.write(`Shutting down (${reason})...\n`);
    try {
      await server.shutdown();
    } catch (error) {
      process.stderr.write(
        `Shutdown error: ${error instanceof Error ? error.message : String(error)}\n`,
      );
    }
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
      `agent-actions-console bridge listening on ${address.url} (loopback only, runId ${server.run.runId})\n`,
    );
    process.stdout.write(`Target cwd: ${config.cwd}\n`);
    process.stdout.write(`WebSocket: ${server.wsUrl}\n`);
  } catch (error) {
    process.stderr.write(
      `Failed to start bridge: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exit(1);
  }

  void server.closed.then(() => {
    if (!shuttingDown) {
      process.exit(0);
    }
  });
}

void main();
