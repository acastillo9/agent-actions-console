import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";

export function randomToken(bytes: number = 32): string {
  return randomBytes(bytes).toString("base64url");
}

export function hashSecret(secret: string, value: string): string {
  return createHmac("sha256", secret).update(value).digest("hex");
}

export function sha256Hex(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

export function constantTimeEquals(left: string, right: string): boolean {
  const a = Buffer.from(left, "utf8");
  const b = Buffer.from(right, "utf8");
  const leftDigest = createHash("sha256").update(a).digest();
  const rightDigest = createHash("sha256").update(b).digest();
  return timingSafeEqual(leftDigest, rightDigest) && a.length === b.length;
}

function deriveEncryptionKey(secret: string): Buffer {
  return createHash("sha256").update(`aac-secret-encryption:v1:${secret}`).digest();
}

export function encryptSecret(plaintext: string, secret: string): string {
  const key = deriveEncryptionKey(secret);
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return ["v1", nonce.toString("base64url"), tag.toString("base64url"), ciphertext.toString("base64url")].join(".");
}

export function decryptSecret(encoded: string, secret: string): string | null {
  const parts = encoded.split(".");
  if (parts.length !== 4 || parts[0] !== "v1") return null;
  try {
    const nonce = Buffer.from(parts[1] ?? "", "base64url");
    const tag = Buffer.from(parts[2] ?? "", "base64url");
    const ciphertext = Buffer.from(parts[3] ?? "", "base64url");
    if (nonce.length !== 12 || tag.length !== 16) return null;
    const decipher = createDecipheriv("aes-256-gcm", deriveEncryptionKey(secret), nonce);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
  } catch {
    return null;
  }
}
