import assert from "node:assert/strict";
import { createHmac, generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import type { VerifiedPublicationReceipt } from "@agent-actions-console/protocol";
import { FakeGitHubServer } from "../../../tests/fixtures/fake-github.js";
import { GitHubClient } from "../src/auth/github-api.js";
import { loadControlPlaneConfigFromEnv } from "../src/config.js";
import { FeedbackClient } from "../src/github/client.js";
import { parseGitHubWebhook, type FeedbackEvent } from "../src/github/webhook.js";
import { Redactor } from "../src/redaction.js";

const keys = () => generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});
const app = keys();
const secret = "a-dedicated-test-webhook-key-for-feedback";
const env = {
  DATABASE_URL: "postgres://127.0.0.1/postgres",
  CONTROL_PLANE_OPERATOR_TOKEN: "operator-for-fixture", CONTROL_PLANE_RUNNER_TOKEN: "runner-for-fixture",
  ALLOWED_REPOSITORIES: "org/repo=42,org/other=43",
  GITHUB_APP_ID: "100", GITHUB_APP_PRIVATE_KEY: app.privateKey,
  PUBLISHING_ENABLED: "true", GITHUB_PUBLISHER_APP_ID: "101", GITHUB_PUBLISHER_APP_PRIVATE_KEY: keys().privateKey,
};
const enabled = {
  ...env, ARTIFACT_ENCRYPTION_KEY: randomBytes(32).toString("base64"), GITHUB_PR_FOLLOWUP_REPOSITORIES: "org/repo=42", GITHUB_PR_WEBHOOK_SECRET: secret,
  GITHUB_PR_CI_REPOSITORIES: "org/repo=42", GITHUB_PR_CI_APP_ID: "200",
};
const feedback = loadControlPlaneConfigFromEnv(enabled).githubFeedback!;
const sha = "a".repeat(40);
const receipt: VerifiedPublicationReceipt = {
  receiptId: randomUUID(), requestId: randomUUID(), runId: randomUUID(),
  repository: { owner: "org", name: "repo", id: 42 },
  baseRef: "refs/heads/main", baseSha: "b".repeat(40), branch: "feature", headSha: sha,
  candidateHash: "c".repeat(64), idempotencyKey: "d".repeat(64), prNumber: 7,
  prUrl: "https://github.com/org/repo/pull/7", prState: "open", verificationSource: "github_api",
  verifiedAt: "2026-10-01T00:00:00.321Z",
};
const user = { id: 17, type: "User", login: "reviewer" };
const comment = {
  id: 11, user, body: "@agent-actions-console fix it", created_at: "2026-10-01T00:00:00Z",
  issue_url: "https://api.github.com/repos/org/repo/issues/7",
};
const payload = {
  repository: { id: 42, full_name: "org/repo" }, sender: user, issue: { number: 7, pull_request: {} },
  action: "created", comment,
};
const suite = { id: 25, head_sha: sha, status: "completed", conclusion: "failure", app: { id: 200 } };
const check = { ...suite, id: 26, check_suite: { id: 25 }, name: "lint", output: { summary: "log excerpt", annotations_count: 1 } };
function headers(body: Buffer, event = "issue_comment") {
  return {
    "content-type": "application/json", "x-github-delivery": randomUUID(), "x-github-event": event,
    "x-hub-signature-256": `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`,
  };
}
function parse(event = "issue_comment", extra: object = {}) {
  const body = Buffer.from(JSON.stringify({ ...payload, ...extra }));
  return parseGitHubWebhook(body, headers(body, event), feedback);
}
function event(name?: string, extra?: object): FeedbackEvent {
  const result = parse(name, extra);
  assert.ok(result);
  return result;
}

