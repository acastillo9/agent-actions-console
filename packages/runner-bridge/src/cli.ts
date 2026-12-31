#!/usr/bin/env node
import { ConfigError, getUsage, loadConfigFromArgv, type BridgeConfig } from "./config.js";
import { BridgeServer } from "./server.js";
import { RemoteConfigError, createRemoteConfig, splitRemoteArgv, type RemoteRunnerConfig } from "./remote/registration.js";
import { RemoteRunner } from "./remote/runner.js";
import { runCheckoutGrantCli } from "./remote/checkout-grant.js";
import { openSandbox } from "./sandbox/launch.js";

async function bridgeFromArgv(argv: string[], remote?: RemoteRunnerConfig): Promise<BridgeConfig> {
  const authJson = process.env.PI_AUTH_JSON;
  delete process.env.PI_AUTH_JSON;
  const config = loadConfigFromArgv(argv.filter((arg) => arg !== "--sandbox"));
  if (!argv.includes("--sandbox")) {
    if ((remote && process.env.GITHUB_ACTIONS === "true") || authJson !== undefined) {
      throw new ConfigError("Remote Actions and PI_AUTH_JSON require --sandbox");
    }
    return config;
  }
  if (process.platform !== "linux") throw new ConfigError("--sandbox requires Linux");
  const model = remote?.registration.model ?? config.model;
  try {
    config.sandbox = await openSandbox(config, {
      model: config.provider ? `${config.provider}/${model}` : model,
      authJson,
      publicUrl: remote?.controlPlaneUrl ?? process.env.PUBLIC_URL,
      registryHosts: process.env.SANDBOX_REGISTRY_HOSTS,
      pgBin: process.env.SANDBOX_PG_BIN,
    });
  } catch {
    throw new ConfigError("Sandbox setup failed. Check bubblewrap, OpenSSL, checkout, paths and provider configuration");
  }
  process.once("exit", config.sandbox.close);
  return config;
}

async function runRemote(argv: string[]): Promise<void> {
  let bridgeConfig;
  let remoteConfig;
  try {
    const split = splitRemoteArgv(argv);
    remoteConfig = createRemoteConfig(split.input, process.env, process.cwd());
    bridgeConfig = await bridgeFromArgv(split.remaining, remoteConfig);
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
  bridgeConfig.sandbox?.close();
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
    config = await bridgeFromArgv(argv);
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
