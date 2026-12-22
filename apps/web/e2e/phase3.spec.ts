import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { expect, test } from "@playwright/test";

const ROOT = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
const BASE_URL = "http://127.0.0.1:4319";
const OPERATOR_TOKEN = "phase3-e2e-operator-token-0123456789abcdef";
const RUNNER_TOKEN = "phase3-e2e-runner-token-0123456789abcdefghij";

function startFixture(): {
  child: ChildProcessWithoutNullStreams;
  ready: Promise<void>;
  stderr: () => string;
} {
  const child = spawn(
    resolve(ROOT, "node_modules/.bin/tsx"),
    [resolve(ROOT, "tests/fixtures/phase3-e2e.ts")],
    { cwd: ROOT, env: { ...process.env }, stdio: ["ignore", "pipe", "pipe"] },
  );
  let stderrText = "";
  child.stderr.on("data", (chunk: Buffer) => {
    stderrText += chunk.toString("utf8");
  });
  const ready = new Promise<void>((resolveReady, rejectReady) => {
    let stdoutText = "";
    const timer = setTimeout(() => {
      rejectReady(new Error(`Phase 3 fixture did not start: ${stderrText.slice(0, 800)}`));
    }, 30_000);
    child.stdout.on("data", (chunk: Buffer) => {
      stdoutText += chunk.toString("utf8");
      if (stdoutText.includes("phase3 e2e fixture ready")) {
        clearTimeout(timer);
        resolveReady();
      }
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      rejectReady(new Error(`Phase 3 fixture exited early (${code}): ${stderrText.slice(0, 800)}`));
    });
  });
  return { child, ready, stderr: () => stderrText };
}

async function stopFixture(child: ChildProcessWithoutNullStreams): Promise<void> {
  if (child.exitCode !== null) return;
  child.kill("SIGTERM");
  await Promise.race([
    new Promise<void>((resolveExit) => child.once("exit", () => resolveExit())),
    new Promise<void>((resolveTimeout) =>
      setTimeout(() => {
        child.kill("SIGKILL");
        resolveTimeout();
      }, 6_000),
    ),
  ]);
}

