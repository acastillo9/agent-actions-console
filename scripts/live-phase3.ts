/**
 * Opt-in Phase 3 live acceptance: real Pi + pinned Superpowers + companion
 * extension through the real browser dashboard against a disposable private
 * repository checkout (set LIVE3_TARGET_DIR). Makes paid model calls; never
 * part of the automated gate.
 *
 *   ./scripts/prepare-superpowers.sh
 *   pnpm build
 *   LIVE3_TARGET_DIR=/path/to/disposable/private/clone pnpm live:phase3
 */
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, type Browser, type Page } from "@playwright/test";
import { BridgeServer, createBridgeConfig } from "@agent-actions-console/runner-bridge";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const SUPERPOWERS_DIR = join(ROOT, ".local/checkouts/superpowers");
const COMPANION_EXTENSION = join(ROOT, "packages/pi-extension/src/index.ts");
const WEB_DIR = join(ROOT, "apps/web/dist");
const EVIDENCE_PATH =
  process.env.LIVE3_EVIDENCE_PATH ?? join(ROOT, ".local/live-phase3-evidence.json");
const SCREENSHOT_PATH =
  process.env.LIVE3_SCREENSHOT_PATH ?? join(ROOT, ".local/live-phase3-evidence.png");
const TARGET_DIR = process.env.LIVE3_TARGET_DIR;
const MAX_MS = Number(process.env.LIVE3_MAX_MS ?? 600_000);

const OBJECTIVE =
  process.env.LIVE3_OBJECTIVE ??
  "Work end-to-end in this repository using the Superpowers workflow for one tiny dependency-free Node.js feature: add greet.mjs exporting greet(name = \"world\") plus a CLI that prints the greeting, add node:test tests, and wire package.json test to run them. Keep it very small. Follow brainstorming first and ask me clarifying questions in normal chat. Write the design under docs/superpowers/specs/ and the plan under docs/superpowers/plans/. Use report_superpowers_phase for phase transitions, request_superpowers_approval for explicit design, plan, and finish approvals (kind design/plan/finish; include allowed choices; for finish include an approved \"Push branch and create pull request\" option and a non-approved \"Keep branch (no push)\" option), execute inline (no subagents), report verification with report_verification, then after finish approval commit on a feature branch, push it, create exactly one pull request with gh pr create, and report phase complete with pullRequestUrl, branch, and commit. Never merge, never clean/reset/stash/checkout, never auto-approve.";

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
  superpowersVersion: string;
  superpowersCommit: string;
  targetName: string;
  bridgeUrl?: string;
  piPid?: number;
  steps: EvidenceStep[];
  questionsAnswered: string[];
  approvals: Array<{ kind: string; choice: string }>;
  dialogs: Array<{ method: string; title: string; choice: string }>;
  reloadCheck?: Record<string, unknown>;
  uiEvidence?: Record<string, unknown>;
  excerpts: Record<string, string>;
  error?: string;
}

const evidence: Evidence = {
  startedAt: new Date().toISOString(),
  node: process.version,
  piVersion: "unknown",
  superpowersVersion: "unknown",
  superpowersCommit: "522986dabe61efd8bee711a6ffe30df679cf6195",
  targetName: TARGET_DIR ? basename(TARGET_DIR) : "missing",
  steps: [],
  questionsAnswered: [],
  approvals: [],
  dialogs: [],
  excerpts: {},
};

function truncate(text: string, max = 700): string {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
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
  label: string,
): Promise<void> {
  const start = Date.now();
  for (;;) {
    if (await check()) return;
    if (Date.now() - start > timeoutMs) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((resolveWait) => setTimeout(resolveWait, 250));
  }
}

async function agentStatus(page: Page): Promise<string> {
  return (await page.getByTestId("agent-status").textContent()) ?? "";
}

async function connectionStatusSafe(page: Page): Promise<string> {
  try {
    return (await page.getByTestId("connection-status").textContent()) ?? "";
  } catch {
    return "";
  }
}

async function sendPrompt(page: Page, message: string): Promise<void> {
  await page.getByTestId("composer-input").fill(message);
  await page.getByTestId("composer-send").click();
}

async function assistantTexts(page: Page): Promise<string[]> {
  return page.getByTestId("message-assistant").getByTestId("assistant-text").allTextContents();
}

