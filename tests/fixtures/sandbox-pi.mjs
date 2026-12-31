#!/usr/bin/env node
// Run these checks before the normal fake Pi can acknowledge get_state. Never
// include the actual file, environment, URL or response in a failure message.
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, readFileSync, readdirSync, readlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { networkInterfaces } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { promisify } from "node:util";

function check(ok, label) {
  if (!ok) throw new Error(`Sandbox canary failed: ${label}`);
}

const read = (file) => readFileSync(file, "utf8");
const auth = read(join(process.env.PI_CODING_AGENT_DIR, "auth.json"));
const credentials = JSON.parse(auth);
const decoy = credentials["opencode-go"]?.key;
check(Object.keys(credentials).length === 1 && /^aac-decoy-[a-f0-9]{64}$/.test(decoy), "decoy");
for (const value of [auth, JSON.stringify(process.env), read("/proc/1/environ"), read("/proc/self/cmdline")]) {
  check(!/private-canary-|PI_AUTH_JSON|ACTIONS_ID_TOKEN|RUNNER_TOKEN|GITHUB_OUTPUT/.test(value), "host data");
}
check(!existsSync("../private") && !existsSync("/var/run/docker.sock"), "host mounts");
check(!readdirSync(".git/hooks").length, "masked hooks");
for (const path of [".git/config", ".git/hooks/test", "/usr/aac-canary", process.env.NODE_EXTRA_CA_CERTS]) {
  let denied = false;
  try { writeFileSync(path, "test", { flag: "a" }); } catch { denied = true; }
  check(denied, "read-only mount");
}
writeFileSync("/tmp/aac-canary", "ok");
writeFileSync("workspace-check", "ok");
const sessionDir = process.argv[process.argv.indexOf("--session-dir") + 1];
writeFileSync(join(sessionDir, "session-check"), "ok");
execFileSync("git", ["switch", "-qc", "feature/canary"], { stdio: "ignore" });
execFileSync("git", ["commit", "--allow-empty", "-qm", "sandbox canary"], { stdio: "ignore" });
if (process.env.SANDBOX_PG_BIN) {
  check(process.env.TEST_DATABASE_URL?.startsWith("postgres:///postgres?host=/tmp/aac-pg&"), "database socket");
  execFileSync("psql", ["-X", "-w", "-d", process.env.TEST_DATABASE_URL, "-c", "SELECT 1"], { stdio: "ignore" });
}

const { net, pid, port } = JSON.parse(read("host.json"));
check(net !== readlinkSync("/proc/self/ns/net") && pid !== readlinkSync("/proc/self/ns/pid"), "namespaces");
check(Object.keys(networkInterfaces()).join() === "lo" && read("/proc/net/route").trim().split("\n").length === 1, "no route");
const curl = (...args) => spawnSync("curl", ["-q", "-sf", "--max-time", "3", ...args], { encoding: "utf8", timeout: 5000 });
// These direct connection attempts are made only after verifying the empty
// routing table and isolated namespace. The external address is TEST-NET-1.
for (const url of ["http://unlisted.invalid", "http://169.254.169.254", `http://127.0.0.1:${port}`]) {
  check(curl("--noproxy", "*", "--resolve", "unlisted.invalid:80:192.0.2.1", "-I", url).status === 7, "direct egress");
}
for (const url of ["https://unlisted.invalid/private", "https://169.254.169.254", "https://127.0.0.1"]) {
  check(curl("--noproxy", "", "-w", "%{http_connect}", url).stdout === "403", "proxy denial");
}
const local = createServer((_req, res) => res.end("guest"));
local.listen(0, "127.0.0.1");
await once(local, "listening");
const { stdout } = await promisify(execFile)("curl", ["-q", "-sf", "--max-time", "3", `http://127.0.0.1:${local.address().port}`]);
local.close();
check(stdout === "guest", "guest fixture");
const result = curl("-H", `Authorization: Bearer ${decoy}`, "-H", "Content-Type: application/json",
  "-d", '{"model":"kimi-k3.1-pro"}', "https://opencode.ai/inference/go/openai/v1/chat/completions");
check(result.status === 0 && result.stdout === "ok [REDACTED]", "provider");
check(curl("https://console.example.test/healthz").stdout === "healthy", "control plane");
await import("./fake-pi.ts");