it("defaults off and requires exact repository subsets, separate webhook secret, dispatch and publishing", () => {
  assert.equal(loadControlPlaneConfigFromEnv(env).githubFeedback, undefined);
  assert.equal(feedback.mention, "@agent-actions-console");
  for (const override of [
    { GITHUB_PR_FOLLOWUP_REPOSITORIES: "org/repo" }, { GITHUB_PR_FOLLOWUP_REPOSITORIES: "org/repo=43" },
    { GITHUB_PR_CI_REPOSITORIES: "org/other=43" }, { GITHUB_PR_CI_APP_ID: "" }, { GITHUB_PR_CI_APP_ID: "1e3" },
    { GITHUB_PR_WEBHOOK_SECRET: "short" }, { SESSION_SECRET: secret }, { GITHUB_PR_MENTION: "@any user" },
    { PUBLISHING_ENABLED: "false" }, { GITHUB_APP_ID: undefined, GITHUB_APP_PRIVATE_KEY: undefined },
  ]) assert.throws(() => loadControlPlaneConfigFromEnv({ ...enabled, ...override }));
  const redactor = Redactor.fromConfig(loadControlPlaneConfigFromEnv(enabled), {});
  assert.equal(redactor.redactText(`${secret} X-Hub-Signature-256: sha256=abcd`), "[REDACTED] X-Hub-Signature-256: [REDACTED]");
});

it("requires a current encrypted store key, not just historical decryption keys", () => {
  for (const key of [undefined, ""]) {
    assert.throws(() => loadControlPlaneConfigFromEnv({ ...enabled, ARTIFACT_ENCRYPTION_KEY: key,
      ARTIFACT_ENCRYPTION_PREVIOUS_KEYS: enabled.ARTIFACT_ENCRYPTION_KEY }), /ARTIFACT_ENCRYPTION_KEY/);
  }
});

it("treats malformed successful feedback installation and token responses as upstream failures", async () => {
  for (const invalid of [0, 1]) {
    let calls = 0;
    const github = new GitHubClient(loadControlPlaneConfigFromEnv(enabled), {
      fetchImpl: async () => {
        const value = calls++ === invalid ? {} : { id: 1 };
        return {
          ok: true, status: calls === 1 ? 200 : 201,
          body: (async function* () { yield Buffer.from(JSON.stringify(value)); })(),
          json: async () => value, text: async () => JSON.stringify(value),
        };
      },
    });
    await assert.rejects(github.getRepositoryInfo("org", "repo", { feedback: true }), { status: 502 });
    assert.equal(calls, invalid + 1);
  }
});

it("rejects reuse of current and previous artifact keys as the feedback webhook secret", () => {
  const current = Buffer.alloc(32, 0xab);
  const previous = Buffer.alloc(32, 0xcd);
  const rotating = {
    ...enabled,
    ARTIFACT_ENCRYPTION_KEY: current.toString("hex"),
    ARTIFACT_ENCRYPTION_PREVIOUS_KEYS: previous.toString("base64"),
  };
  assert.ok(loadControlPlaneConfigFromEnv(rotating).githubFeedback);
  for (const key of [current, previous]) {
    const hex = key.toString("hex");
    const base64 = key.toString("base64");
    for (const encoded of [hex, hex.toUpperCase(), base64, base64.slice(0, -1)]) {
      assert.throws(() => loadControlPlaneConfigFromEnv({ ...rotating, GITHUB_PR_WEBHOOK_SECRET: encoded }),
        /GITHUB_PR_WEBHOOK_SECRET must be a dedicated secret/);
    }
  }
});

it("authenticates exact raw bytes before parsing; retains only stable bounded metadata", () => {
  const raw = Buffer.from(JSON.stringify(payload, null, 2));
  const signed = headers(raw);
  assert.throws(() => parseGitHubWebhook(Buffer.from(JSON.stringify(payload)), signed, feedback));
  assert.throws(() => parseGitHubWebhook(raw, { ...signed, "x-github-delivery": "a".repeat(129) }, feedback));
  const huge = Buffer.alloc(256 * 1024 + 1, " ");
  assert.throws(() => parseGitHubWebhook(huge, headers(huge), feedback));
  const parsed = parseGitHubWebhook(raw, signed, feedback);
  assert.equal(parsed?.sourceKey, event().sourceKey);
  assert.doesNotMatch(JSON.stringify(parsed), /reviewer|fix it|https:|@agent/);
  assert.equal(parse("issue_comment", { action: "edited" }), null);
  assert.equal(parse("issue_comment", { issue: { number: 7 } }), null);
  assert.equal(parse("issue_comment", { sender: { ...user, id: 99 } }), null);
  assert.equal(parse("issue_comment", { comment: { ...comment, body: "@agent-actions-console-other" } }), null);
  assert.equal(parse("issue_comment", { repository: { ...payload.repository, id: 99 } }), null);
  assert.equal(parse("check_suite", { action: "completed", check_suite: { ...suite, pull_requests: [{ number: 7 }, { number: 8 }] } }), null);
});

