import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, readdir, rename, rm, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { CHECKPOINT_LIMITS } from "@agent-actions-console/protocol";

export class ArtifactStoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ArtifactStoreError";
  }
}

function keyIdFor(key: Buffer): string {
  return createHash("sha256").update(key).digest("hex").slice(0, 16);
}

function safeStorageKey(storageKey: string): string[] {
  if (
    typeof storageKey !== "string" ||
    storageKey.length === 0 ||
    storageKey.length > 512 ||
    storageKey.includes("\\") ||
    storageKey.includes("\0") ||
    storageKey.startsWith("/") ||
    /^[A-Za-z]:/.test(storageKey)
  ) {
    throw new ArtifactStoreError("Artifact storage key is not a safe relative key");
  }
  const segments = storageKey.split("/");
  if (
    segments.some(
      (segment) =>
        segment.length === 0 ||
        segment === "." ||
        segment === ".." ||
        !/^[A-Za-z0-9._-]+$/.test(segment),
    )
  ) {
    throw new ArtifactStoreError("Artifact storage key contains unsafe segments");
  }
  return segments;
}

const MAGIC = Buffer.from("AAC1", "ascii");

export class EncryptedArtifactStore {
  private readonly keysByid = new Map<string, Buffer>();

  constructor(
    readonly rootDir: string,
    keys: Buffer[],
  ) {
    if (keys.length === 0) throw new ArtifactStoreError("At least one artifact encryption key is required");
    for (const key of keys) {
      if (key.length !== 32) throw new ArtifactStoreError("Artifact encryption keys must be 32 bytes");
      const id = keyIdFor(key);
      if (!this.keysByid.has(id)) this.keysByid.set(id, key);
    }
  }

  private pathFor(storageKey: string): string {
    const segments = safeStorageKey(storageKey);
    const root = resolve(this.rootDir);
    const target = resolve(root, ...segments);
    if (target !== root && !target.startsWith(`${root}${sep}`)) {
      throw new ArtifactStoreError("Artifact storage key escapes the artifact store");
    }
    return target;
  }

  private activeKey(): { id: Buffer; key: Buffer } {
    const first = [...this.keysByid.values()][0];
    if (!first) throw new ArtifactStoreError("No artifact encryption key configured");
    return { id: Buffer.from(keyIdFor(first), "hex"), key: first };
  }

  async put(storageKey: string, plaintext: Buffer): Promise<{ bytes: number; sha256: string }> {
    if (!Buffer.isBuffer(plaintext)) throw new ArtifactStoreError("Artifact payload must be a Buffer");
    if (plaintext.byteLength > CHECKPOINT_LIMITS.maxArtifactBytes) {
      throw new ArtifactStoreError(
        `Artifact exceeds ${CHECKPOINT_LIMITS.maxArtifactBytes} bytes`,
      );
    }
    const target = this.pathFor(storageKey);
    const { id, key } = this.activeKey();
    const nonce = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, nonce);
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const tag = cipher.getAuthTag();
    const record = Buffer.concat([MAGIC, id, nonce, tag, ciphertext]);
    await mkdir(dirname(target), { recursive: true, mode: 0o700 });
    const temp = `${target}.${randomBytes(6).toString("hex")}.tmp`;
    await writeFile(temp, record, { mode: 0o600 });
    await rename(temp, target);
    return {
      bytes: plaintext.byteLength,
      sha256: createHash("sha256").update(plaintext).digest("hex"),
    };
  }

  async get(storageKey: string): Promise<Buffer | null> {
    const target = this.pathFor(storageKey);
    let record: Buffer;
    try {
      record = await readFile(target);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
    if (record.length < MAGIC.length + 8 + 12 + 16 + 1) {
      throw new ArtifactStoreError("Encrypted artifact is truncated or malformed");
    }
    if (!record.subarray(0, MAGIC.length).equals(MAGIC)) {
      throw new ArtifactStoreError("Encrypted artifact has an unknown format");
    }
    const idBuf = record.subarray(MAGIC.length, MAGIC.length + 8);
    const keyId = idBuf.toString("hex");
    const key = this.keysByid.get(keyId);
    if (!key) throw new ArtifactStoreError("Encrypted artifact key id is not configured");
    const nonceStart = MAGIC.length + 8;
    const nonce = record.subarray(nonceStart, nonceStart + 12);
    const tag = record.subarray(nonceStart + 12, nonceStart + 28);
    const ciphertext = record.subarray(nonceStart + 28);
    try {
      const decipher = createDecipheriv("aes-256-gcm", key, nonce);
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    } catch {
      throw new ArtifactStoreError("Encrypted artifact authentication failed");
    }
  }

  async delete(storageKey: string): Promise<void> {
    const target = this.pathFor(storageKey);
    try {
      await unlink(target);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }

  async deletePrefix(prefix: string): Promise<void> {
    const segments = safeStorageKey(prefix);
    const root = resolve(this.rootDir);
    const target = resolve(root, ...segments);
    if (target === root || !target.startsWith(`${root}${sep}`)) {
      throw new ArtifactStoreError("Refusing to delete the artifact store root");
    }
    await rm(target, { recursive: true, force: true });
  }

  async usageBytes(): Promise<number> {
    const walk = async (dir: string): Promise<number> => {
      let entries;
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch {
        return 0;
      }
      let total = 0;
      for (const entry of entries) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) total += await walk(full);
        else if (entry.isFile()) {
          try {
            total += (await stat(full)).size;
          } catch {
            // Ignore concurrent removals.
          }
        }
      }
      return total;
    };
    return walk(this.rootDir);
  }
}
