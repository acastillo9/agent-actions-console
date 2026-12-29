import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  CompanionPhaseResultDetailsSchema,
  CompanionTodoWriteResultDetailsSchema,
  CompanionVerificationResultDetailsSchema,
} from "@agent-actions-console/protocol";
import extension from "../src/index.js";
import { ArgumentError } from "../src/validation.js";
import { createFakePi, mockContext } from "./helpers.js";

const tempDirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "aac-pi-ext-reporting-"));
  tempDirs.push(dir);
  return dir;
}
afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function setup() {
  const fake = createFakePi();
  extension(fake.api);
  const cwd = tempDir();
  mkdirSync(join(cwd, "docs/superpowers/specs"), { recursive: true });
  writeFileSync(join(cwd, "docs/superpowers/specs/d.md"), "# design\n");
  const ctx = mockContext({ cwd });
  return { fake, cwd, ctx };
}

describe("companion reporting tools", () => {
  it("registers the companion tools and a status command", () => {
    const { fake } = setup();
    expect([...fake.tools.keys()].sort()).toEqual([
      "report_superpowers_phase",
      "report_verification",
      "request_superpowers_approval",
      "todo_write",
    ]);
    expect(fake.commands.has("superpowers-companion-status")).toBe(true);
    expect(fake.tools.get("report_superpowers_phase")?.parameters).toMatchObject({
      type: "object",
      additionalProperties: false,
    });
  });

  it("reports phases with acknowledgement-only details accepted by the protocol schema", async () => {
    const { fake, ctx } = setup();
    const result = await fake.callTool(
      "report_superpowers_phase",
      {
        phase: "design_review",
        status: "active",
        summary: "Ready for approval",
        artifactPath: "docs/superpowers/specs/d.md",
        pullRequestUrl: "https://github.com/acme/target/pull/1",
        branch: "agent/demo",
        commit: "abcdef1",
      },
      ctx,
    );
    const parsed = CompanionPhaseResultDetailsSchema.safeParse(result.details);
    expect(parsed.success).toBe(true);
    expect(parsed.data).toMatchObject({
      kind: "phase_report",
      acknowledged: true,
      report: {
        phase: "design_review",
        status: "active",
        summary: "Ready for approval",
        artifactPath: "docs/superpowers/specs/d.md",
        pullRequestUrl: "https://github.com/acme/target/pull/1",
      },
    });
    expect(result.content[0]?.text).toContain("Acknowledged agent-reported phase");
  });

  it("rejects invalid phase/status/arguments and unsafe paths without throwing raw output", async () => {
    const { fake, ctx, cwd } = setup();
    const outside = tempDir();
    symlinkSync(outside, join(cwd, "docs/superpowers/specs/link"));
    for (const params of [
      { phase: "streaming", status: "active" },
      { phase: "design_review", status: "approved" },
      { phase: "design_review", status: "active", artifactPath: "/etc/passwd" },
      { phase: "design_review", status: "active", artifactPath: "../escape.md" },
      { phase: "design_review", status: "active", artifactPath: "docs\\specs\\d.md" },
      { phase: "design_review", status: "active", artifactPath: "docs/superpowers/specs/link/x.md" },
      { phase: "design_review", status: "active", summary: "x".repeat(1_201) },
      { phase: "design_review", status: "active", unknown: true },
      { phase: "design_review", status: "active", pullRequestUrl: "javascript:alert(1)" },
      { phase: "design_review", status: "active", commit: "not-hex" },
    ]) {
      await expect(fake.callTool("report_superpowers_phase", params, ctx)).rejects.toThrow(
        ArgumentError,
      );
    }
  });

  it("labels verification reports agent-reported and validates arguments", async () => {
    const { fake, ctx } = setup();
    const result = await fake.callTool(
      "report_verification",
      {
        command: "node --test greeting.test.mjs",
        suite: "unit",
        outcome: "failed",
        evidence: "1 test failed",
        artifactPath: "docs/superpowers/specs/d.md",
      },
      ctx,
    );
    const parsed = CompanionVerificationResultDetailsSchema.safeParse(result.details);
    expect(parsed.success).toBe(true);
    expect(parsed.data).toMatchObject({
      kind: "verification_report",
      independentlyVerified: false,
      report: {
        command: "node --test greeting.test.mjs",
        outcome: "failed",
        suite: "unit",
      },
    });
    expect(result.content[0]?.text).toContain("agent-reported verification");
    expect(result.content[0]?.text).toContain("not independently verified");
    for (const params of [
      { command: "", outcome: "passed" },
      { command: "node --test", outcome: "green" },
      { command: "node --test", outcome: "passed", artifactPath: "../x" },
      { command: "node --test", outcome: "passed", evidence: "e".repeat(1_201) },
    ]) {
      await expect(fake.callTool("report_verification", params, ctx)).rejects.toThrow(ArgumentError);
    }
  });

  it("records in-memory todo_write checklists as agent-reported progress and validates arguments", async () => {
    const { fake, ctx, cwd } = setup();
    const outside = tempDir();
    symlinkSync(outside, join(cwd, "docs/superpowers/specs/link"));
    const result = await fake.callTool(
      "todo_write",
      {
        tasks: [
          {
            id: "1",
            title: "Create design tokens",
            status: "completed",
            evidence: "tokens.css added",
            artifactPath: "docs/superpowers/specs/d.md",
          },
          {
            id: "2",
            title: "Implement ThemeToggle",
            status: "in_progress",
          },
          {
            id: "3",
            title: "Add unit tests",
            status: "pending",
          },
        ],
      },
      ctx,
    );
    const parsed = CompanionTodoWriteResultDetailsSchema.safeParse(result.details);
    expect(parsed.success).toBe(true);
    expect(parsed.data).toMatchObject({
      kind: "tasks_report",
      acknowledged: true,
      report: {
        tasks: [
          {
            id: "1",
            title: "Create design tokens",
            status: "completed",
            evidence: "tokens.css added",
            artifactPath: "docs/superpowers/specs/d.md",
          },
          { id: "2", title: "Implement ThemeToggle", status: "in_progress" },
          { id: "3", title: "Add unit tests", status: "pending" },
        ],
      },
    });
    expect(result.content[0]?.text).toContain("3 tasks: 1 completed, 1 in_progress, 1 pending");
    expect(result.content[0]?.text).toContain("not independent verification");

    for (const params of [
      { tasks: "not-an-array" },
      { tasks: [], extra: true },
      { tasks: [{ id: "", title: "Empty id", status: "pending" }] },
      {
        tasks: [
          { id: "dup", title: "First", status: "pending" },
          { id: "dup", title: "Second", status: "completed" },
        ],
      },
      { tasks: [{ id: "1", title: "Bad status", status: "done" }] },
      { tasks: [{ id: "1", title: "Bad path", status: "pending", artifactPath: "../escape.md" }] },
      {
        tasks: [
          {
            id: "1",
            title: "Symlink escape",
            status: "pending",
            artifactPath: "docs/superpowers/specs/link/x.md",
          },
        ],
      },
      { tasks: [{ id: "1", title: "x".repeat(1_201), status: "pending" }] },
    ]) {
      await expect(fake.callTool("todo_write", params, ctx)).rejects.toThrow(ArgumentError);
    }
  });
});