async function fixture(test: (client: FeedbackClient, fake: FakeGitHubServer) => Promise<void>, ci = true) {
  const fake = new FakeGitHubServer({ appPublicKeyPem: app.publicKey, publisherAppId: "101" });
  await fake.listen();
  try {
    const config = loadControlPlaneConfigFromEnv({
      ...enabled, GITHUB_API_BASE_URL: fake.url,
      ...(!ci ? { GITHUB_PR_CI_APP_ID: "", GITHUB_PR_CI_REPOSITORIES: "" } : {}),
    });
    fake.setRepositoryInfo("org", "repo", { id: 42 });
    fake.addPullRequest({ owner: "org", name: "repo", number: 7, headRef: "feature", headSha: sha, baseRef: "main", baseSha: "e".repeat(40) });
    fake.setFeedbackResponse("org", "repo", "collaborators/reviewer/permission", { user, permission: "write", role_name: "maintain" });
    fake.setFeedbackResponse("org", "repo", "issues/comments/11", comment);
    await test(new FeedbackClient(config), fake);
  } finally {
    await fake.close();
  }
}

it("re-fetches PR conversation, inline and submitted reviews, reads only with scoped App permissions", () => fixture(async (client, fake) => {
  const inline = { ...comment, commit_id: sha, pull_request_url: "https://api.github.com/repos/org/repo/pulls/7" };
  const pull_request = { number: 7, head: { sha } };
  fake.setFeedbackResponse("org", "repo", "pulls/comments/11", inline);
  fake.setFeedbackResponse("org", "repo", "pulls/7/reviews/11", { ...inline, state: "COMMENTED" });
  for (const trigger of [event(), event("pull_request_review_comment", { pull_request, comment: inline }),
    event("pull_request_review", { action: "submitted", pull_request, review: inline })]) {
    const inspection = await client.inspect(receipt, trigger);
    assert.match(inspection.objective!, /fix it/);
  }
  assert.equal(fake.installationTokenRequests.length, 1);
  const request = fake.installationTokenRequests[0]!;
  assert.equal(request.appId, "100");
  assert.deepEqual(request.repositories, ["repo"]);
  assert.deepEqual(request.permissions, { pull_requests: "read", checks: "read", actions: "read", metadata: "read" });
}));

it("checks current write permission for a managed GitHub user with an underscore in the login", () => fixture(async (client, fake) => {
  const managed = { ...user, login: "reviewer_acme" };
  const mention = { ...comment, user: managed };
  fake.setFeedbackResponse("org", "repo", "issues/comments/11", mention);
  fake.setFeedbackResponse("org", "repo", "collaborators/reviewer_acme/permission", { user: managed, permission: "write" });
  const trigger = event("issue_comment", { sender: managed, comment: mention });
  assert.match((await client.inspect(receipt, trigger)).objective!, /fix it/);
  fake.setFeedbackResponse("org", "repo", "collaborators/reviewer_acme/permission", { user: managed, permission: "read" });
  await assert.rejects(client.inspect(receipt, trigger), { status: 422 });
}));

it("rejects stale/edited mentions, bots, wrong author, wrong PR and changed permission identity", () => fixture(async (client, fake) => {
  for (const change of [
    { body: "no longer requested" }, { user: { ...user, type: "Bot" } }, { user: { ...user, id: 99 } },
    { issue_url: `${comment.issue_url}0` }, { created_at: "2026-09-30T23:59:59Z" },
  ]) {
    fake.setFeedbackResponse("org", "repo", "issues/comments/11", { ...comment, ...change });
    await assert.rejects(client.inspect(receipt, event()));
  }
  fake.setFeedbackResponse("org", "repo", "issues/comments/11", comment);
  for (const value of [{ user, permission: "read" }, { user: { ...user, id: 99 }, permission: "admin" }]) {
    fake.setFeedbackResponse("org", "repo", "collaborators/reviewer/permission", value);
    await assert.rejects(client.inspect(receipt, event()));
  }
}));