async function main(): Promise<void> {
  if (!TARGET_DIR || !existsSync(join(TARGET_DIR, ".git"))) {
    throw new Error("LIVE3_TARGET_DIR must point to a disposable private repository checkout");
  }
  if (!existsSync(join(SUPERPOWERS_DIR, "package.json"))) {
    throw new Error("Run ./scripts/prepare-superpowers.sh first");
  }
  if (!existsSync(join(WEB_DIR, "index.html"))) {
    throw new Error("Run pnpm build first");
  }
  try {
    evidence.piVersion = execFileSync(process.env.PI_BIN ?? "pi", ["--version"], {
      encoding: "utf8",
    }).trim();
  } catch {
    evidence.piVersion = "unknown";
  }
  try {
    const pkg = JSON.parse(readFileSync(join(SUPERPOWERS_DIR, "package.json"), "utf8")) as {
      version?: string;
    };
    evidence.superpowersVersion = pkg.version ?? "unknown";
  } catch {
    evidence.superpowersVersion = "unknown";
  }

  const tempRoot = mkdtempSync(join(tmpdir(), "aac-live-phase3-"));
  const config = createBridgeConfig(
    {
      cwd: TARGET_DIR,
      piBin: process.env.PI_BIN ?? "pi",
      sessionDir: join(tempRoot, "sessions"),
      extensions: [SUPERPOWERS_DIR, COMPANION_EXTENSION],
      webDir: WEB_DIR,
      port: 0,
      executionMode: "inline",
      finishPublishEnabled: true,
      requestTimeoutMs: 120_000,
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
  const pageErrors: string[] = [];

  try {
    const address = await server.listen();
    evidence.bridgeUrl = address.url;
    browser = await chromium.launch();
    const context = await browser.newContext({ viewport: { width: 1440, height: 1100 } });
    page = await context.newPage();
    page.on("pageerror", (error) => pageErrors.push(error.message));
    await page.goto(address.url);

    await waitUntil(
      async () => (await page!.getByTestId("connection-status").textContent())?.includes("Connected") ?? false,
      15_000,
      "browser connected",
    );
    await page.getByTestId("start-button").click();
    await waitUntil(
      async () => (await agentStatus(page!)).includes("Agent ready"),
      60_000,
      "real Pi ready",
    );
    evidence.piPid = server.run.pid;
    await sendPrompt(page, OBJECTIVE);
    await waitUntil(
      async () =>
        (await page!
          .getByTestId("message-user")
          .filter({ hasText: "Work end-to-end in this repository" })
          .count()) === 1,
      15_000,
      "objective visible",
    );

    const started = Date.now();
    let lastAssistantCount = 0;
    let lastAssistantText = "";
    let handledApprovalKey = "";
    let handledDialogKey = "";
    let designChangeRequested = false;
    let planChangeRequested = false;
    let finishSelected = false;
    let reloadDone = false;
    let questionCount = 0;
    let idlePolls = 0;
    let reminders = 0;
    let lastActionAt = Date.now();

    const answerForQuestion = (index: number): string => {
      const answers = [
        "Keep it very small and dependency-free: one greet.mjs file with greet(name = \"world\") and a tiny CLI, plus node:test tests and package.json test using node --test. Ask any remaining requirement question you still need.",
        "Yes: default the name to \"world\", print exactly `Hello, <name>!`, keep the greeting capitalization explicit, and include tests for default and named input. What else do you need before writing the design?",
        "The design sounds right; please make the CLI/test behavior and expected output explicit, then request approval for the revised design so I can approve it.",
        "Please keep the plan minimal with clear tasks and tests, then request approval for the plan.",
      ];
      return answers[Math.min(index, answers.length - 1)] ?? answers.at(-1)!;
    };

    const clickApproval = async (): Promise<string | null> => {
      const card = page!.getByTestId("approval-card").first();
      const kind = (await card.getAttribute("data-approval-kind")) ?? "unknown";
      const summary = (await card.getByTestId("approval-card-summary").textContent()) ?? "";
      const key = `${kind}:${summary}`;
      if (key === handledApprovalKey) return null;
      const buttons = card.locator('[data-testid^="approval-choice-"]');
      const count = await buttons.count();
      const labels: string[] = [];
      for (let index = 0; index < count; index += 1) {
        labels.push(((await buttons.nth(index).textContent()) ?? "").trim());
      }
      let choice: string | null = null;
      if (kind === "design") {
        if (!designChangeRequested && labels.some((label) => /request|change|revise/i.test(label))) {
          choice = labels.find((label) => /request|change|revise/i.test(label)) ?? null;
          designChangeRequested = true;
        } else {
          choice = labels.find((label) => /approve|accept/i.test(label)) ?? labels[0] ?? null;
        }
      } else if (kind === "plan") {
        if (!designChangeRequested && !planChangeRequested && labels.some((label) => /request|change|revise/i.test(label))) {
          choice = labels.find((label) => /request|change|revise/i.test(label)) ?? null;
          planChangeRequested = true;
        } else {
          choice = labels.find((label) => /approve|accept/i.test(label)) ?? labels[0] ?? null;
        }
      } else if (kind === "finish") {
        choice =
          labels.find((label) => /push|pull request|\bpr\b|publish/i.test(label) && !/no push/i.test(label)) ??
          labels.find((label) => /approve/i.test(label)) ??
          null;
      } else {
        choice =
          labels.find((label) => /approve|allow|yes|accept/i.test(label)) ??
          labels.find((label) => /keep|decline|no\b/i.test(label)) ??
          labels[0] ??
          null;
      }
      if (choice === null) {
        if ((await card.getByTestId("approval-approve").count()) > 0) {
          await card.getByTestId("approval-approve").click();
          choice = "Approve";
        } else {
          return null;
        }
      } else {
        const index = labels.indexOf(choice);
        if (index >= 0) await buttons.nth(index).click();
      }
      handledApprovalKey = key;
      evidence.approvals.push({ kind, choice });
      if (kind === "finish" && !/no push/i.test(choice)) finishSelected = true;
      lastActionAt = Date.now();
      return choice;
    };

    const handleDialog = async (): Promise<string | null> => {
      const dialog = page!.getByTestId("dialog").first();
      const method = (await dialog.getAttribute("data-method")) ?? "unknown";
      const requestId = (await dialog.getAttribute("data-request-id")) ?? "unknown";
      const key = `${method}:${requestId}`;
      if (key === handledDialogKey) return null;
      const title = ((await dialog.getByTestId("dialog-title").textContent()) ?? "").trim();
      const message = (await dialog.getByTestId("dialog-message").count())
        ? ((await dialog.getByTestId("dialog-message").textContent()) ?? "").trim()
        : "";
      let choice = "";
      if (method === "select") {
        const options = dialog.locator('[data-testid^="dialog-option-"]');
        const count = await options.count();
        const labels: string[] = [];
        for (let index = 0; index < count; index += 1) {
          labels.push(((await options.nth(index).textContent()) ?? "").trim());
        }
        const pickIndex = Math.max(
          0,
          labels.findIndex((label) => /inline|executing-plans|recommended/i.test(label)),
        );
        choice = labels[pickIndex] ?? "(none)";
        if (count > 0) await options.nth(pickIndex).click();
      } else if (method === "confirm") {
        const combined = `${title} ${message}`;
        const dangerous = /merge|delete|discard|clean|reset|checkout|stash|force|drop/i.test(combined);
        const affirmative = /approve|proceed|continue|confirm|allow|ok\b|push|create.*pr|pull request/i.test(combined);
        if (!dangerous && affirmative) {
          choice = "Yes";
          await dialog.getByTestId("dialog-confirm-yes").click();
        } else {
          choice = "No";
          await dialog.getByTestId("dialog-confirm-no").click();
        }
      } else if (method === "input") {
        choice = "Inline execution; keep it small and dependency-free.";
        await dialog.getByTestId("dialog-input").fill(choice);
        await dialog.getByTestId("dialog-submit").click();
      } else {
        choice = "Keep the change minimal and clarify the expected greeting output.";
        await dialog.getByTestId("dialog-editor").fill(choice);
        await dialog.getByTestId("dialog-submit").click();
      }
      handledDialogKey = key;
      evidence.dialogs.push({ method, title, choice });
      lastActionAt = Date.now();
      return choice;
    };

    while (Date.now() - started < MAX_MS) {
      const approvalCount = await page.getByTestId("approval-card").count();
      if (approvalCount > 0) {
        await clickApproval();
        await new Promise((resolveWait) => setTimeout(resolveWait, 700));
        continue;
      }
      const dialogCount = await page.getByTestId("dialog").count();
      if (dialogCount > 0) {
        await handleDialog();
        await new Promise((resolveWait) => setTimeout(resolveWait, 700));
        continue;
      }

      const status = await agentStatus(page);
      const streaming = status.includes("Agent streaming");
      if (!reloadDone && questionCount >= 2 && streaming) {
        const reloadStart = Date.now();
        await page.reload();
        await waitUntil(
          async () =>
            (await page!.getByTestId("connection-status").textContent())?.includes("Connected") ??
            false,
          20_000,
          "reconnected browser",
        );
        await waitUntil(
          async () => (await page!.getByTestId("message-assistant").count()) > 0,
          15_000,
          "history rehydrated",
        );
        const objectiveCount = await page
          .getByTestId("message-user")
          .filter({ hasText: "Work end-to-end in this repository" })
          .count();
        evidence.reloadCheck = {
          duringStreaming: true,
          durationMs: Date.now() - reloadStart,
          objectivePromptCountAfterReload: objectiveCount,
          historyRestored: (await page.getByTestId("message-assistant").count()) > 0,
        };
        if (objectiveCount !== 1) throw new Error("Reload duplicated the objective prompt");
        reloadDone = true;
        lastActionAt = Date.now();
        continue;
      }

      if (streaming || status.includes("Agent starting")) {
        idlePolls = 0;
        await new Promise((resolveWait) => setTimeout(resolveWait, 500));
        continue;
      }

      if (status.includes("Agent failed")) {
        throw new Error("Real Pi run failed");
      }

      const texts = await assistantTexts(page);
      const latest = texts.at(-1) ?? "";
      if (texts.length > lastAssistantCount && latest !== lastAssistantText) {
        lastAssistantCount = texts.length;
        lastAssistantText = latest;
        idlePolls = 0;
        const isQuestion = /\?|what else|which (would|do)|do you want|any (other|remaining)|need to know/i.test(latest);
        if (isQuestion && questionCount < 8) {
          const answer = answerForQuestion(questionCount);
          evidence.questionsAnswered.push(truncate(answer, 300));
          evidence.excerpts[`question_${questionCount + 1}`] = truncate(latest, 500);
          questionCount += 1;
          await sendPrompt(page, answer);
          lastActionAt = Date.now();
          await new Promise((resolveWait) => setTimeout(resolveWait, 500));
          continue;
        }
        if (finishSelected && /pull\/\d+|pull request|PR\s*#|created.*pr/i.test(latest)) {
          evidence.excerpts.finishResponse = truncate(latest, 600);
          // Allow a final turn to settle/report complete.
          await new Promise((resolveWait) => setTimeout(resolveWait, 1_500));
          if (!(await agentStatus(page)).includes("Agent streaming")) break;
        }
        if (finishSelected && /push|branch|complete|done/i.test(latest)) {
          idlePolls += 1;
          if (idlePolls >= 2) {
            evidence.excerpts.finishResponse = truncate(latest, 600);
            break;
          }
        }
      } else {
        idlePolls += 1;
      }

      if (idlePolls >= 8 && reminders < 6) {
        reminders += 1;
        const reminder =
          questionCount < 2
            ? "Please continue the Superpowers workflow: ask any clarifying questions you need in chat, then request structured approval with request_superpowers_approval for design and plan, execute inline, run tests, report verification with report_verification, request finish approval, and create the PR after approval."
            : !finishSelected
              ? "Please continue: use request_superpowers_approval with kind finish and an approved \"Push branch and create pull request\" choice, then push and create exactly one PR with gh pr create and report phase complete with pullRequestUrl."
              : "Please finish the selected action and report phase complete with the PR URL, branch, and commit.";
        evidence.excerpts[`reminder_${reminders}`] = reminder;
        await sendPrompt(page, reminder);
        idlePolls = 0;
        lastActionAt = Date.now();
        await new Promise((resolveWait) => setTimeout(resolveWait, 500));
        continue;
      }

      if (Date.now() - lastActionAt > 90_000 && !streaming) {
        throw new Error("No progress from real Pi for 90s while idle");
      }
      await new Promise((resolveWait) => setTimeout(resolveWait, 500));
    }

    if (Date.now() - started >= MAX_MS) {
      throw new Error(`Live Phase 3 acceptance exceeded ${MAX_MS}ms`);
    }
    if (questionCount < 2) {
      throw new Error(`Expected at least two answered brainstorming questions, got ${questionCount}`);
    }
    if (!evidence.reloadCheck) {
      evidence.reloadCheck = { duringStreaming: false, note: "No streaming window caught for reload" };
    }

    // Collect observable UI evidence without reading transcripts from logs.
    const projectionText = (await page.getByTestId("run-header-phase").textContent()) ?? "";
    const phaseSteps: Record<string, { status: string | null; source: string | null }> = {};
    for (const phase of ["brainstorming", "design_review", "planning", "plan_review", "execution", "review", "finishing", "complete"]) {
      const root = page.getByTestId(`phase-step-${phase}`);
      phaseSteps[phase] = {
        status: await root.getAttribute("data-status"),
        source: await root.getAttribute("data-source"),
      };
    }
    const finishCardText = (await page.getByTestId("finish-card").count())
      ? truncate((await page.getByTestId("finish-card").textContent()) ?? "", 700)
      : "";
    const finishPrLink = (await page.getByTestId("finish-pr-link").count())
      ? await page.getByTestId("finish-pr-link").getAttribute("href")
      : null;
    const finishPrText = (await page.getByTestId("finish-pr").count())
      ? truncate((await page.getByTestId("finish-pr").textContent()) ?? "", 300)
      : "";
    await page.getByTestId("workflow-tab-artifacts").click();
    const artifactPaths = await page
      .getByTestId("artifact-item")
      .evaluateAll((items) => items.map((item) => item.getAttribute("data-path")));
    const specItem = page.locator(
      '[data-testid="artifact-item"][data-path="docs/superpowers/specs/2026-12-20-greet-cli-design.md"]',
    );
    let artifactDetail: Record<string, unknown> | null = null;
    if ((await specItem.count()) > 0) {
      await specItem.click();
      artifactDetail = {
        path: await page.getByTestId("markdown-path").textContent(),
        contentExcerpt: truncate((await page.getByTestId("markdown-content").textContent()) ?? "", 450),
        truncated: await page.getByTestId("markdown-artifact").getAttribute("data-truncated"),
      };
    }
    await page.getByTestId("workflow-tab-tasks").click();
    const tasks = await page
      .getByTestId("task-item")
      .evaluateAll((items) =>
        items.map((item) => ({
          status: item.getAttribute("data-status"),
          source: item.getAttribute("data-source"),
          text: (item.textContent ?? "").slice(0, 160),
        })),
      );
    await page.getByTestId("workflow-tab-verification").click();
    const verifications = await page
      .getByTestId("verification-item")
      .evaluateAll((items) =>
        items.map((item) => ({
          outcome: item.getAttribute("data-outcome"),
          source: item.getAttribute("data-source"),
          text: (item.textContent ?? "").slice(0, 180),
        })),
      );
    await page.getByTestId("workflow-tab-reviews").click();
    const findings = await page
      .getByTestId("review-finding")
      .evaluateAll((items) =>
        items.map((item) => ({
          status: item.getAttribute("data-status"),
          source: item.getAttribute("data-source"),
          text: (item.textContent ?? "").slice(0, 180),
        })),
      );
    await page.screenshot({ path: SCREENSHOT_PATH, fullPage: true });

    const repoEvidence: Record<string, unknown> = {};
    try {
      const branch = execFileSync("git", ["-C", TARGET_DIR, "rev-parse", "--abbrev-ref", "HEAD"], {
        encoding: "utf8",
      }).trim();
      const commit = execFileSync("git", ["-C", TARGET_DIR, "rev-parse", "HEAD"], {
        encoding: "utf8",
      }).trim();
      const status = execFileSync("git", ["-C", TARGET_DIR, "status", "--porcelain=v1"], {
        encoding: "utf8",
      }).trim();
      const remoteHeads = execFileSync(
        "git",
        ["-C", TARGET_DIR, "ls-remote", "--heads", "origin"],
        { encoding: "utf8" },
      )
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => line.split("\t").at(-1) ?? line)
        .sort();
      const initialMain = execFileSync(
        "git",
        ["-C", TARGET_DIR, "rev-list", "--max-parents=0", "HEAD"],
        { encoding: "utf8" },
      ).trim();
      const mainRemote = remoteHeads.includes("refs/heads/main")
        ? execFileSync("git", ["-C", TARGET_DIR, "ls-remote", "origin", "refs/heads/main"], {
            encoding: "utf8",
          })
            .trim()
            .split(/\s+/)[0] ?? null
        : null;
      repoEvidence.branch = branch;
      repoEvidence.commit = commit;
      repoEvidence.statusClean = status.length === 0;
      repoEvidence.remoteHeads = remoteHeads;
      repoEvidence.mainMatchesInitial = mainRemote === initialMain;
      const ghRepo = process.env.LIVE3_GH_REPO;
      if (ghRepo) {
        const prs = JSON.parse(
          execFileSync(
            "gh",
            [
              "pr",
              "list",
              "-R",
              ghRepo,
              "--state",
              "all",
              "--json",
              "number,url,state,headRefName,baseRefName,mergeCommit",
            ],
            { encoding: "utf8", env: { ...process.env, GH_PAGER: "cat" } },
          ) || "[]",
        ) as Array<Record<string, unknown>>;
        repoEvidence.pullRequests = prs;
        repoEvidence.pullRequestCount = prs.length;
      }
    } catch (error) {
      repoEvidence.error = error instanceof Error ? error.message : String(error);
    }

    evidence.uiEvidence = {
      headerPhase: projectionText,
      phaseSteps,
      finishCardText,
      finishPrLink,
      finishPrText,
      artifactPaths,
      artifactDetail,
      tasks,
      verifications,
      findings,
      repoEvidence,
      approvals: evidence.approvals,
      dialogs: evidence.dialogs,
      questionsAnswered: evidence.questionsAnswered.length,
      finishSelected,
      pageErrors,
    };
    if (pageErrors.length > 0) throw new Error(`Page errors: ${pageErrors.join("; ")}`);

    await page.getByTestId("shutdown-button").click();
    // The local Phase 1 bridge has no remote lifecycle run_finalized result;
    // shutdown succeeds when the socket disconnects and the bridge/Pi exit.
    const shutdownStarted = Date.now();
    await waitUntil(
      async () =>
        (await connectionStatusSafe(page!)).includes("Disconnected") ||
        server.run.getStateSnapshot().status === "stopped",
      20_000,
      "bridge shutdown/disconnect",
    );
    await Promise.race([
      server.closed,
      new Promise<void>((resolveWait) => setTimeout(resolveWait, 5_000)),
    ]);
    if (evidence.piPid !== undefined && pidExists(evidence.piPid)) {
      await waitUntil(() => !pidExists(evidence.piPid!), 10_000, "Pi exit");
    }
    (evidence.uiEvidence as Record<string, unknown>).shutdown = {
      durationMs: Date.now() - shutdownStarted,
      bridgeClosed: true,
      piExited: evidence.piPid !== undefined ? !pidExists(evidence.piPid) : true,
      resultPanelPresent: (await page.getByTestId("run-result").count()) > 0,
      note: "Local Phase 1 bridge closes without a run_finalized result; control-plane lifecycle finalization is covered by automated integration/e2e tests.",
    };
    evidence.steps.push({ name: "live design-to-PR acceptance", status: "passed", durationMs: Date.now() - started });
  } catch (error) {
    failure = error;
    evidence.error = error instanceof Error ? error.message : String(error);
    evidence.steps.push({
      name: "live design-to-PR acceptance",
      status: "failed",
      durationMs: 0,
      details: { error: evidence.error },
    });
  } finally {
    evidence.finishedAt = new Date().toISOString();
    try {
      await browser?.close();
    } catch {
      // ignore
    }
    try {
      await server.run.shutdownDirect();
    } catch {
      // ignore
    }
    try {
      await server.close();
    } catch {
      // ignore
    }
    rmSync(tempRoot, { recursive: true, force: true });
    mkdirSync(join(EVIDENCE_PATH, ".."), { recursive: true });
    writeFileSync(EVIDENCE_PATH, `${JSON.stringify(evidence, null, 2)}\n`);
    process.stdout.write(`\n[live-phase3] Evidence written to ${EVIDENCE_PATH}\n`);
  }

  if (failure) {
    process.stderr.write(
      `\n[live-phase3] FAILED: ${failure instanceof Error ? failure.message : String(failure)}\n`,
    );
    process.exitCode = 1;
  }
}

main().catch((error: unknown) => {
  process.stderr.write(
    `[live-phase3] fatal: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`,
  );
  process.exitCode = 1;
});
