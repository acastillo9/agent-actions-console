import { describe, expect, it } from "vitest";
import {
  PROTOCOL_VERSION,
  PUBLICATION_LIMITS,
  PublicationCandidateSchema,
  PublicationPolicySchema,
  RunnerPublicationUpdateSchema,
  buildPublicationPrTemplate,
  evaluateFactoryPolicy,
  isProtectedPublicationBranch,
  isProtectedPublicationPath,
  isValidPublicationBranchName,
  normalizePublicationBaseRef,
  publicationBaseBranchName,
  publicationCandidateCanonicalString,
  validateBrowserCommand,
  type PublicationCandidate,
} from "../src/index.js";

function candidate(overrides: Partial<PublicationCandidate> = {}): PublicationCandidate {
  return {
    schemaVersion: 1,
    runId: "00000000-0000-4000-8000-000000000001",
    repository: { owner: "acme", name: "target", id: 42 },
    baseRef: "refs/heads/main",
    baseSha: "a".repeat(40),
    branch: "feature/demo",
    headSha: "b".repeat(40),
    cleanTree: true,
    protectedPaths: [],
    diff: {
      files: [
        { path: "feature.txt", status: "A", additions: 1, deletions: 0 },
      ],
      fileCount: 1,
      additions: 1,
      deletions: 0,
      preview: "diff --git a/feature.txt b/feature.txt",
      previewTruncated: false,
    },
    capturedAt: "2026-12-21T00:00:00.000Z",
    ...overrides,
  };
}

