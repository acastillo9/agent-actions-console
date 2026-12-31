import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const EXTENSION_PATH = join(ROOT, "packages/pi-extension/src/index.ts");
const SUPERPOWERS_CHECKOUT = join(ROOT, ".local/checkouts/superpowers");
const PI_BIN = process.env.PI_BIN ?? "pi";

const versionProbe = spawnSync(PI_BIN, ["--version"], { encoding: "utf8" });
const PI_VERSION = versionProbe.status === 0 ? versionProbe.stdout.trim() : null;
const hasPinnedPi = PI_VERSION === "1.12.0";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length > 0) {
    const cleanup = cleanups.pop();
    if (cleanup) await cleanup();
  }
});

interface RpcRecord {
  type?: string;
  id?: string;
  command?: string;
  success?: boolean;
  data?: unknown;
  method?: string;
  message?: string;
}

function startPi(args: string[]): {
  child: ChildProcessWithoutNullStreams;
  records: RpcRecord[];
  stderr: string[];
  send: (record: unknown) => void;
  waitFor: (predicate: (record: RpcRecord) => boolean, timeoutMs?: number) => Promise<RpcRecord>;
} {
  const child = spawn(PI_BIN, args, {
    cwd: ROOT,
    env: { ...process.env },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const records: RpcRecord[] = [];
  const stderr: string[] = [];
  const waiters: Array<{
    predicate: (record: RpcRecord) => boolean;
    resolve: (record: RpcRecord) => void;
  }> = [];
  let buffer = "";
  child.stdout.on("data", (chunk: Buffer) => {
    buffer += chunk.toString("utf8");
    let newline = buffer.indexOf("\n");
    while (newline !== -1) {
      const line = buffer.slice(0, newline).replace(/\r$/, "");
      buffer = buffer.slice(newline + 1);
      newline = buffer.indexOf("\n");
      if (line.length === 0) continue;
      try {
        const parsed = JSON.parse(line) as RpcRecord;
        records.push(parsed);
        for (const waiter of [...waiters]) {
          if (!waiter.predicate(parsed)) continue;
          waiters.splice(waiters.indexOf(waiter), 1);
          waiter.resolve(parsed);
        }
      } catch {
        // Ignore non-JSON diagnostics.
      }
    }
  });
  child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk.toString("utf8")));
  return {
    child,
    records,
    stderr,
    send(record) {
      child.stdin.write(`${JSON.stringify(record)}\n`);
    },
    waitFor(predicate, timeoutMs = 8_000) {
      const existing = records.find(predicate);
      if (existing) return Promise.resolve(existing);
      return new Promise<RpcRecord>((resolveWait, reject) => {
        const timer = setTimeout(() => {
          reject(
            new Error(
              `Timed out waiting for Pi RPC record. stderr=${stderr.join("").slice(0, 500)}`,
            ),
          );
        }, timeoutMs);
        waiters.push({
          predicate,
          resolve: (record) => {
            clearTimeout(timer);
            resolveWait(record);
          },
        });
      });
    },
  };
}

async function stopPi(child: ChildProcessWithoutNullStreams): Promise<void> {
  if (child.exitCode !== null) return;
  child.stdin.end();
  await new Promise<void>((resolveStop) => {
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      resolveStop();
    }, 4_000);
    child.once("exit", () => {
      clearTimeout(timer);
      resolveStop();
    });
  });
}

describe("pinned Pi companion extension contract", () => {
  it.skipIf(!hasPinnedPi)(
    "resolves Copilot Astra offline and exposes companion tools alongside Superpowers in RPC mode",
    async () => {
      const tempDir = mkdtempSync(join(tmpdir(), "aac-pi-contract-"));
      cleanups.push(() => rmSync(tempDir, { recursive: true, force: true }));
      const args = [
        "--offline",
        "--agent-dir",
        join(tempDir, "agent"),
        "--mode",
        "rpc",
        "--model",
        "github-copilot/gpt-6.3-astra",
        "--thinking",
        "max",
        "--session-dir",
        join(tempDir, "sessions"),
        "--extension",
        EXTENSION_PATH,
      ];
      const includeSuperpowers =
        existsSync(join(SUPERPOWERS_CHECKOUT, ".pi/extensions/superpowers.ts"));
      if (includeSuperpowers) args.push("--extension", SUPERPOWERS_CHECKOUT);
      const pi = startPi(args);
      cleanups.push(() => stopPi(pi.child));

      pi.send({ id: "state-1", type: "get_state" });
      const state = await pi.waitFor(
        (record) => record.type === "response" && record.id === "state-1",
      );
      expect(state.success).toBe(true);
      // Pi also accepts unknown custom IDs. The catalog name distinguishes a native match.
      expect(state.data).toMatchObject({
        model: { provider: "github-copilot", id: "gpt-6.3-astra", name: "GPT-6.3 Astra" },
        thinkingLevel: "max",
      });

      pi.send({ id: "commands-1", type: "get_commands" });
      const commands = await pi.waitFor(
        (record) => record.type === "response" && record.id === "commands-1",
      );
      expect(commands.success).toBe(true);
      const commandNames = (
        (commands.data as { commands?: Array<{ name?: string; source?: string }> })?.commands ?? []
      ).map((command) => `${command.source}:${command.name}`);
      expect(commandNames).toContain("extension:superpowers-companion-status");
      if (includeSuperpowers) {
        expect(commandNames.some((name) => name.startsWith("skill:"))).toBe(true);
      }

      pi.send({ id: "status-1", type: "prompt", message: "/superpowers-companion-status" });
      const notify = await pi.waitFor(
        (record) =>
          record.type === "extension_ui_request" &&
          record.method === "notify" &&
          typeof record.message === "string" &&
          record.message.includes("superpowers-dashboard-companion"),
      );
      const status = JSON.parse(notify.message ?? "{}") as {
        tools?: string[];
        mode?: string;
        hasUI?: boolean;
        marker?: string;
      };
      expect(status.tools).toEqual([
        "report_superpowers_phase",
        "request_superpowers_approval",
        "report_verification",
        "todo_write",
      ]);
      expect(status.mode).toBe("rpc");
      expect(status.hasUI).toBe(true);
      expect(status.marker).toBe("superpowers-dashboard:companion-instructions:v1");

      const promptResponse = await pi.waitFor(
        (record) => record.type === "response" && record.id === "status-1",
      );
      expect(promptResponse.success).toBe(true);
      expect(promptResponse.data).toMatchObject({ disposition: "handled" });

      await stopPi(pi.child);
    },
    25_000,
  );

  it.skipIf(hasPinnedPi)(
    "skips the pinned Pi contract test when Pi 1.12.0 is not installed",
    () => {
      expect(hasPinnedPi).toBe(false);
    },
  );
});
