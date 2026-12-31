// Standalone entry point mounted inside bubblewrap. It has no host credentials
// or routing policy. Only this namespace can see the loopback listener.
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { connect, createServer } from "node:net";
import { networkInterfaces, userInfo } from "node:os";

const socketPath = "/run/aac/egress.sock";

function prepareTestDatabase(bin: string): void {
  // A test role can administer this database. Keep the server and its socket
  // in the same namespaces as the tests, with no connection to a host database.
  const cluster = "/tmp/aac-pg";
  const run = (cmd: string, args: string[]) => execFileSync(`${bin}/${cmd}`, args, {
    cwd: "/tmp", stdio: "ignore", timeout: 30_000,
  });
  run("initdb", ["-D", cluster, "--auth-local=peer", "--auth-host=reject"]);
  run("pg_ctl", ["-D", cluster, "-l", `${cluster}/server.log`, "-o", `-h '' -k ${cluster}`, "-w", "-t", "25", "start"]);
  const url = `postgres:///postgres?host=${cluster}&user=${encodeURIComponent(userInfo().username)}`;
  run("psql", ["-X", "-w", "-d", url, "-v", "ON_ERROR_STOP=1", "-c", "SELECT 1"]);
  process.env.TEST_DATABASE_URL = url;
}

function fail(): never {
  process.stderr.write("Runner sandbox startup failed\n");
  process.exit(1);
}

async function main() {
  const [pi, ...args] = process.argv.slice(2);
  const interfaces = Object.keys(networkInterfaces());
  if (!pi || interfaces.length !== 1 || interfaces[0] !== "lo") fail();
  const probe = connect(socketPath);
  await once(probe, "connect");
  probe.destroy();
  const bridge = createServer((client) => {
    const upstream = connect(socketPath);
    client.on("error", () => upstream.destroy());
    upstream.on("error", () => client.destroy());
    client.on("close", () => { if (!client.readableEnded) upstream.destroy(); });
    upstream.on("close", () => { if (!upstream.readableEnded) client.destroy(); });
    client.pipe(upstream).pipe(client);
  });
  bridge.maxConnections = 32;
  bridge.listen(0, "127.0.0.1");
  await once(bridge, "listening");
  const address = bridge.address();
  if (!address || typeof address === "string") fail();
  const proxy = `http://127.0.0.1:${address.port}`;
  // Repository tests can talk to their own fixture servers. The host loopback
  // is unreachable from this namespace and is always denied by the host proxy.
  const local = "localhost,127.0.0.1,::1";
  if (process.env.SANDBOX_PG_BIN) prepareTestDatabase(process.env.SANDBOX_PG_BIN);
  const child = spawn(pi, args, {
    cwd: process.cwd(), shell: false, stdio: "inherit",
    env: {
      ...process.env, HTTP_PROXY: proxy, HTTPS_PROXY: proxy, NO_PROXY: local,
      http_proxy: proxy, https_proxy: proxy, no_proxy: local,
    },
  });
  child.once("error", fail);
  // Exiting the PID namespace also reaps the disposable cluster and any tools.
  child.once("exit", (code) => process.exit(code ?? 1));
}

void main().catch(fail);
