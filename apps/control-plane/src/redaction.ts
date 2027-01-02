import type { BridgeEvent } from "@agent-actions-console/protocol";
import type { ControlPlaneConfig } from "./config.js";

const SECRET_ENV_KEY = /(KEY|TOKEN|SECRET|PASSWORD|PASSWD|AUTH|CREDENTIAL|COOKIE)/i;
const REDACTED = "[REDACTED]";

const SECRET_PATTERNS: Array<{ pattern: RegExp; replacement: string }> = [
  { pattern: /\b(postgres(?:ql)?:\/\/)[^\s/"'\\@]+@/gi, replacement: `$1${REDACTED}@` },
  { pattern: /\bsk-[A-Za-z0-9_-]{8,}\b/g, replacement: REDACTED },
  { pattern: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, replacement: REDACTED },
  { pattern: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, replacement: REDACTED },
  { pattern: /\bglpat-[A-Za-z0-9_-]{10,}\b/g, replacement: REDACTED },
  { pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, replacement: REDACTED },
  { pattern: /\baac_rs_[A-Za-z0-9_-]{16,}\b/g, replacement: REDACTED },
  { pattern: /\baac_os_[A-Za-z0-9_-]{16,}\b/g, replacement: REDACTED },
  {
    pattern: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
    replacement: REDACTED,
  },
  { pattern: /(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, replacement: `$1${REDACTED}` },
  {
    pattern: /(Authorization["']?\s*[:=]\s*["']?)(?:Bearer\s+)?[^\s"',}]+/gi,
    replacement: `$1${REDACTED}`,
  },
  {
    pattern: /(aac_operator_session|aac_oauth_state|set-cookie|cookie|x-hub-signature(?:-256)?)(["']?\s*[:=]\s*["']?)[^\s"',;]+/gi,
    replacement: `$1$2${REDACTED}`,
  },
  {
    pattern: /(api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|session[_-]?secret|private[_-]?key|secret|password|passwd)(["']?\s*[:=]\s*["']?)[^\s"',}]+/gi,
    replacement: `$1$2${REDACTED}`,
  },
  {
    pattern:
      /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----[\s\S]*?-----END (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/g,
    replacement: REDACTED,
  },
];

export function collectSecretValues(
  env: NodeJS.ProcessEnv = process.env,
  config?: ControlPlaneConfig,
): string[] {
  const values = new Set<string>();
  const add = (value: unknown): void => {
    if (typeof value !== "string") return;
    if (value.length < 8) return;
    values.add(value);
  };
  for (const [key, value] of Object.entries(env)) {
    if (typeof value !== "string") continue;
    if (SECRET_ENV_KEY.test(key)) add(value);
    if (key === "DATABASE_URL" && value.length > 8) {
      try {
        const url = new URL(value);
        if (url.password.length >= 8) add(url.password);
      } catch {
        // Ignore malformed URL here; config validates separately.
      }
    }
  }
  if (config !== undefined) {
    add(config.operatorToken);
    add(config.runnerToken);
    add(config.sessionSecret);
    add(config.githubOAuth?.clientSecret);
    add(config.githubApp?.privateKeyPem);
    add(config.githubPublisher?.privateKeyPem);
    add(config.githubFeedback?.webhookSecret);
    add(config.jira?.webhookSecret);
    add(config.jira?.serviceAccount.apiToken);
    for (const key of config.artifactEncryptionKeys) {
      add(key.toString("base64"));
      add(key.toString("hex"));
    }
  }
  return [...values].sort((a, b) => b.length - a.length);
}

export class Redactor {
  private readonly secrets: string[];

  constructor(secrets: string[]) {
    // Runner tool fields can themselves be JSON text. Match escaped forms too.
    const variants = new Set<string>();
    for (const secret of secrets) {
      if (secret.length < 8) continue;
      variants.add(secret);
      variants.add(JSON.stringify(secret).slice(1, -1));
    }
    this.secrets = [...variants].sort((a, b) => b.length - a.length);
  }

  static fromConfig(
    config?: ControlPlaneConfig,
    env: NodeJS.ProcessEnv = process.env,
  ): Redactor {
    return new Redactor(collectSecretValues(env, config));
  }

  redactText(input: string, maxChars?: number): string {
    let text = input;
    for (const secret of this.secrets) {
      if (text.includes(secret)) text = text.split(secret).join(REDACTED);
    }
    for (const { pattern, replacement } of SECRET_PATTERNS) {
      text = text.replace(pattern, replacement);
    }
    if (maxChars !== undefined && text.length > maxChars) {
      const marker = "…[truncated]";
      text = `${text.slice(0, Math.max(0, maxChars - marker.length))}${marker}`;
    }
    return text;
  }

  redactUnknown(value: unknown, depth: number = 0, seen: WeakSet<object> = new WeakSet()): unknown {
    if (typeof value === "string") return this.redactText(value);
    if (value === null || typeof value !== "object") return value;
    if (depth > 12) return REDACTED;
    if (seen.has(value)) return "[Circular]";
    seen.add(value);
    if (Array.isArray(value)) {
      return value.slice(0, 1_000).map((item) => this.redactUnknown(item, depth + 1, seen));
    }
    const result: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      result[key] = this.redactUnknown(item, depth + 1, seen);
    }
    return result;
  }

  redactEvent(event: BridgeEvent): BridgeEvent {
    return {
      ...event,
      payload: this.redactUnknown(event.payload) as BridgeEvent["payload"],
    } as BridgeEvent;
  }
}

export function redactUnknownValue(
  value: unknown,
  config: ControlPlaneConfig,
  env: NodeJS.ProcessEnv = process.env,
  maxChars?: number,
): unknown {
  const redactor = Redactor.fromConfig(config, env);
  if (typeof value === "string") return redactor.redactText(value, maxChars);
  return redactor.redactUnknown(value);
}
