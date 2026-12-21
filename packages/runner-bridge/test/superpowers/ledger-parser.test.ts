import { describe, expect, it } from "vitest";
import { parseLedgerMarkdown } from "../../src/superpowers/ledger-parser.js";

describe("ledger parser", () => {
  it("parses identity, completions, rulings, parked, and deferred lines", () => {
    const parsed = parseLedgerMarkdown(
      [
        "# SDD ledger — plan: docs/superpowers/plans/demo.md",
        "Task 1: complete (commits abc1234..def5678, tests: node --test greeting.test.mjs → exit 0 — 1 passed (log: task-1-tests.log))",
        "Task 2: complete (commits def5678..1234567, tests: pnpm test → exit 1 — failed (log: task-2-tests.log))",
        "Task 2: Ruling: Changed greeting default — spec allows it — cost: minor",
        "Final: Ruling: Kept public API — compatibility — cost: low",
        "Task 3: parked — Unused helper — Ruling: keep for follow-up",
        "Task 4: minor (deferred): Add more examples",
        "Final: minor (deferred): Improve error text",
      ].join("\n"),
    );
    expect(parsed.planPath).toBe("docs/superpowers/plans/demo.md");
    expect(parsed.malformedLines).toBe(0);
    expect(parsed.entries.map((entry) => entry.type)).toEqual([
      "identity",
      "complete",
      "complete",
      "ruling",
      "ruling",
      "parked",
      "deferred",
      "deferred",
    ]);
    const complete = parsed.entries[1];
    expect(complete).toMatchObject({
      type: "complete",
      taskNumber: 1,
      commits: "abc1234..def5678",
      tests: "node --test greeting.test.mjs → exit 0 — 1 passed (log: task-1-tests.log)",
    });
    expect(parsed.entries[2]).toMatchObject({ type: "complete", taskNumber: 2 });
    expect(parsed.entries[3]).toMatchObject({
      type: "ruling",
      scope: "task",
      taskNumber: 2,
      summary: "Changed greeting default — spec allows it — cost: minor",
    });
    expect(parsed.entries[4]).toMatchObject({ type: "ruling", scope: "final", taskNumber: null });
    expect(parsed.entries[5]).toMatchObject({
      type: "parked",
      taskNumber: 3,
      summary: "Unused helper — Ruling: keep for follow-up",
    });
    expect(parsed.entries[6]).toMatchObject({ type: "deferred", scope: "task", taskNumber: 4 });
    expect(parsed.entries[7]).toMatchObject({ type: "deferred", scope: "final", taskNumber: null });
  });

  it("parses alternate hyphen headers and resume-style repeated entries deterministically", () => {
    const content = [
      "# SDD ledger - plan: docs/superpowers/plans/a.md",
      "Task 1: complete (commits a..b, tests: node --test → exit 0)",
      "Task 1: complete (commits a..b, tests: node --test → exit 0)",
      "ignored prose line without a Task/Final prefix",
    ].join("\n");
    const first = parseLedgerMarkdown(content);
    const second = parseLedgerMarkdown(content);
    expect(first.planPath).toBe("docs/superpowers/plans/a.md");
    expect(first.entries.filter((entry) => entry.type === "complete")).toHaveLength(2);
    expect(first.malformedLines).toBe(0);
    expect(JSON.stringify(first)).toBe(JSON.stringify(second));
  });

  it("counts malformed Task/Final ledger lines without guessing", () => {
    const parsed = parseLedgerMarkdown(
      [
        "# SDD ledger — plan: docs/superpowers/plans/a.md",
        "Task nope: complete",
        "Task 1: complete",
        "Task 2: Ruling:",
        "Final: Ruling:",
        "Task 3: parked —",
        "Task 4: minor (deferred):",
        "Final: unknown variety",
      ].join("\n"),
    );
    expect(parsed.malformedLines).toBeGreaterThanOrEqual(5);
    expect(parsed.entries.some((entry) => entry.type === "complete")).toBe(true);
  });

  it("bounds entry count with truncation flag", () => {
    const lines = [
      "# SDD ledger — plan: docs/superpowers/plans/a.md",
      ...Array.from({ length: 10 }, (_, index) => `Task ${index + 1}: complete (commits a..b)`),
    ];
    const parsed = parseLedgerMarkdown(lines.join("\n"), { maxEntries: 4 });
    expect(parsed.entries).toHaveLength(4);
    expect(parsed.truncated).toBe(true);
  });
});