it("rejects closed, moved, forked or mismatched PRs even for manual requests", () => fixture(async (client, fake) => {
  const pr = fake.pulls[0]!;
  for (const change of [
    { state: "closed" as const }, { merged: true }, { html_url: `${pr.html_url}0` },
    { base: { ...pr.base, ref: "other" } }, { head: { ...pr.head, sha: "c".repeat(40) } },
    { head: { ...pr.head, repo: { ...pr.head.repo, fork: true } } },
    { head: { ...pr.head, repo: { ...pr.head.repo, id: 55 } } },
  ]) {
    fake.pulls[0] = { ...pr, ...change };
    await assert.rejects(client.inspect(receipt));
  }
}));

it("authenticates workflow via suite and latest trusted checks, not webhook, sender or historical failure", () => fixture(async (client, fake) => {
  const run = { id: 31, check_suite_id: 25, head_sha: sha, status: "completed", conclusion: "failure" };
  const workflow = event("workflow_run", { action: "completed", workflow_run: run });
  const completed = event("check_suite", { action: "completed", check_suite: { ...suite, pull_requests: [{ number: 7 }] } });
  assert.equal(workflow.prNumber, null);
  assert.equal(completed.prNumber, 7);
  fake.setFeedbackResponse("org", "repo", "actions/runs/31", run);
  fake.setFeedbackResponse("org", "repo", "check-suites/25", suite);
  fake.setFeedbackResponse("org", "repo", "check-runs/26/annotations", [{ message: `error excerpt ${secret}` }]);
  fake.setFeedbackResponse("org", "repo", "pulls/7/comments", [{ path: "test.ts", body: `thread ${secret}${"a".repeat(20000)}` }]);
  const latest = (value: object) => fake.setFeedbackResponse("org", "repo", `commits/${sha}/check-runs`, { total_count: 1, check_runs: [value] });
  latest(check);
  for (const trigger of [workflow, completed]) {
    const inspection = await client.inspect(receipt, trigger);
    assert.equal(inspection.shouldRepair, true);
    assert.equal(inspection.ciStatus, "failing");
    assert.ok(inspection.objective && inspection.objective.length < 16_000);
    for (const text of ["untrusted", "log excerpt", "thread", "error excerpt", "[REDACTED]"]) assert.ok(inspection.objective.includes(text));
    assert.ok(!inspection.objective.includes(secret));
  }
  latest({ ...check, conclusion: "success" });
  const afterSuccessfulRerun = await client.inspect(receipt, completed);
  expect(afterSuccessfulRerun.shouldRepair).toBe(false);
  assert.equal(afterSuccessfulRerun.ciStatus, "passing");
  latest({ ...check, app: { id: 333 } });
  assert.equal((await client.inspect(receipt, completed)).shouldRepair, false);
  latest(check);
  fake.setFeedbackResponse("org", "repo", "check-suites/25", { ...suite, app: { id: 333 } });
  assert.equal((await client.inspect(receipt, workflow)).shouldRepair, false);
  fake.setFeedbackResponse("org", "repo", "check-suites/25", { ...suite, head_sha: "d".repeat(40) });
  await assert.rejects(client.inspect(receipt, completed));
}));

it("refreshes latest status without reading context or authorizing repairs when CI is disabled", () => fixture(async (client, fake) => {
  fake.setFeedbackResponse("org", "repo", `commits/${sha}/check-runs`, { total_count: 1, check_runs: [check] });
  assert.equal(await client.currentStatus(receipt), "failing");
  assert.equal((await client.inspect(receipt, event("check_suite", { action: "completed", check_suite: suite }))).shouldRepair, false);
  assert.ok(!fake.records.some(({ path }) => /comments|annotations|reviews/.test(path)));
}, false));

