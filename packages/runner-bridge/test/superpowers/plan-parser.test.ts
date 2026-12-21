import { describe, expect, it } from "vitest";
import { parsePlanMarkdown } from "../../src/superpowers/plan-parser.js";

describe("plan parser", () => {
  it("parses checked, unchecked, duplicate, and task-numbered checkboxes as inferred evidence", () => {
    const parsed = parsePlanMarkdown(
      [
        "# Plan",
        "### Task 1: Greeting flag",
        "- [ ] Add flag",
        "- [x] Document flag",
        "- [X] Uppercase checked",
        "- [ ] Duplicate title",
        "- [ ] Duplicate title",
        "* [ ] Star bullet",
      ].join("\n"),
      "docs/superpowers/plans/2026-12-20-plan.md",
    );
    expect(parsed.malformedCheckboxLines).toBe(0);
    expect(parsed.tasks).toHaveLength(6);
    expect(parsed.tasks[0]).toMatchObject({
      taskNumber: 1,
      title: "Add flag",
      status: "pending",
      source: "inferred",
      checked: false,
      line: 3,
      artifactPath: "docs/superpowers/plans/2026-12-20-plan.md",
    });
    expect(parsed.tasks[1]).toMatchObject({ title: "Document flag", status: "completed", checked: true });
    expect(parsed.tasks[2]).toMatchObject({ title: "Uppercase checked", status: "completed" });
    expect(parsed.tasks.filter((task) => task.title === "Duplicate title")).toHaveLength(2);
    expect(parsed.tasks[5]).toMatchObject({ title: "Star bullet", status: "pending" });
  });

  it("counts malformed checkbox lines without guessing and preserves raw content outside the parser", () => {
    const parsed = parsePlanMarkdown(
      [
        "- [q] invalid mark",
        "- [] empty bracket",
        "- [ ]",
        "- [x] valid",
        "- [ ]",
        "plain prose",
      ].join("\n"),
      "docs/superpowers/plans/p.md",
    );
    expect(parsed.tasks).toHaveLength(1);
    expect(parsed.tasks[0]?.title).toBe("valid");
    expect(parsed.malformedCheckboxLines).toBe(4);
  });

  it("caps task count and reports truncation", () => {
    const lines = Array.from({ length: 12 }, (_, index) => `- [ ] Task ${index + 1}`);
    const parsed = parsePlanMarkdown(lines.join("\n"), "docs/superpowers/plans/p.md", {
      maxTasks: 10,
    });
    expect(parsed.tasks).toHaveLength(10);
    expect(parsed.truncated).toBe(true);
  });

  it("does not treat arbitrary checkbox-like prose outside bullets as tasks", () => {
    const parsed = parsePlanMarkdown("[ ] not a bullet\n- [x] real", "docs/superpowers/plans/p.md");
    expect(parsed.tasks).toHaveLength(1);
    expect(parsed.malformedCheckboxLines).toBe(0);
  });
});
