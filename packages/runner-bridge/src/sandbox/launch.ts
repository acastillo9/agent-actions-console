import { accessSync, constants, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { BridgeConfig } from "../config.js";
import { startEgress, type Denial, type DenialListener, type EgressConfig } from "./proxy.js";
import type { Exchange } from "./upstream.js";

const BWRAP = "/usr/bin/bwrap";
const GUEST = fileURLToPath(new URL("./guest.js", import.meta.url));
const CERT = "/run/aac/cert.pem";

export interface PiSandbox {
  command(args: string[], policy: NodeJS.ProcessEnv): {
    executable: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv;
  };
  preflight(signal: AbortSignal): Promise<void>;
  onDenied(listener: DenialListener): void;
  close(): void;
}

function requireDirectory(path: string) {
  if (path === "/" || !isAbsolute(path) || realpathSync(path) !== path || !statSync(path).isDirectory()) {
    throw new Error("Invalid sandbox directory");
  }
}

function mounts(config: BridgeConfig, dir: string): string[] {
  const { cwd, sessionDir, piBin } = config;
  requireDirectory(cwd);
  requireDirectory(join(cwd, ".git"));
  requireDirectory(join(cwd, ".git/hooks"));
  const gitConfig = join(cwd, ".git/config");
  if (!statSync(gitConfig).isFile() || realpathSync(gitConfig) !== gitConfig) throw new Error("Invalid Git config");
  if (sessionDir === cwd || sessionDir.startsWith(cwd + sep) || cwd.startsWith(sessionDir + sep)) {
    throw new Error("Session directory must be separate from the checkout");
  }
  mkdirSync(sessionDir, { recursive: true, mode: 0o700 });
  requireDirectory(sessionDir);
  if (!isAbsolute(piBin)) throw new Error("Sandbox requires an absolute Pi binary");
  accessSync(piBin, constants.X_OK);
  accessSync(GUEST, constants.R_OK);
  const empty = join(dir, "empty");
  mkdirSync(empty);
  const args = [
    "--die-with-parent", "--new-session", "--unshare-user", "--disable-userns", "--assert-userns-disabled",
    "--cap-drop", "ALL",
    "--unshare-pid", "--unshare-ipc", "--unshare-uts", "--unshare-net", "--clearenv",
    "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/dev/shm", "--tmpfs", "/tmp", "--dir", "/tmp/home",
    "--ro-bind", "/usr", "/usr", "--ro-bind", "/bin", "/bin", "--ro-bind", "/lib", "/lib",
    "--ro-bind-try", "/lib64", "/lib64", "--ro-bind-try", "/sbin", "/sbin",
    "--ro-bind", "/etc/passwd", "/etc/passwd", "--ro-bind", "/etc/group", "/etc/group",
    "--ro-bind", "/etc/hosts", "/etc/hosts", "--ro-bind-try", "/etc/alternatives", "/etc/alternatives",
    "--ro-bind-try", "/etc/ssl/openssl.cnf", "/etc/ssl/openssl.cnf",
    "--ro-bind-try", "/etc/ld.so.cache", "/etc/ld.so.cache",
    "--ro-bind", process.execPath, "/run/aac/bin/node", "--ro-bind", GUEST, "/run/aac/guest.mjs",
    "--ro-bind", join(dir, "egress.sock"), "/run/aac/egress.sock",
    "--ro-bind", join(dir, "cert.pem"), CERT,
    "--ro-bind", join(dir, "auth.json"), "/tmp/pi-agent/auth.json",
  ];
  // The pinned npm install lives in a dedicated prefix. Mount just its packages
  // and the explicitly selected resources, never runner.temp or the job home.
  const modules = piBin.endsWith("/node_modules/.bin/pi") ? dirname(dirname(piBin)) : undefined;
  if (modules) args.push("--ro-bind", modules, modules);
  else args.push("--ro-bind", realpathSync(piBin), piBin);
  const npm = resolve(dirname(process.execPath), "../lib/node_modules/npm");
  if (existsSync(npm)) {
    args.push("--ro-bind", npm, "/run/aac/npm", "--symlink", "/run/aac/npm/bin/npm-cli.js", "/run/aac/bin/npm");
  }
  for (const spec of [...config.extensions, ...config.skills]) {
    if (modules && spec.startsWith(modules + sep)) continue;
    const path = spec.endsWith("/pi-extension/src/index.ts") ? dirname(spec) : spec;
    if (!isAbsolute(path) || path === "/" || realpathSync(path) !== path) throw new Error("Invalid sandbox resource");
    args.push("--ro-bind", path, path);
  }
  args.push(
    "--bind", cwd, cwd, "--bind", sessionDir, sessionDir,
    "--ro-bind", empty, join(cwd, ".git/hooks"), "--ro-bind", gitConfig, gitConfig,
    "--remount-ro", "/", "--chdir", cwd,
  );
  return args;
}

export async function openSandbox(
  config: BridgeConfig, options: EgressConfig & { pgBin?: string }, exchange?: Exchange,
): Promise<PiSandbox> {
  if (process.platform !== "linux") throw new Error("Sandbox requires Linux");
  accessSync(BWRAP, constants.X_OK);
  const { pgBin } = options;
  if (pgBin && !/^\/usr\/lib\/postgresql\/\d+\/bin$/.test(pgBin)) throw new Error("Invalid PostgreSQL tools");
  // A short private path keeps the Unix-domain socket below Linux's sun_path limit.
  const dir = mkdtempSync("/tmp/aac-egress-");
  try {
    const flags = mounts(config, dir);
    let notify: DenialListener | undefined;
    const reported = new Set<Denial>();
    const proxy = await startEgress(dir, options, (code, detail) => {
      if (!reported.has(code)) {
        reported.add(code);
        notify?.(code, detail);
      }
    }, exchange);
    let closed = false;
    return {
      preflight: proxy.preflight,
      onDenied(listener) { notify = listener; },
      command(args, policy) {
        if (closed) throw new Error("Sandbox is closed");
        const env = {
          PATH: ["/run/aac/bin", dirname(config.piBin), pgBin, "/usr/local/bin", "/usr/bin", "/bin"].filter(Boolean).join(":"),
          HOME: "/tmp/home", LANG: "C.UTF-8", CI: "true", PI_CODING_AGENT_DIR: "/tmp/pi-agent",
          // Use Pi's pinned catalog and avoid background version/discovery requests.
          PI_OFFLINE: "1",
          NODE_EXTRA_CA_CERTS: CERT, SSL_CERT_FILE: CERT, CURL_CA_BUNDLE: CERT, REQUESTS_CA_BUNDLE: CERT,
          GIT_AUTHOR_NAME: "Superpowers Agent", GIT_AUTHOR_EMAIL: "agent@localhost",
          GIT_COMMITTER_NAME: "Superpowers Agent", GIT_COMMITTER_EMAIL: "agent@localhost",
          RUN_SUPERVISION_POLICY: policy.RUN_SUPERVISION_POLICY === "factory_pr_followup_v1"
            ? "factory_pr_followup_v1" : policy.RUN_SUPERVISION_POLICY === "factory_v1" ? "factory_v1" : "legacy",
          RUN_FINISH_PUBLISH_POLICY: policy.RUN_FINISH_PUBLISH_POLICY === "hosted" ? "hosted" :
            policy.RUN_FINISH_PUBLISH_POLICY === "local_enabled" ? "local_enabled" : "local_disabled",
          RUN_FINISH_PUBLISH_ENABLED: policy.RUN_FINISH_PUBLISH_ENABLED === "true" ? "true" : "false",
          ...(pgBin ? { SANDBOX_PG_BIN: pgBin } : {}),
        };
        const setenv = Object.entries(env).flatMap(([key, value]) => ["--setenv", key, value]);
        return {
          executable: BWRAP, cwd: "/", env: {},
          args: [...flags, ...setenv, "--", "/run/aac/bin/node", "/run/aac/guest.mjs", config.piBin, ...args],
        };
      },
      close() {
        if (closed) return;
        closed = true;
        proxy.close();
        rmSync(dir, { recursive: true, force: true });
      },
    };
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}