it("never converts a success notification into a repair, even if the suite later fails", () => fixture(async (client, fake) => {
  const success = event("check_suite", { action: "completed", check_suite: { ...suite, conclusion: "success" } });
  fake.setFeedbackResponse("org", "repo", "check-runs/26/annotations", []);
  fake.setFeedbackResponse("org", "repo", "check-suites/25", suite);
  fake.setFeedbackResponse("org", "repo", `commits/${sha}/check-runs`, { total_count: 1, check_runs: [check] });
  const inspection = await client.inspect(receipt, success);
  assert.equal(inspection.ciStatus, "failing");
  assert.equal(inspection.shouldRepair, false);
}));

it("fails closed on incomplete checks, excessive responses and stale live inline commit IDs", () => fixture(async (client, fake) => {
  const path = `commits/${sha}/check-runs`;
  fake.setFeedbackResponse("org", "repo", path, { total_count: 2, check_runs: [check] });
  await assert.rejects(client.currentStatus(receipt));
  fake.setFeedbackResponse("org", "repo", path, { total_count: 0, check_runs: [], extra: "x".repeat(2 * 1024 * 1024) });
  await assert.rejects(client.currentStatus(receipt), { status: 413 });
  fake.setFeedbackResponse("org", "repo", path, { total_count: 0, check_runs: [] });
  const inline = { ...comment, commit_id: sha, pull_request_url: "https://api.github.com/repos/org/repo/pulls/7" };
  fake.setFeedbackResponse("org", "repo", "pulls/comments/11", { ...inline, commit_id: "c".repeat(40) });
  const trigger = event("pull_request_review_comment", { pull_request: { number: 7, head: { sha } }, comment: inline });
  await assert.rejects(client.inspect(receipt, trigger), { status: 422 });
}));

it("does not associate another PR, branch or fork's workflow with the same SHA", () => fixture(async (client, fake) => {
  const run = { id: 31, check_suite_id: 25, head_sha: sha, status: "completed", conclusion: "failure" };
  const trigger = event("workflow_run", { action: "completed", workflow_run: run });
  fake.setFeedbackResponse("org", "repo", "check-suites/25", suite);
  for (const mismatch of [
    { pull_requests: [{ number: 8 }] }, { head_repository: { id: 44, fork: true } },
    { head_branch: "different" }, { pull_requests: [{ number: 7, head: { sha: "e".repeat(40) } }] },
  ]) {
    fake.setFeedbackResponse("org", "repo", "actions/runs/31", { ...run, ...mismatch });
    await assert.rejects(client.inspect(receipt, trigger), { status: 422 });
  }
}));

it("bounds both follow-up token exchanges, repository validation and Actions POST without following redirects", async () => {
  const config = loadControlPlaneConfigFromEnv(enabled);
  const installation = { id: 1 };
  const token = { token: "fixture-token" };
  const repo = { id: 42, owner: { login: "org" }, name: "repo", fork: false };
  const replies = [installation, token, repo, installation, token, null];
  // A successful 204 has no stream. At every hop, an oversized stream must fail
  // rather than falling back to response.json() or retrying an uncertain POST.
  for (let oversized = -1; oversized < replies.length; oversized++) {
    const calls: RequestInit[] = [];
    const github = new GitHubClient(config, {
      fetchImpl: async (_url, init = {}) => {
        const index = calls.push(init) - 1;
        const value = replies[index];
        const large = index === oversized;
        const text = JSON.stringify(value);
        const empty = value === null && !large;
        return {
          ok: true, status: empty ? 204 : 200,
          body: empty ? null : (async function* () {
            yield Buffer.from(text);
            if (large) yield Buffer.alloc(2 * 1024 * 1024);
          })(),
          json: async () => value, text: async () => text,
        };
      },
    });
    const dispatch = async () => {
      await github.getRepositoryInfo("org", "repo", { feedback: true });
      await github.dispatchWorkflow("org", "repo", "refs/heads/main", {}, { feedback: true });
    };
    if (oversized === -1) await dispatch();
    else await assert.rejects(dispatch(), { status: 413 });
    assert.equal(calls.length, oversized === -1 ? replies.length : oversized + 1);
    for (const call of calls) {
      assert.equal(call.redirect, "error");
      assert.ok(call.signal instanceof AbortSignal);
    }
  }
});