describe("secure publication protocol contracts", () => {
  it("allows a canonical, host-selected PR base on resume separately from the checkout SHA", () => {
    const policy = { hosted: true, publishAvailable: true, completionRequiresPublication: true, reason: null };
    expect(PublicationPolicySchema.parse(policy)).toEqual(policy);
    expect(PublicationPolicySchema.parse({ ...policy, resumeBaseRef: "refs/heads/release/v1" }))
      .toMatchObject({ resumeBaseRef: "refs/heads/release/v1" });
    for (const resumeBaseRef of ["develop", "refs/tags/v1", "a".repeat(40), "refs/heads/../bad", "refs/heads/", "refs/heads/main "]) {
      expect(PublicationPolicySchema.safeParse({ ...policy, resumeBaseRef }).success).toBe(false);
    }
  });

  it("validates bounded candidate contracts and canonical hash inputs", () => {
    const parsed = PublicationCandidateSchema.safeParse(candidate());
    expect(parsed.success).toBe(true);
    expect(
      PublicationCandidateSchema.safeParse({
        ...candidate(),
        repository: { owner: "acme", name: "target", id: 0 },
      }).success,
    ).toBe(false);
    expect(
      PublicationCandidateSchema.safeParse({
        ...candidate(),
        diff: {
          ...candidate().diff,
          files: [{ path: "../escape.txt", status: "A", additions: 1, deletions: 0 }],
        },
      }).success,
    ).toBe(false);
    expect(
      PublicationCandidateSchema.safeParse({
        ...candidate(),
        diff: {
          ...candidate().diff,
          files: Array.from({ length: PUBLICATION_LIMITS.maxDiffFiles + 1 }, (_, index) => ({
            path: `file-${index}.txt`,
            status: "A" as const,
            additions: 1,
            deletions: 0,
          })),
        },
      }).success,
    ).toBe(false);

    const base = publicationCandidateCanonicalString(candidate());
    expect(
      publicationCandidateCanonicalString(
        candidate({
          capturedAt: "2027-01-01T00:00:00.000Z",
          diff: {
            ...candidate().diff,
            preview: "redacted preview",
          },
        }),
      ),
    ).toBe(base);
    for (const override of [
      { runId: "00000000-0000-4000-8000-000000000002" },
      { headSha: "c".repeat(40) },
      { branch: "feature/other" },
      { baseSha: "c".repeat(40) },
      { repository: { owner: "acme", name: "other", id: 42 } },
      {
        diff: {
          ...candidate().diff,
          files: [{ path: "other.txt", status: "A" as const, additions: 1, deletions: 0 }],
        },
      },
    ]) {
      expect(
        publicationCandidateCanonicalString(candidate(override as Partial<PublicationCandidate>)),
      ).not.toBe(base);
    }
  });

  it("enforces protected paths, branch policy, and base-ref normalization", () => {
    expect(isProtectedPublicationPath(".github/workflows/superpowers-agent.yml")).toBe(true);
    expect(isProtectedPublicationPath(".github/workflows")).toBe(true);
    expect(isProtectedPublicationPath(".github/workflows-evil/file.yml")).toBe(false);
    expect(isProtectedPublicationPath("src/workflows/deploy.yml")).toBe(false);

    expect(normalizePublicationBaseRef("main")).toBe("refs/heads/main");
    expect(normalizePublicationBaseRef("refs/heads/release/1")).toBe("refs/heads/release/1");
    expect(publicationBaseBranchName("refs/heads/main")).toBe("main");
    expect(normalizePublicationBaseRef("refs/tags/v1")).toBeNull();
    expect(normalizePublicationBaseRef("a".repeat(40))).toBeNull();
    expect(isValidPublicationBranchName("feature/demo-1")).toBe(true);
    expect(isValidPublicationBranchName("../bad")).toBe(false);
    expect(isValidPublicationBranchName("bad branch")).toBe(false);
    expect(isProtectedPublicationBranch("main", "main")).toBe(true);
    expect(isProtectedPublicationBranch("master", "develop")).toBe(true);
    expect(isProtectedPublicationBranch("feature/demo", "main")).toBe(false);
  });

  it("builds bounded fixed PR templates and validates runner publication frames", () => {
    const template = buildPublicationPrTemplate({
      runId: "00000000-0000-4000-8000-000000000001",
      requestId: "00000000-0000-4000-8000-000000000003",
      candidateHash: "d".repeat(64),
      baseRef: "refs/heads/main",
      baseSha: "a".repeat(40),
      branch: "feature/demo",
      headSha: "b".repeat(40),
      externalRef: { kind: "jira", key: "DEMO-123", url: "https://jira.example.com/browse/DEMO-123" },
    });
    expect(template.title.length).toBeLessThanOrEqual(PUBLICATION_LIMITS.maxPrTitleChars);
    expect(template.body.length).toBeLessThanOrEqual(PUBLICATION_LIMITS.maxPrBodyChars);
    expect(template.body).toContain("DEMO-123");
    expect(template.body).toContain("feature/demo");
    expect(template.body).not.toContain("merge this");
    expect(
      RunnerPublicationUpdateSchema.safeParse({
        requestId: "00000000-0000-4000-8000-000000000003",
        candidateHash: "d".repeat(64),
        state: "approved",
        action: "upload_bundle",
        failure: null,
        receipt: null,
      }).success,
    ).toBe(true);
    expect(
      RunnerPublicationUpdateSchema.safeParse({
        requestId: "not-a-uuid",
        candidateHash: null,
        state: "approved",
        action: "upload_bundle",
        failure: null,
        receipt: null,
      }).success,
    ).toBe(false);
  });

  it("binds dialog_response publication fields and requires verified publication for push_pr", () => {
    const parsed = validateBrowserCommand({
      protocolVersion: PROTOCOL_VERSION,
      commandId: "cmd-1",
      type: "dialog_response",
      requestId: "finish-dialog",
      response: { value: "Push branch and create pull request" },
      publicationRequestId: "00000000-0000-4000-8000-000000000003",
      candidateHash: "d".repeat(64),
    });
    expect(parsed.ok).toBe(true);
    expect(
      validateBrowserCommand({
        protocolVersion: PROTOCOL_VERSION,
        commandId: "cmd-2",
        type: "dialog_response",
        requestId: "finish-dialog",
        response: { value: "Push branch and create pull request" },
        candidateHash: "not-a-hash",
      }).ok,
    ).toBe(false);

    const evidence = {
      bootstrapRequired: false,
      bootstrapSucceeded: true,
      designApproval: "approved" as const,
      planApproval: "approved" as const,
      execution: "completed" as const,
      review: "completed" as const,
      finish: "approved" as const,
      finishOption: "push_pr" as const,
      verification: { state: "passed" as const, unresolvedFailures: [] },
      publication: "pending" as const,
    };
    expect(evaluateFactoryPolicy(evidence).allowed).toBe(true);
    expect(
      evaluateFactoryPolicy(evidence, { requirePublicationForPushPr: true }).unmetGates,
    ).toContain("publication");
    expect(
      evaluateFactoryPolicy(
        { ...evidence, publication: "verified" },
        { requirePublicationForPushPr: true },
      ).allowed,
    ).toBe(true);
    expect(
      evaluateFactoryPolicy(
        { ...evidence, finishOption: "keep_branch", finish: "selected", publication: "not_required" },
        { requirePublicationForPushPr: true },
      ).allowed,
    ).toBe(true);
  });
});
