import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ArtifactStoreError,
  AuditRepository,
  EncryptedArtifactStore,
  Redactor,
  createControlPlaneConfig,
} from "../../src/index.js";
import { createTestDatabase, type TestDatabase } from "../db-helper.js";

const tempDirs: string[] = [];
const databases: TestDatabase[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
  while (databases.length > 0) {
    const db = databases.pop();
    if (db) await db.cleanup();
  }
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "aac-security-store-"));
  tempDirs.push(dir);
  return dir;
}

describe("encrypted artifact store", () => {
  it("encrypts at rest, verifies authentication, supports key rotation, and rejects unsafe keys", async () => {
    const root = tempDir();
    const oldKey = randomBytes(32);
    const newKey = randomBytes(32);
    const oldStore = new EncryptedArtifactStore(root, [oldKey]);
    const plaintext = Buffer.from("private session JSONL with canary-secret-value", "utf8");
    const key = `checkpoints/${randomUUID()}/session.jsonl.aac`;
    const stored = await oldStore.put(key, plaintext);
    expect(stored.sha256).toHaveLength(64);
    const rawFile = readFileSync(join(root, "checkpoints", key.split("/")[1] ?? "", "session.jsonl.aac"));
    expect(rawFile.toString("utf8")).not.toContain("canary-secret-value");
    expect(rawFile.subarray(0, 4).toString("ascii")).toBe("AAC1");
    expect((await oldStore.get(key))?.toString("utf8")).toBe(plaintext.toString("utf8"));

    const wrongStore = new EncryptedArtifactStore(root, [randomBytes(32)]);
    await expect(wrongStore.get(key)).rejects.toBeInstanceOf(ArtifactStoreError);

    const rotatedStore = new EncryptedArtifactStore(root, [newKey, oldKey]);
    expect((await rotatedStore.get(key))?.toString("utf8")).toBe(plaintext.toString("utf8"));
    const newKeyPath = `checkpoints/${randomUUID()}/session.jsonl.aac`;
    await rotatedStore.put(newKeyPath, Buffer.from("rotated"));
    const onlyNew = new EncryptedArtifactStore(root, [newKey]);
    expect((await onlyNew.get(newKeyPath))?.toString("utf8")).toBe("rotated");

    const tampered = join(root, "checkpoints", key.split("/")[1] ?? "", "session.jsonl.aac");
    const bytes = readFileSync(tampered);
    bytes[bytes.length - 1] = (bytes[bytes.length - 1] ?? 0) ^ 0xff;
    writeFileSync(tampered, bytes);
    await expect(rotatedStore.get(key)).rejects.toBeInstanceOf(ArtifactStoreError);

    await expect(oldStore.put("../escape", Buffer.from("x"))).rejects.toBeInstanceOf(
      ArtifactStoreError,
    );
    await expect(
      oldStore.put("checkpoints/a/../../escape", Buffer.from("x")),
    ).rejects.toBeInstanceOf(ArtifactStoreError);
    await oldStore.deletePrefix(`checkpoints/${newKeyPath.split("/")[1] ?? ""}`);
    expect(await onlyNew.get(newKeyPath)).toBeNull();
    await expect(oldStore.deletePrefix("")).rejects.toBeInstanceOf(ArtifactStoreError);
  });
});

describe("append-only audit and central redaction", () => {
  it("redacts configured secrets and common patterns, rejects update/delete, and allows retention purge", async () => {
    const db = await createTestDatabase();
    databases.push(db);
    const config = createControlPlaneConfig({
      databaseUrl: db.url,
      operatorToken: "operator-token-0123456789abcdef",
      runnerToken: "runner-token-0123456789abcdefghij",
      sessionSecret: "canary-session-secret-0123456789abcdef",
    });
    const redactor = Redactor.fromConfig(config);
    const redactedText = redactor.redactText(
      "secret=canary-session-secret-0123456789abcdef ghp_abcdefghijklmnopqrstuvwxyz012345 eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature12345 Bearer abcdefgh12345678 Authorization: Bearer xyz123456789 aac_rs_abcdefghijklmnopqrstuvwxyz0123456789",
    );
    expect(redactedText).not.toContain("canary-session-secret");
    expect(redactedText).not.toContain("ghp_abcdefgh");
    expect(redactedText).not.toContain("eyJhbGci");
    expect(redactedText).not.toContain("abcdefgh12345678");
    expect(redactedText).not.toContain("aac_rs_abcdefgh");
    expect(redactedText).toContain("[REDACTED]");
    expect(redactor.redactText("TEST_DATABASE_URL=postgres://fixture:db-retry-canary@localhost/test pnpm test"))
      .toBe("TEST_DATABASE_URL=postgres://[REDACTED]@localhost/test pnpm test");

    const audit = new AuditRepository(db.pool, redactor);
    await audit.record({
      actor: { type: "operator", id: "42", login: "alice" },
      action: "command",
      target: "prompt",
      result: "allowed",
      correlationId: "cmd-1",
      details: {
        token: "ghp_abcdefghijklmnopqrstuvwxyz012345",
        note: "canary-session-secret-0123456789abcdef",
      },
    });
    const rows = await db.pool.query<{ details: Record<string, unknown>; action: string }>(
      "SELECT details, action FROM audit_log",
    );
    expect(rows.rows).toHaveLength(1);
    const raw = JSON.stringify(rows.rows[0]?.details);
    expect(raw).not.toContain("ghp_abcdefgh");
    expect(raw).not.toContain("canary-session-secret");
    expect(raw).toContain("[REDACTED]");
    expect(rows.rows[0]?.action).toBe("command");

    await expect(db.pool.query("UPDATE audit_log SET action = 'tampered'")).rejects.toThrow(
      /append-only/i,
    );
    await expect(db.pool.query("DELETE FROM audit_log")).rejects.toThrow(/append-only/i);

    await db.pool.query(
      `INSERT INTO audit_log (occurred_at, actor_type, action, result)
       VALUES ('2020-01-01T00:00:00Z', 'system', 'old_event', 'success')`,
    );
    const purged = await audit.purgeOlderThan("2021-01-01T00:00:00Z");
    expect(purged).toBe(1);
    const remaining = await audit.listRecent(10);
    expect(remaining.map((record) => record.action)).toEqual(["command"]);
    await expect(db.pool.query("DELETE FROM audit_log")).rejects.toThrow(/append-only/i);
  });
});