test("supervised design -> plan -> tasks/review/verify -> explicit finish PR is safe, replayable, and keyboard operable", async ({
  page,
}) => {
  test.setTimeout(90_000);
  const fixture = startFixture();
  const pageErrors: string[] = [];
  const remoteRequests: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  page.on("request", (request) => {
    if (request.url().includes("example.com")) remoteRequests.push(request.url());
  });
  try {
    await fixture.ready;
    await page.goto(`${BASE_URL}/`);
    await page.getByTestId("login-token").fill(OPERATOR_TOKEN);
    await page.getByTestId("login-submit").click();
    await expect(page.getByTestId("run-list")).toBeVisible();
    const runItem = page.getByTestId("run-item").first();
    await expect(runItem.getByTestId("run-item-status")).toHaveText("ready");
    await runItem.locator("a").click();
    await expect(page.getByTestId("run-header")).toBeVisible();
    await expect(page.getByTestId("run-header-repo")).toHaveText("acme/target");
    await expect(page.getByTestId("run-header-model")).toHaveText("fake-model");
    await expect(page.getByTestId("run-header-phase")).toHaveText("unknown");
    await expect(page.getByTestId("run-header-evidence")).toHaveText("unknown");
    await expect(page.getByTestId("run-header-cost")).toHaveText("not reported");
    await expect(page.getByTestId("connection-status")).toContainText("Connected");

    await page.getByTestId("start-button").click();
    await expect(page.getByTestId("agent-status")).toContainText("Agent ready");
    await page.getByTestId("composer-input").fill("phase3 workflow");
    await page.getByTestId("composer-send").click();

    // Design approval: keyboard activation through the dominant approval card.
    const approvalCard = page.getByTestId("approval-card").first();
    await expect(approvalCard).toBeVisible();
    await expect(approvalCard.getByTestId("approval-card-kind")).toHaveText("design approval");
    await expect(page.getByTestId("approval-card-dialog-title")).toHaveText(
      "Design approval: Approve the demo design",
    );
    await page.getByTestId("approval-choice-0").focus();
    await page.keyboard.press("Enter");
    await expect(page.getByTestId("approval-card").first()).toHaveAttribute(
      "data-approval-kind",
      "plan",
      { timeout: 30_000 },
    );

    // Plan approval.
    await expect(page.getByTestId("approval-card-kind").first()).toHaveText("plan approval");
    await page.getByTestId("approval-choice-0").click();

    // Execution mode choice dialog (inline baseline).
    await expect(page.getByTestId("dialog-title")).toHaveText("Choose execution mode");
    await page.getByTestId("dialog-option-0").click();

    // Finish approval: detached CI options match the enabled explicit publish fixture.
    await expect(page.getByTestId("finish-card")).toBeVisible();
    await expect(page.getByTestId("finish-environment")).toContainText("detached CI");
    await expect(page.getByTestId("finish-option-push_pr")).toHaveAttribute(
      "data-available",
      "true",
    );
    await expect(page.getByTestId("finish-option-merge_local")).toHaveAttribute(
      "data-available",
      "false",
    );
    await expect(page.getByTestId("finish-choice-0")).toHaveText(
      "Push branch and create pull request",
    );
    await page.getByTestId("finish-choice-0").click();

    await expect(page.getByTestId("agent-status")).toContainText("Agent ready", {
      timeout: 30_000,
    });
    await expect(page.getByTestId("run-header-phase")).toHaveText("complete");
    await expect(page.getByTestId("run-header-evidence")).toHaveText("reported");
    await expect(page.getByTestId("run-header-cost")).toHaveText("$0.0123");
    await expect(page.getByTestId("phase-step-design_review")).toHaveAttribute(
      "data-status",
      "completed",
    );
    await expect(page.getByTestId("phase-step-plan_review")).toHaveAttribute(
      "data-status",
      "completed",
    );
    await expect(page.getByTestId("phase-step-design_review")).toHaveAttribute(
      "data-source",
      "reported",
    );
    await expect(page.getByTestId("phase-step-execution")).toHaveAttribute(
      "data-source",
      "reported",
    );
    await expect(page.getByTestId("finish-selected")).toContainText(
      "Push branch and create pull request",
    );
    await expect(page.getByTestId("finish-approved")).toContainText("yes");
    await expect(page.getByTestId("finish-branch")).toContainText("main");
    await expect(page.getByTestId("finish-commit")).toContainText(/[0-9a-f]{40}/);
    await expect(page.getByTestId("finish-pr-link")).toHaveAttribute(
      "href",
      "https://github.com/acme/target/pull/7",
    );
    await expect(page.getByTestId("finish-pr-link")).toHaveAttribute(
      "rel",
      /noopener/,
    );
    await expect(page.getByTestId("finish-parked")).toContainText("Minor naming nit");
    await expect(page.getByTestId("finish-deferred")).toContainText("Add more examples");

    // Artifacts: safe text rendering of malicious HTML/links/remote images.
    await expect(page.getByTestId("workflow-panel-artifacts")).toBeVisible();
    const artifactPaths = await page
      .getByTestId("artifact-item")
      .evaluateAll((items) => items.map((item) => item.getAttribute("data-path")));
    expect(artifactPaths).toEqual(
      expect.arrayContaining([
        "docs/superpowers/specs/2026-12-20-demo-design.md",
        "docs/superpowers/plans/2026-12-20-demo-plan.md",
        ".superpowers/sdd/demo-plan/progress.md",
        ".agent-actions-console/git-diff.patch",
      ]),
    );
    await page
      .locator(
        '[data-testid="artifact-item"][data-path="docs/superpowers/specs/2026-12-20-demo-design.md"]',
      )
      .click();
    const markdownContent = page.getByTestId("markdown-content");
    await expect(markdownContent).toContainText('<img src=x onerror="window.__xss=1">');
    await expect(markdownContent).toContainText("![remote](https://example.com/remote.png)");
    await expect(page.locator("img")).toHaveCount(0);
    await expect(page.locator("script").filter({ hasText: "window.__xss" })).toHaveCount(0);
    const unsafeLinks = await page
      .locator("a")
      .evaluateAll((anchors) =>
        anchors
          .map((anchor) => anchor.getAttribute("href") ?? "")
          .filter((href) => /^(javascript|data):/i.test(href)),
      );
    expect(unsafeLinks).toEqual([]);
    expect(await page.evaluate(() => (window as unknown as { __xss?: unknown }).__xss)).toBeUndefined();
    expect(remoteRequests).toEqual([]);

    // Tasks tab: checked/unchecked/duplicate/malformed plan + ledger completion.
    await page.getByTestId("workflow-tab-tasks").click();
    await expect(page.getByTestId("workflow-panel-tasks")).toBeVisible();
    await expect(page.getByTestId("task-item")).toHaveCount(4);
    await expect(page.getByTestId("task-board")).toContainText("Add greeting flag");
    await expect(page.getByTestId("task-board")).toContainText("Duplicate task title");
    await expect(page.getByTestId("task-notes")).toContainText("malformed checkbox");
    await expect(
      page.locator('[data-testid="task-item"][data-status="completed"]'),
    ).toHaveCount(2);

    // Reviews tab: parked/deferred findings and parser evidence.
    await page.getByTestId("workflow-tab-reviews").click();
    await expect(page.getByTestId("workflow-panel-reviews")).toBeVisible();
    const findingStatuses = await page
      .getByTestId("review-finding")
      .evaluateAll((items) => items.map((item) => item.getAttribute("data-status")));
    expect(findingStatuses).toEqual(["parked", "deferred"]);
    await expect(page.getByTestId("review-timeline")).toContainText("Minor naming nit");
    await expect(page.getByTestId("review-timeline")).toContainText("Add more examples");

    // Verification tab: agent-reported vs observed stays distinct.
    await page.getByTestId("workflow-tab-verification").click();
    const verifications = page.getByTestId("verification-item");
    await expect(verifications).toHaveCount(3);
    await expect(
      page.locator('[data-testid="verification-item"][data-source="reported"]'),
    ).toContainText("agent-reported");
    await expect(
      page.locator('[data-testid="verification-item"][data-source="observed"]'),
    ).toContainText("Observed directly by the host");
    await expect(
      page.locator('[data-testid="verification-item"][data-source="inferred"]'),
    ).toContainText("inferred (agent summary)");
    await expect(
      page.locator('[data-testid="verification-item"][data-outcome="failed"]'),
    ).toHaveCount(0);

    // Diff tab: read-only observed diff view.
    await page.getByTestId("workflow-tab-diff").click();
    await expect(page.getByTestId("diff-panel")).toBeVisible();
    await expect(page.getByTestId("diff-content")).toContainText("Untracked files");
    await expect(page.getByTestId("diff-content")).toContainText("docs/superpowers");

    // Refresh: durable hydrate restores projection/artifacts/dialogs with no duplicates.
    await page.reload();
    await expect(page.getByTestId("connection-status")).toContainText("Connected");
    await expect(page.getByTestId("run-header-phase")).toHaveText("complete");
    await expect(page.getByTestId("finish-pr-link")).toHaveAttribute(
      "href",
      "https://github.com/acme/target/pull/7",
    );
    await expect(
      page.getByTestId("message-user").filter({ hasText: "phase3 workflow" }),
    ).toHaveCount(1);
    await expect(page.getByTestId("approval-card")).toHaveCount(0);

    // Finish the run and verify result branch/commit/PR/artifacts.
    await page.getByTestId("shutdown-button").click();
    await expect(page.getByTestId("run-result")).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId("result-status")).toHaveText("completed");
    await expect(page.getByTestId("result-branch")).toContainText("main");
    await expect(page.getByTestId("result-commit")).toContainText(/[0-9a-f]{40}/);
    await expect(page.getByTestId("result-pr-url")).toHaveAttribute(
      "href",
      "https://github.com/acme/target/pull/7",
    );
    await expect(page.getByTestId("result-artifacts")).toContainText("run-summary.json");
    await expect(page.getByTestId("result-artifacts")).toContainText("events.jsonl");
    await expect(page.getByTestId("run-status")).toHaveText("completed");
    await expect(page.getByTestId("finish-pr-link")).toHaveAttribute(
      "href",
      "https://github.com/acme/target/pull/7",
    );

    await page.reload();
    await expect(page.getByTestId("result-status")).toHaveText("completed");
    await expect(
      page.getByTestId("message-user").filter({ hasText: "phase3 workflow" }),
    ).toHaveCount(1);
    const bodyText = await page.locator("body").innerText();
    expect(bodyText).not.toContain(OPERATOR_TOKEN);
    expect(bodyText).not.toContain(RUNNER_TOKEN);
    expect(pageErrors).toEqual([]);
  } finally {
    await stopFixture(fixture.child);
  }
});
