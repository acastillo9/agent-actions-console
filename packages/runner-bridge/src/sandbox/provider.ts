import { randomBytes } from "node:crypto";
import { COPILOT_TOKEN_HOST, readBounded, type DnsTarget, type Exchange } from "./upstream.js";

// These are the endpoints and request formats in the pinned Pi 1.12.0 catalog.
// Neither the target checkout nor a field in auth.json may supply an origin.
const COPILOT: DnsTarget = { endpoint: "copilot-individual", hostname: "api.individual.githubcopilot.com" };
const COPILOT_TOKEN_ENDPOINT: DnsTarget = { endpoint: "copilot-token", hostname: COPILOT_TOKEN_HOST };
const COPILOT_HEADERS = {
  "user-agent": "GitHubCopilotChat/0.35.0",
  "editor-version": "vscode/1.107.0",
  "editor-plugin-version": "copilot-chat/0.35.0",
  "copilot-integration-id": "vscode-chat",
};

interface Access {
  target: DnsTarget;
  token: string;
  expires: number;
}

function credential(value: unknown): string {
  if (typeof value !== "string" || !/^[\x21-\x7e]{8,8192}$/.test(value) || /^!|["\\]/.test(value)) {
    throw new Error("Invalid provider credential");
  }
  return value;
}

function copilotHost(token: string): DnsTarget {
  const endpoint = /(?:^|;)proxy-ep=([^;]*)/.exec(token)?.[1];
  switch (endpoint) {
    case undefined:
    case "proxy.individual.githubcopilot.com": return COPILOT;
    case "proxy.business.githubcopilot.com":
      return { endpoint: "copilot-business", hostname: "api.business.githubcopilot.com" };
    case "proxy.enterprise.githubcopilot.com":
      return { endpoint: "copilot-enterprise", hostname: "api.enterprise.githubcopilot.com" };
    default: throw new Error("Unsupported Copilot endpoint");
  }
}

/** Only the host can perform this exchange. No token response is relayed to Pi. */
async function refreshCopilot(refresh: string, exchange: Exchange, signal: AbortSignal): Promise<Access> {
  const res = await exchange({
    ...COPILOT_TOKEN_ENDPOINT, port: 443, path: "/copilot_internal/v2/token", method: "GET",
    headers: { ...COPILOT_HEADERS, authorization: `Bearer ${refresh}`, accept: "application/json" },
    signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
  });
  const encoding = res.headers["content-encoding"];
  if (res.status !== 200 || (encoding && encoding !== "identity")) {
    res.body.destroy();
    throw new Error("Copilot exchange failed");
  }
  const data = JSON.parse((await readBounded(res.body, 64 * 1024)).toString("utf8"));
  const token = credential(data.token);
  const expires = data.expires_at * 1000 - 300_000;
  if (!Number.isSafeInteger(expires) || expires <= Date.now()) throw new Error("Expired credential");
  return { target: copilotHost(token), token, expires };
}

export function providerFor(model: string | undefined, authJson: string | undefined) {
  if (!authJson || authJson.length > 65_536 || !model) throw new Error("Missing provider configuration");
  const id = model.replace(/^(?:opencode-go|github-copilot)\//, "");
  const copilot = model.startsWith("github-copilot/");
  const provider = copilot ? "github-copilot" : "opencode-go";
  const target: DnsTarget = copilot ? COPILOT : { endpoint: "opencode", hostname: "opencode.ai" };
  if (!(copilot ? ["gemini-4-neon", "gpt-6.3-astra"] : ["kimi-k3.1-pro", "deepseek-v4.1-flash"]).includes(id)) {
    throw new Error("Unsupported model");
  }
  const path = copilot
    ? (id === "gpt-6.3-astra" ? "/responses" : "/chat/completions")
    : "/inference/go/openai/v1/chat/completions";
  const entry = JSON.parse(authJson)[provider];
  let access: Access | undefined;
  let refresh: string | undefined;
  let pending: Promise<Access> | undefined;
  if (entry?.type === "api_key") {
    access = { target, token: credential(entry.key), expires: Infinity };
  } else if (copilot && entry?.type === "oauth" && !entry.enterpriseUrl) {
    refresh = credential(entry.refresh);
    if (Number.isSafeInteger(entry.expires) && entry.expires > Date.now() + 60_000) {
      const token = credential(entry.access);
      access = { target: copilotHost(token), token, expires: entry.expires };
    }
  } else {
    throw new Error("Missing or unsupported provider credential");
  }
  const decoy = `aac-decoy-${randomBytes(32).toString("hex")}`;
  return {
    hostname: target.hostname, path, id, decoy,
    // A refresh can select a different plan. Every actual connection checks its
    // own target again, even when this DNS-only check passed.
    dnsTargets: copilot ? [...(refresh ? [COPILOT_TOKEN_ENDPOINT] : []), access?.target ?? COPILOT] : [],
    // Pi uses its built-in API key path even for an OAuth-backed Copilot account.
    auth: JSON.stringify({ [provider]: { type: "api_key", key: decoy } }),
    async authorize(exchange: Exchange, signal: AbortSignal) {
      if (refresh && (!access || access.expires <= Date.now())) {
        pending ??= refreshCopilot(refresh, exchange, signal).finally(() => { pending = undefined; });
        access = await pending;
      }
      if (!access) throw new Error("Provider unavailable");
      return {
        target: access.target,
        headers: { ...(copilot ? COPILOT_HEADERS : {}), authorization: `Bearer ${access.token}` },
        secrets: refresh ? [access.token, refresh] : [access.token],
      };
    },
  };
}
