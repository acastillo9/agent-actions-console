import { EVENT_LIMITS } from "@agent-actions-console/protocol";

const SECRET_ENV_KEY = /(KEY|TOKEN|SECRET|PASSWORD|PASSWD|AUTH|CREDENTIAL)/i;
const TRUNCATION_MARKER = "…[truncated]";

const SECRET_PATTERNS: Array<{ pattern: RegExp; replacement: string }> = [
  { pattern: /\b(postgres(?:ql)?:\/\/)[^\s/"'\\@]+@/gi, replacement: "$1[REDACTED]@" },
  { pattern: /\bsk-[A-Za-z0-9_-]{8,}\b/g, replacement: "[REDACTED]" },
  { pattern: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, replacement: "[REDACTED]" },
  { pattern: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, replacement: "[REDACTED]" },
  { pattern: /\bglpat-[A-Za-z0-9_-]{10,}\b/g, replacement: "[REDACTED]" },
  { pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, replacement: "[REDACTED]" },
  { pattern: /\baac_rs_[A-Za-z0-9_-]{16,}\b/g, replacement: "[REDACTED]" },
  { pattern: /\baac_os_[A-Za-z0-9_-]{16,}\b/g, replacement: "[REDACTED]" },
  {
    pattern: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
    replacement: "[REDACTED]",
  },
  { pattern: /(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, replacement: "$1[REDACTED]" },
  {
    pattern: /(Authorization["']?\s*[:=]\s*["']?)(?:Bearer\s+)?[^\s"',}]+/gi,
    replacement: "$1[REDACTED]",
  },
  {
    pattern: /(aac_operator_session|aac_oauth_state|set-cookie|cookie)(["']?\s*[:=]\s*["']?)[^\s"',;]+/gi,
    replacement: "$1$2[REDACTED]",
  },
  {
    pattern: /(api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|session[_-]?secret|private[_-]?key|secret|password|passwd)(["']?\s*[:=]\s*["']?)[^\s"',}]+/gi,
    replacement: "$1$2[REDACTED]",
  },
  {
    pattern:
      /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----[\s\S]*?-----END (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/g,
    replacement: "[REDACTED]",
  },
];

export function collectEnvSecrets(env: NodeJS.ProcessEnv = process.env): string[] {
  const secrets = new Set<string>();
  for (const [key, value] of Object.entries(env)) {
    if (typeof value !== "string") continue;
    if (!SECRET_ENV_KEY.test(key)) continue;
    if (value.length < 8) continue;
    secrets.add(value);
    // Structured tool results are serialized before the full-value pattern pass.
    secrets.add(JSON.stringify(value).slice(1, -1));
  }
  return [...secrets].sort((a, b) => b.length - a.length);
}

export function redactText(
  input: string,
  maxChars: number = EVENT_LIMITS.maxDiagnosticChars,
  env: NodeJS.ProcessEnv = process.env,
): { text: string; truncated: boolean } {
  let text = input;
  for (const secret of collectEnvSecrets(env)) {
    if (text.includes(secret)) text = text.split(secret).join("[REDACTED]");
  }
  for (const { pattern, replacement } of SECRET_PATTERNS) {
    text = text.replace(pattern, replacement);
  }

  let truncated = false;
  if (text.length > maxChars) {
    truncated = true;
    const keep = Math.max(0, maxChars - TRUNCATION_MARKER.length);
    text = `${text.slice(0, keep)}${TRUNCATION_MARKER}`;
  }
  return { text, truncated };
}

export function redactValue(
  value: unknown,
  maxChars: number = EVENT_LIMITS.maxToolValueChars,
  env: NodeJS.ProcessEnv = process.env,
): string {
  let serialized: string;
  if (typeof value === "string") {
    serialized = value;
  } else {
    try {
      const json = JSON.stringify(value);
      serialized = typeof json === "string" ? json : String(value);
    } catch {
      serialized = String(value);
    }
  }
  return redactText(serialized, maxChars, env).text;
}

/** Redact the entire value first: a slice through a secret can defeat matching. */
export function redactToolPreview(value: unknown, env: NodeJS.ProcessEnv): string {
  // PostgreSQL jsonb cannot represent NUL or unpaired UTF-16 surrogates.
  // Sanitize after matching secrets, but before accounting for JSON escapes.
  const text = redactValue(value, Number.MAX_SAFE_INTEGER, env)
    .replaceAll("\0", "\\u0000")
    .replace(/[\ud800-\udfff]/gu, "\ufffd");
  const limit = EVENT_LIMITS.maxToolPreviewBytes;
  if (text.length <= limit && Buffer.byteLength(JSON.stringify(text)) <= limit) return text;

  // At most `limit` code units can fit. Count escaped JSON bytes by code point
  // from the end, reserving the marker and the enclosing quotes.
  const tail = Array.from(text.slice(-limit));
  let remaining = limit - Buffer.byteLength(JSON.stringify(TRUNCATION_MARKER));
  let start = tail.length;
  while (start > 0) {
    remaining -= Buffer.byteLength(JSON.stringify(tail[start - 1])) - 2;
    if (remaining < 0) break;
    start--;
  }
  return TRUNCATION_MARKER + tail.slice(start).join("");
}

export function redactError(
  error: unknown,
  maxChars: number = EVENT_LIMITS.maxDiagnosticChars,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const raw = error instanceof Error ? error.message : String(error);
  return redactText(raw, maxChars, env).text;
}
