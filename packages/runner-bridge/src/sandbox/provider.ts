import { randomBytes } from "node:crypto";
import { readBounded, type Exchange } from "./upstream.js";

// These are the endpoints and request formats in the pinned Pi 1.12.0 catalog.
// Neither the target checkout nor a field in auth.json may supply an origin.
const COPILOT = "api.individual.githubcopilot.com";
const COPILOT_HEADERS = {
  "user-agent": "GitHubCopilotChat/0.35.0",
  "editor-version": "vscode/1.107.0",
  "editor-plugin-version": "copilot-chat/0.35.0",
  "copilot-integration-id": "vscode-chat",
};

interface Access {
  hostname: string;
  token: string;
  expires: number;
}

function credential(value: unknown): string {
  if (typeof value !== "string" || !/^[\x21-\x7e]{8,8192}$/.test(value) || /^!|["\\]/.test(value)) {
    throw new Error("Invalid provider credential");
  }
  return value;
}

function copilotHost(token: string): string {
  const endpoint = /(?:^|;)proxy-ep=([^;]*)/.exec(token)?.[1];
  switch (endpoint) {
    case undefined:
    case "proxy.individual.githubcopilot.com": return COPILOT;
    case "proxy.business.githubcopilot.com": return "api.business.githubcopilot.com";
    case "proxy.enterprise.githubcopilot.com": return "api.enterprise.githubcopilot.com";
    default: throw new Error("Unsupported Copilot endpoint");
  }
}

/** Only the host can perform this exchange. No token response is relayed to Pi. */
async function refreshCopilot(refresh: string, exchange: Exchange, signal: AbortSignal): Promise<Access> {
  const res = await exchange({
    hostname: "api.github.com", port: 443, path: "/copilot_internal/v2/token", method: "GET",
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
  return { hostname: copilotHost(token), token, expires };
}

export function providerFor(model: string | undefined, authJson: string | undefined) {
  if (!authJson || authJson.length > 65_536 || !model) throw new Error("Missing provider configuration");
  const id = model.replace(/^(?:opencode-go|github-copilot)\//, "");
  const copilot = model.startsWith("github-copilot/");
  const provider = copilot ? "github-copilot" : "opencode-go";
  const hostname = copilot ? COPILOT : "opencode.ai";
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
    access = { hostname, token: credential(entry.key), expires: Infinity };
  } else if (copilot && entry?.type === "oauth" && !entry.enterpriseUrl) {
    refresh = credential(entry.refresh);
    if (Number.isSafeInteger(entry.expires) && entry.expires > Date.now() + 60_000) {
      const token = credential(entry.access);
      access = { hostname: copilotHost(token), token, expires: entry.expires };
    }
  } else {
    throw new Error("Missing or unsupported provider credential");
  }
  const decoy = `aac-decoy-${randomBytes(32).toString("hex")}`;
  return {
    hostname, path, id, decoy,
    // Pi uses its built-in API key path even for an OAuth-backed Copilot account.
    auth: JSON.stringify({ [provider]: { type: "api_key", key: decoy } }),
    async authorize(exchange: Exchange, signal: AbortSignal) {
      if (refresh && (!access || access.expires <= Date.now())) {
        pending ??= refreshCopilot(refresh, exchange, signal).finally(() => { pending = undefined; });
        access = await pending;
      }
      if (!access) throw new Error("Provider unavailable");
      return {
        hostname: access.hostname,
        headers: { ...(copilot ? COPILOT_HEADERS : {}), authorization: `Bearer ${access.token}` },
        secrets: refresh ? [access.token, refresh] : [access.token],
      };
    },
  };
}
