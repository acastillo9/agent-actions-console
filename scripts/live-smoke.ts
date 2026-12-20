/**
 * Opt-in live smoke test: real Pi + pinned Superpowers through the real browser UI.
 *
 * Not part of the automated gate (it makes paid model calls). Run with:
 *   ./scripts/prepare-superpowers.sh
 *   pnpm live:smoke
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, type Browser, type Page } from "@playwright/test";
import { BridgeServer, createBridgeConfig } from "@agent-actions-console/runner-bridge";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const SUPERPOWERS_COMMIT = "522986dabe61efd8bee711a6ffe30df679cf6195";
const SUPERPOWERS_DIR = join(ROOT, ".local/checkouts/superpowers");
const DIALOG_EXTENSION = join(ROOT, "tests/fixtures/extensions/rpc-dialogs.ts");
const FIXTURE_TARGET = join(ROOT, "tests/fixtures/target-repo");
const WEB_DIR = join(ROOT, "apps/web/dist");
const EVIDENCE_PATH = process.env.LIVE_EVIDENCE_PATH ?? join(ROOT, ".local/live-evidence.json");
const SCREENSHOT_PATH = process.env.LIVE_SCREENSHOT_PATH ?? join(ROOT, ".local/live-evidence.png");

const BRAINSTORM_PROMPT =
  "I want to add a small command-line greeting feature. Brainstorm it with me; do not implement yet.";
const BRAINSTORM_ANSWER =
  'Keep it tiny and dependency-free: a single Node.js script with a positional name argument defaulting to "world", printed with console.log. Do not implement yet — what else, if anything, do you need to know?';
const LONG_TOOL_PROMPT =
  "Use the bash tool to run `sleep 15` right now. Do not say anything else until that command finishes; then report its exit code.";

interface EvidenceStep {
  name: string;
  status: "passed" | "failed";
  durationMs: number;
  details?: unknown;
}

interface Evidence {
  startedAt: string;
  finishedAt?: string;
  node: string;
  piVersion: string;
  superpowersCommit: string;
  superpowersVersion: string;
  bridgeUrl?: string;
  piPid?: number;
  steps: EvidenceStep[];
  excerpts?: Record<string, string>;
  error?: string;
}

const evidence: Evidence = {
  startedAt: new Date().toISOString(),
  node: process.version,
  piVersion: "unknown",
  superpowersCommit: SUPERPOWERS_COMMIT,
  superpowersVersion: "unknown",
  steps: [],
};

function truncate(text: string, max = 1_200): string {
  return text.length > max ? `${text.slice(0, max)}…[truncated]` : text;
}

function snapshotDir(dir: string): Record<string, string> {
  const files: Record<string, string> = {};
  const walk = (current: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) {
        files[relative(dir, full)] = createHash("sha256").update(readFileSync(full)).digest("hex");
      }
    }
  };
  walk(dir);
  return files;
}

function pidExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitUntil(
  check: () => Promise<boolean> | boolean,
  timeoutMs: number,
  description: string,
): Promise<void> {
  const start = Date.now();
  for (;;) {
    if (await check()) return;
    if (Date.now() - start > timeoutMs) {
      throw new Error(`Timed out waiting for ${description} after ${timeoutMs}ms`);
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 100));
  }
}

async function runStep(
  name: string,
  action: () => Promise<unknown>,
): Promise<Record<string, unknown>> {
  const started = Date.now();
  process.stdout.write(`\n[live] ${name}...\n`);
  try {
    const details = await action();
    evidence.steps.push({
      name,
      status: "passed",
      durationMs: Date.now() - started,
      ...(details !== undefined ? { details } : {}),
    });
    process.stdout.write(`[live] PASS ${name} (${Date.now() - started}ms)\n`);
    return (details ?? {}) as Record<string, unknown>;
  } catch (error) {
    evidence.steps.push({
      name,
      status: "failed",
      durationMs: Date.now() - started,
      details: { error: error instanceof Error ? error.message : String(error) },
    });
    throw error;
  }
}

async function agentStatus(page: Page): Promise<string> {
  return (await page.getByTestId("agent-status").textContent()) ?? "";
}

async function connectionStatus(page: Page): Promise<string> {
  return (await page.getByTestId("connection-status").textContent()) ?? "";
}

async function assistantTexts(page: Page): Promise<string[]> {
  return page.getByTestId("message-assistant").getByTestId("assistant-text").allTextContents();
}

async function sendPrompt(page: Page, message: string): Promise<void> {
  await page.getByTestId("composer-input").fill(message);
  await page.getByTestId("composer-send").click();
}

async function waitForPromptTurn(
  page: Page,
  assistantCountBefore: number,
  timeoutMs = 180_000,
): Promise<string> {
  await waitUntil(
    async () => (await page.getByTestId("message-assistant").count()) > assistantCountBefore,
    timeoutMs,
    "assistant message",
  );
  await waitUntil(
    async () => {
      const status = await agentStatus(page);
      return status.includes("Agent ready") || status.includes("Agent stopped");
    },
    timeoutMs,
    "turn settled",
  );
  const texts = await assistantTexts(page);
  return texts[texts.length - 1] ?? "";
}

async function main(): Promise<void> {
  if (!existsSync(join(SUPERPOWERS_DIR, "package.json"))) {
    throw new Error(
      `Pinned Superpowers checkout missing at ${SUPERPOWERS_DIR}. Run ./scripts/prepare-superpowers.sh first.`,
    );
  }
  if (!existsSync(join(WEB_DIR, "index.html"))) {
    throw new Error(`Built web assets missing at ${WEB_DIR}. Run pnpm build first.`);
  }
  const superpowersPackage = JSON.parse(
    readFileSync(join(SUPERPOWERS_DIR, "package.json"), "utf8"),
  ) as { version?: string };
  evidence.superpowersVersion = superpowersPackage.version ?? "unknown";
  try {
    evidence.piVersion = execFileSync(process.env.PI_BIN ?? "pi", ["--version"], {
      encoding: "utf8",
    }).trim();
  } catch {
    evidence.piVersion = "unknown";
  }

  const tempRoot = mkdtempSync(join(tmpdir(), "agent-console-live-"));
  const targetRepo = join(tempRoot, "target-repo");
  cpSync(FIXTURE_TARGET, targetRepo, { recursive: true });
  const sessionDir = join(tempRoot, "sessions");
  mkdirSync(sessionDir, { recursive: true });

  const config = createBridgeConfig(
    {
      cwd: targetRepo,
      piBin: process.env.PI_BIN ?? "pi",
      sessionDir,
      extensions: [SUPERPOWERS_DIR, DIALOG_EXTENSION],
      webDir: WEB_DIR,
      port: 0,
      requestTimeoutMs: 60_000,
      startupTimeoutMs: 60_000,
      shutdownGraceMs: 4_000,
      shutdownTermMs: 2_000,
      shutdownKillMs: 2_000,
    },
    ROOT,
  );

  const server = new BridgeServer({ config });
  let browser: Browser | null = null;
  let page: Page | null = null;
  let failure: unknown = null;

  try {
    const address = await server.listen();
    evidence.bridgeUrl = address.url;
    browser = await chromium.launch();
    const context = await browser.newContext({ viewport: { width: 1360, height: 1000 } });
    page = await context.newPage();
    const pageErrors: string[] = [];
    page.on("pageerror", (error) => pageErrors.push(error.message));

    let piPid: number | undefined;

    await runStep("open browser and start real Pi", async () => {
      await page!.goto(address.url);
      await waitUntil(
        async () => (await connectionStatus(page!)).includes("Connected"),
        10_000,
        "browser connected",
      );
      if (!address.url.startsWith("http://127.0.0.1:")) {
        throw new Error(`Expected loopback URL, got ${address.url}`);
      }
      await page!.getByTestId("start-button").click();
      await waitUntil(
        async () => (await agentStatus(page!)).includes("Agent ready"),
        60_000,
        "Pi ready",
      );
      piPid = server.run.pid;
      if (piPid === undefined) throw new Error("Pi process pid was not available");
      evidence.piPid = piPid;
      return { pid: piPid, url: address.url };
    });

    await runStep("real Superpowers brainstorming asks requirements questions", async () => {
      const beforeFiles = snapshotDir(targetRepo);
      const beforeCount = await page!.getByTestId("message-assistant").count();
      await sendPrompt(page!, BRAINSTORM_PROMPT);
      await page!
        .getByTestId("message-user")
        .filter({ hasText: "Brainstorm it with me" })
        .waitFor({ timeout: 15_000 });
      const response = await waitForPromptTurn(page!, beforeCount, 180_000);
      const afterFiles = snapshotDir(targetRepo);
      const changed = JSON.stringify(beforeFiles) !== JSON.stringify(afterFiles);
      evidence.excerpts = {
        ...evidence.excerpts,
        brainstorm: truncate(response),
      };
      if (changed) {
        throw new Error(`Target repository was modified during brainstorming: ${JSON.stringify(afterFiles)}`);
      }
      if (!response.includes("?")) {
        throw new Error(`Expected requirements questions in response, got: ${truncate(response)}`);
      }
      return { askedQuestion: true, filesUnchanged: true, excerpt: truncate(response, 400) };
    });

    await runStep("answer through browser and verify Pi receives it", async () => {
      const beforeFiles = snapshotDir(targetRepo);
      const beforeCount = await page!.getByTestId("message-assistant").count();
      await sendPrompt(page!, BRAINSTORM_ANSWER);
      await page!
        .getByTestId("message-user")
        .filter({ hasText: "positional name argument" })
        .waitFor({ timeout: 15_000 });
      const response = await waitForPromptTurn(page!, beforeCount, 180_000);
      const afterFiles = snapshotDir(targetRepo);
      const changed = JSON.stringify(beforeFiles) !== JSON.stringify(afterFiles);
      evidence.excerpts = {
        ...evidence.excerpts,
        answerResponse: truncate(response),
      };
      if (changed) {
        throw new Error("Target repository was modified before implementation was approved");
      }
      if (response.trim().length === 0) {
        throw new Error("Pi returned an empty response after the browser answer");
      }
      const referencesAnswer = /world|positional|console\.log/i.test(response);
      if (!referencesAnswer && !response.includes("?")) {
        throw new Error(`Response did not acknowledge the answer: ${truncate(response)}`);
      }
      return { userMessageVisible: true, referencesAnswer, excerpt: truncate(response, 400) };
    });

    await runStep("real confirm and select dialogs through the browser", async () => {
      await sendPrompt(page!, "/rpc-dialogs confirm");
      await page!
        .getByTestId("dialog-title")
        .filter({ hasText: "Confirm dialog test" })
        .waitFor({ timeout: 30_000 });
      await page!.getByTestId("dialog-confirm-yes").click();
      await page!.getByTestId("dialog").waitFor({ state: "detached", timeout: 15_000 });
      await page!
        .getByTestId("notifications")
        .filter({ hasText: "rpc-dialogs: confirm=true" })
        .waitFor({ timeout: 15_000 });

      await sendPrompt(page!, "/rpc-dialogs select");
      await page!
        .getByTestId("dialog-title")
        .filter({ hasText: "Select a greeting" })
        .waitFor({ timeout: 30_000 });
      await page!.getByTestId("dialog-option-1").click();
      await page!.getByTestId("dialog").waitFor({ state: "detached", timeout: 15_000 });
      await page!
        .getByTestId("notifications")
        .filter({ hasText: "rpc-dialogs: select=Hi" })
        .waitFor({ timeout: 15_000 });
      return { confirm: "yes", select: "Hi" };
    });

    await runStep("steer and queued follow-up preserve ordering on a real run", async () => {
      const beforeCount = await page!.getByTestId("message-assistant").count();
      await sendPrompt(
        page!,
        "Use the bash tool to run `sleep 8` right now. While it runs, wait for steering and follow-up messages. When instructions arrive, obey them in order.",
      );
      await page!
        .getByTestId("message-user")
        .filter({ hasText: "wait for steering and follow-up messages" })
        .waitFor({ timeout: 15_000 });
      await waitUntil(
        async () => (await agentStatus(page!)).includes("Agent streaming"),
        120_000,
        "streaming for steer/follow-up",
      );
      await page!
        .locator('[data-testid="tool-item"][data-state="running"]')
        .first()
        .waitFor({ timeout: 90_000 });

      await page!
        .getByTestId("composer-input")
        .fill("STEER_MARKER: reply with exactly: STEERED");
      await page!.getByTestId("composer-mode-steer").check();
      await page!.getByTestId("composer-send").click();

      await page!
        .getByTestId("composer-input")
        .fill("FOLLOW_MARKER: after STEERED, reply with exactly: FOLLOWED");
      await page!.getByTestId("composer-mode-follow-up").check();
      await page!.getByTestId("composer-send").click();

      await waitUntil(
        async () =>
          (await agentStatus(page!)).includes("Agent ready") &&
          (await page!.getByTestId("message-assistant").count()) > beforeCount,
        180_000,
        "steer/follow-up run settled",
      );
      const texts = await assistantTexts(page!);
      const combined = texts.slice(beforeCount).join("\n");
      const steerPosition = combined.indexOf("STEERED");
      const followPosition = combined.indexOf("FOLLOWED");
      evidence.excerpts = {
        ...evidence.excerpts,
        steerFollowUp: truncate(combined),
      };
      if (steerPosition === -1 || followPosition === -1 || steerPosition >= followPosition) {
        throw new Error(
          `Expected STEERED before FOLLOWED, got: ${truncate(combined)}`,
        );
      }
      return { steerBeforeFollowUp: true, excerpt: truncate(combined, 400) };
    });

    await runStep("refresh during streaming keeps history without duplicate prompts", async () => {
      const beforeCount = await page!.getByTestId("message-assistant").count();
      await sendPrompt(page!, LONG_TOOL_PROMPT);
      await page!
        .getByTestId("message-user")
        .filter({ hasText: "sleep 15" })
        .waitFor({ timeout: 15_000 });
      await waitUntil(
        async () => (await agentStatus(page!)).includes("Agent streaming"),
        120_000,
        "agent streaming",
      );
      await waitUntil(
        async () =>
          (await page!.getByTestId("tool-item").count()) > 0 ||
          (await page!.getByTestId("message-assistant").count()) > beforeCount,
        120_000,
        "streaming activity",
      );

      await page!.reload();
      await waitUntil(
        async () => (await connectionStatus(page!)).includes("Connected"),
        15_000,
        "reconnected browser",
      );
      await page!
        .getByTestId("message-user")
        .filter({ hasText: "Brainstorm it with me" })
        .waitFor({ timeout: 15_000 });
      await page!
        .getByTestId("message-user")
        .filter({ hasText: "sleep 15" })
        .waitFor({ timeout: 15_000 });
      const longPromptCount = await page!
        .getByTestId("message-user")
        .filter({ hasText: "sleep 15" })
        .count();
      if (longPromptCount !== 1) {
        throw new Error(`Expected exactly one long prompt after refresh, got ${longPromptCount}`);
      }
      await waitUntil(
        async () => (await agentStatus(page!)).includes("Agent streaming"),
        20_000,
        "still streaming after refresh",
      );
      return { historyRestored: true, duplicatePrompts: 0 };
    });

    await runStep("abort active run and confirm Pi bridge stays usable", async () => {
      const beforeStopFiles = snapshotDir(targetRepo);
      await page!.getByTestId("clear-queue-checkbox").check();
      await page!.getByTestId("stop-button").click();
      await waitUntil(
        async () => (await agentStatus(page!)).includes("Agent stopped"),
        30_000,
        "agent stopped",
      );
      await waitUntil(
        async () => (await connectionStatus(page!)).includes("Connected"),
        5_000,
        "bridge still connected",
      );
      if (piPid === undefined || !pidExists(piPid)) {
        throw new Error("Pi process died during abort");
      }
      const afterStopFiles = snapshotDir(targetRepo);
      if (JSON.stringify(beforeStopFiles) !== JSON.stringify(afterStopFiles)) {
        throw new Error("Unexpected target repository change during sleep/abort");
      }

      // The same Pi session must accept new work after aborting.
      const beforeCount = await page!.getByTestId("message-assistant").count();
      await sendPrompt(page!, "Reply with exactly: OK");
      await page!
        .getByTestId("message-user")
        .filter({ hasText: "Reply with exactly: OK" })
        .waitFor({ timeout: 15_000 });
      const response = await waitForPromptTurn(page!, beforeCount, 120_000);
      evidence.excerpts = {
        ...evidence.excerpts,
        afterAbort: truncate(response),
      };
      if (response.trim().length === 0) {
        throw new Error("Pi did not respond after abort");
      }
      return { stopped: true, piAliveAfterAbort: true, postAbortResponse: truncate(response, 200) };
    });

    await runStep("shutdown leaves no Pi child process", async () => {
      await page!.screenshot({ path: SCREENSHOT_PATH, fullPage: true });
      await page!.getByTestId("shutdown-button").click();
      await waitUntil(
        async () => (await connectionStatus(page!)).includes("Disconnected"),
        15_000,
        "bridge disconnected",
      );
      await server.closed;
      if (piPid !== undefined) {
        await waitUntil(() => !pidExists(piPid!), 10_000, "Pi process exit");
      }
      if (pageErrors.length > 0) {
        throw new Error(`Browser page errors: ${pageErrors.join("; ")}`);
      }
      return { disconnected: true, piPid, piExited: piPid !== undefined ? !pidExists(piPid) : true };
    });
  } catch (error) {
    failure = error;
    evidence.error = error instanceof Error ? error.message : String(error);
  } finally {
    evidence.finishedAt = new Date().toISOString();
    try {
      await browser?.close();
    } catch {
      // ignore cleanup errors
    }
    try {
      await server.run.shutdownDirect();
    } catch {
      // ignore cleanup errors
    }
    try {
      await server.close();
    } catch {
      // ignore cleanup errors
    }
    rmSync(tempRoot, { recursive: true, force: true });
    mkdirSync(join(EVIDENCE_PATH, ".."), { recursive: true });
    writeFileSync(EVIDENCE_PATH, `${JSON.stringify(evidence, null, 2)}\n`);
    process.stdout.write(`\n[live] Evidence written to ${EVIDENCE_PATH}\n`);
  }

  if (failure) throw failure;
}

main().catch((error: unknown) => {
  process.stderr.write(`\n[live] FAILED: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
  process.exitCode = 1;
});
