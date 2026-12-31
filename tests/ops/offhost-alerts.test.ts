import { execFileSync, spawn } from "node:child_process";
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const ROOT = resolve(process.cwd());
const OFFHOST_COPY = resolve(ROOT, "scripts/ops/offhost-copy.sh");
const OFFHOST_FETCH = resolve(ROOT, "scripts/ops/offhost-fetch.sh");
const RESTORE_DRILL = resolve(ROOT, "scripts/ops/restore-drill.sh");
const ALERT_SCRIPT = resolve(ROOT, "scripts/ops/alert.sh");

interface StoredS3Object {
  body: Buffer;
  contentType: string;
  metaSha256?: string;
  etag: string;
  lastModified: string;
}

interface MockS3Server {
  endpoint: string;
  bucket: string;
  accessKey: string;
  secretKey: string;
  region: string;
  objects: Map<string, StoredS3Object>;
  requests: Array<{ method: string; url: string; authOk: boolean }>;
  tamperGetKey: string | null;
  dropFirstGetKey: string | null;
  denyDelete: boolean;
  listPageSize: number;
  close: () => Promise<void>;
}

function sha256Hex(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

function hmacSha256(key: Buffer | string, data: string): Buffer {
  return createHmac("sha256", key).update(data, "utf8").digest();
}

function awsUriEncode(value: string, encodeSlash = true): string {
  let out = "";
  for (const byte of Buffer.from(value, "utf8")) {
    const ch = String.fromCharCode(byte);
    if (
      (byte >= 0x41 && byte <= 0x5a) ||
      (byte >= 0x61 && byte <= 0x7a) ||
      (byte >= 0x30 && byte <= 0x39) ||
      ch === "-" ||
      ch === "_" ||
      ch === "." ||
      ch === "~" ||
      (!encodeSlash && ch === "/")
    ) {
      out += ch;
    } else {
      out += `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
    }
  }
  return out;
}

function verifySigV4(
  req: IncomingMessage,
  body: Buffer,
  expectedAccessKey: string,
  secretKey: string,
  expectedRegion: string,
): boolean {
  const auth = req.headers.authorization;
  const amzDate = req.headers["x-amz-date"];
  const payloadHash = req.headers["x-amz-content-sha256"];
  if (typeof auth !== "string" || typeof amzDate !== "string" || typeof payloadHash !== "string") {
    return false;
  }
  if (payloadHash !== sha256Hex(body)) {
    return false;
  }
  const match = auth.match(
    /^AWS4-HMAC-SHA256 Credential=([^/]+)\/(\d{8})\/([^/]+)\/s3\/aws4_request,\s*SignedHeaders=([^,]+),\s*Signature=([0-9a-f]{64})$/,
  );
  if (!match) return false;
  const [, accessKey, dateStamp, region, signedHeadersRaw, providedSig] = match;
  if (accessKey !== expectedAccessKey || region !== expectedRegion) return false;
  if (!amzDate.startsWith(dateStamp!)) return false;

  const parsedUrl = new URL(req.url ?? "/", "http://127.0.0.1");
  const canonicalUri = awsUriEncode(decodeURIComponent(parsedUrl.pathname), false);
  const queryPairs: Array<[string, string]> = [];
  for (const [k, v] of parsedUrl.searchParams.entries()) {
    queryPairs.push([awsUriEncode(k, true), awsUriEncode(v, true)]);
  }
  queryPairs.sort((a, b) => (a[0] === b[0] ? a[1].localeCompare(b[1]) : a[0].localeCompare(b[0])));
  const canonicalQuery = queryPairs.map(([k, v]) => `${k}=${v}`).join("&");

  const signedHeaders = signedHeadersRaw!.split(";");
  const canonicalHeaders = signedHeaders
    .map((h) => {
      const rawVal = req.headers[h];
      const strVal = Array.isArray(rawVal) ? rawVal.join(",") : (rawVal ?? "");
      return `${h}:${strVal.trim().replace(/\s+/g, " ")}\n`;
    })
    .join("");

  const canonicalRequest = [
    req.method ?? "GET",
    canonicalUri,
    canonicalQuery,
    canonicalHeaders,
    signedHeadersRaw!,
    payloadHash,
  ].join("\n");

  const scope = `${dateStamp}/${region}/s3/aws4_request`;
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    scope,
    sha256Hex(canonicalRequest),
  ].join("\n");

  const kDate = hmacSha256(`AWS4${secretKey}`, dateStamp!);
  const kRegion = hmacSha256(kDate, region!);
  const kService = hmacSha256(kRegion, "s3");
  const kSigning = hmacSha256(kService, "aws4_request");
  const expectedSig = hmacSha256(kSigning, stringToSign).toString("hex");

  return timingSafeEqual(Buffer.from(expectedSig, "utf8"), Buffer.from(providedSig!, "utf8"));
}

function escapeXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

async function startMockS3Server(options?: {
  bucket?: string;
  region?: string;
  listPageSize?: number;
}): Promise<MockS3Server> {
  const bucket = options?.bucket ?? "aac-backups-test";
  const accessKey = "AKIA_TEST_ACCESS_KEY_01";
  const secretKey = "test-secret-key-never-commit-0123456789abcdef";
  const region = options?.region ?? "auto";
  const objects = new Map<string, StoredS3Object>();
  const requests: Array<{ method: string; url: string; authOk: boolean }> = [];
  const state: {
    tamperGetKey: string | null;
    dropFirstGetKey: string | null;
    denyDelete: boolean;
    listPageSize: number;
  } = {
    tamperGetKey: null,
    dropFirstGetKey: null,
    denyDelete: false,
    listPageSize: options?.listPageSize ?? 1000,
  };

  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      const authOk = verifySigV4(req, body, accessKey, secretKey, region);
      requests.push({ method: req.method ?? "GET", url: req.url ?? "/", authOk });
      if (!authOk) {
        res.writeHead(403, { "Content-Type": "application/xml" });
        res.end("<Error><Code>SignatureDoesNotMatch</Code></Error>");
        return;
      }

      const parsedUrl = new URL(req.url ?? "/", "http://127.0.0.1");
      const trimmedPath = decodeURIComponent(parsedUrl.pathname).replace(/^\/+/, "");
      const slashIdx = trimmedPath.indexOf("/");
      const reqBucket = slashIdx === -1 ? trimmedPath : trimmedPath.slice(0, slashIdx);
      const key = slashIdx === -1 ? "" : trimmedPath.slice(slashIdx + 1);

      if (reqBucket !== bucket) {
        res.writeHead(404, { "Content-Type": "application/xml" });
        res.end("<Error><Code>NoSuchBucket</Code></Error>");
        return;
      }

      if (req.method === "GET" && parsedUrl.searchParams.get("list-type") === "2") {
        const prefix = parsedUrl.searchParams.get("prefix") ?? "";
        const token = parsedUrl.searchParams.get("continuation-token") ?? "";
        const maxKeysParam = Number(parsedUrl.searchParams.get("max-keys") ?? state.listPageSize);
        const pageSize = Math.min(
          Number.isFinite(maxKeysParam) && maxKeysParam > 0 ? maxKeysParam : state.listPageSize,
          state.listPageSize,
        );
        const matching = [...objects.entries()]
          .filter(([k]) => k.startsWith(prefix))
          .sort((a, b) => a[0].localeCompare(b[0]));
        const startIdx = token ? Math.max(0, matching.findIndex(([k]) => k > token)) : 0;
        const page = token && matching.findIndex(([k]) => k > token) === -1
          ? []
          : matching.slice(startIdx, startIdx + pageSize);
        const isTruncated = startIdx + page.length < matching.length && page.length > 0;
        const nextToken = isTruncated ? page[page.length - 1]![0] : "";

        const contentsXml = page
          .map(
            ([k, obj]) =>
              `<Contents><Key>${escapeXml(k)}</Key><LastModified>${escapeXml(obj.lastModified)}</LastModified><ETag>${escapeXml(obj.etag)}</ETag><Size>${obj.body.byteLength}</Size></Contents>`,
          )
          .join("");
        const xml =
          `<?xml version="1.0" encoding="UTF-8"?>` +
          `<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">` +
          `<Name>${escapeXml(bucket)}</Name>` +
          `<Prefix>${escapeXml(prefix)}</Prefix>` +
          `<KeyCount>${page.length}</KeyCount>` +
          `<MaxKeys>${pageSize}</MaxKeys>` +
          `<IsTruncated>${isTruncated ? "true" : "false"}</IsTruncated>` +
          (nextToken
            ? `<NextContinuationToken>${escapeXml(nextToken)}</NextContinuationToken>`
            : "") +
          contentsXml +
          `</ListBucketResult>`;
        res.writeHead(200, { "Content-Type": "application/xml" });
        res.end(xml);
        return;
      }

      if (!key) {
        res.writeHead(400);
        res.end("Missing key");
        return;
      }

      if (req.method === "PUT") {
        const metaSha =
          typeof req.headers["x-amz-meta-sha256"] === "string"
            ? req.headers["x-amz-meta-sha256"]
            : undefined;
        const etag = `"${createHash("md5").update(body).digest("hex")}"`;
        objects.set(key, {
          body,
          contentType:
            typeof req.headers["content-type"] === "string"
              ? req.headers["content-type"]
              : "application/octet-stream",
          metaSha256: metaSha,
          etag,
          lastModified: new Date().toISOString().replace(/\.\d{3}Z$/, ".000Z"),
        });
        res.writeHead(200, { ETag: etag });
        res.end();
        return;
      }

      if (req.method === "HEAD") {
        const obj = objects.get(key);
        if (!obj) {
          res.writeHead(404);
          res.end();
          return;
        }
        const headers: Record<string, string> = {
          "Content-Length": String(obj.body.byteLength),
          "Content-Type": obj.contentType,
          ETag: obj.etag,
        };
        if (obj.metaSha256) headers["x-amz-meta-sha256"] = obj.metaSha256;
        res.writeHead(200, headers);
        res.end();
        return;
      }

      if (req.method === "GET") {
        const obj = objects.get(key);
        if (!obj) {
          res.writeHead(404);
          res.end();
          return;
        }
        if (state.dropFirstGetKey === key && obj.body.byteLength > 16) {
          state.dropFirstGetKey = null;
          res.writeHead(200, {
            "Content-Length": String(obj.body.byteLength),
            "Content-Type": obj.contentType,
          });
          res.flushHeaders();
          res.write(obj.body.subarray(0, 16), () => {
            setTimeout(() => res.destroy(), 25);
          });
          return;
        }
        let payload = obj.body;
        if (state.tamperGetKey === key && payload.byteLength > 0) {
          payload = Buffer.from(payload);
          payload[0] = payload[0]! ^ 0xff;
        }
        const headers: Record<string, string> = {
          "Content-Length": String(payload.byteLength),
          "Content-Type": obj.contentType,
          ETag: obj.etag,
        };
        if (obj.metaSha256) headers["x-amz-meta-sha256"] = obj.metaSha256;
        res.writeHead(200, headers);
        res.end(payload);
        return;
      }

      if (req.method === "DELETE") {
        if (state.denyDelete) {
          res.writeHead(403, { "Content-Type": "application/xml" });
          res.end("<Error><Code>AccessDenied</Code></Error>");
          return;
        }
        objects.delete(key);
        res.writeHead(204);
        res.end();
        return;
      }

      res.writeHead(405);
      res.end();
    });
  });

  await new Promise<void>((resolveListen) => {
    server.listen(0, "127.0.0.1", () => resolveListen());
  });
  const addr = server.address() as AddressInfo;

  return {
    endpoint: `http://127.0.0.1:${addr.port}`,
    bucket,
    accessKey,
    secretKey,
    region,
    objects,
    requests,
    get tamperGetKey() {
      return state.tamperGetKey;
    },
    set tamperGetKey(v: string | null) {
      state.tamperGetKey = v;
    },
    get dropFirstGetKey() {
      return state.dropFirstGetKey;
    },
    set dropFirstGetKey(v: string | null) {
      state.dropFirstGetKey = v;
    },
    get denyDelete() {
      return state.denyDelete;
    },
    set denyDelete(v: boolean) {
      state.denyDelete = v;
    },
    get listPageSize() {
      return state.listPageSize;
    },
    set listPageSize(v: number) {
      state.listPageSize = v;
    },
    close: () =>
      new Promise<void>((resolveClose, rejectClose) => {
        server.close((err) => (err ? rejectClose(err) : resolveClose()));
      }),
  };
}

interface CapturedAlertRequest {
  method: string;
  url: string;
  headers: IncomingMessage["headers"];
  rawBody: string;
}

interface MockAlertServer {
  url: string;
  requests: CapturedAlertRequest[];
  nextStatus: number;
  close: () => Promise<void>;
}

async function startMockAlertServer(): Promise<MockAlertServer> {
  const requests: CapturedAlertRequest[] = [];
  const state = { nextStatus: 200 };
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      requests.push({
        method: req.method ?? "POST",
        url: req.url ?? "/",
        headers: req.headers,
        rawBody: Buffer.concat(chunks).toString("utf8"),
      });
      res.writeHead(state.nextStatus, { "Content-Type": "text/plain" });
      res.end(state.nextStatus < 300 ? "ok" : "error");
    });
  });
  await new Promise<void>((resolveListen) => {
    server.listen(0, "127.0.0.1", () => resolveListen());
  });
  const addr = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${addr.port}/notify`,
    requests,
    get nextStatus() {
      return state.nextStatus;
    },
    set nextStatus(v: number) {
      state.nextStatus = v;
    },
    close: () =>
      new Promise<void>((resolveClose, rejectClose) => {
        server.close((err) => (err ? rejectClose(err) : resolveClose()));
      }),
  };
}

function createSyntheticGeneration(parentDir: string, genName: string): string {
  const genDir = join(parentDir, genName);
  mkdirSync(genDir, { recursive: true, mode: 0o700 });
  chmodSync(genDir, 0o700);

  const dbDump = join(genDir, "database.dump");
  writeFileSync(dbDump, Buffer.from(`PGDMP-synthetic-backup-${genName}\n`), { mode: 0o600 });
  chmodSync(dbDump, 0o600);

  const artStage = mkdtempSync(join(parentDir, "art-stage-"));
  mkdirSync(join(artStage, "artifacts"), { mode: 0o700 });
  writeFileSync(join(artStage, "artifacts", "probe.aac"), "encrypted-artifact-bytes", {
    mode: 0o600,
  });
  const artTgz = join(genDir, "artifacts.tgz");
  execFileSync("tar", ["-C", artStage, "-czf", artTgz, "artifacts"]);
  chmodSync(artTgz, 0o600);
  rmSync(artStage, { recursive: true, force: true });

  const dbSha = sha256Hex(readFileSync(dbDump));
  const artSha = sha256Hex(readFileSync(artTgz));
  const isoTs = `${genName.slice(0, 4)}-${genName.slice(4, 6)}-${genName.slice(6, 8)}T${genName.slice(9, 11)}:${genName.slice(11, 13)}:${genName.slice(13, 15)}Z`;
  const manifest = join(genDir, "manifest.txt");
  writeFileSync(
    manifest,
    [
      `backup_utc=${isoTs}`,
      "database=database.dump",
      "artifacts=artifacts.tgz",
      `database_sha256=${dbSha}`,
      `artifacts_sha256=${artSha}`,
      "schema_migrations_max=7",
      "runs=1",
      "run_events=2",
      "commands=1",
      "audit_log=3",
      "work_items=1",
      "jira_outbox_operations=1",
      "jira_work_item_sync_states=1",
      "publication_requests=1",
      "publication_receipts=1",
      "checkpoints=0",
      "note=test fixture",
      "",
    ].join("\n"),
    { mode: 0o600 },
  );
  chmodSync(manifest, 0o600);
  return genDir;
}

function createFakePgRestoreBin(binDir: string): void {
  mkdirSync(binDir, { recursive: true, mode: 0o700 });
  const pgRestorePath = join(binDir, "pg_restore");
  writeFileSync(
    pgRestorePath,
    `#!/usr/bin/env bash
set -euo pipefail
if [ "\${1:-}" = "--list" ] && [ -s "\${2:-}" ]; then
  echo "; synthetic TOC"
  exit 0
fi
exit 1
`,
    { mode: 0o700 },
  );
  chmodSync(pgRestorePath, 0o700);
}

function createFakeRestoreDrillBin(binDir: string): void {
  createFakePgRestoreBin(binDir);
  // Mock ss: report no listening ports so restore-drill picks a free loopback port deterministically.
  writeFileSync(
    join(binDir, "ss"),
    `#!/usr/bin/env bash
exit 0
`,
    { mode: 0o700 },
  );
  chmodSync(join(binDir, "ss"), 0o700);

  // Mock curl: answer /readyz, /healthz, and anonymous /api/* 401 checks cleanly.
  writeFileSync(
    join(binDir, "curl"),
    `#!/usr/bin/env bash
set -euo pipefail
url=""
write_out=""
for arg in "$@"; do
  case "$arg" in
    http://*|https://*) url="$arg" ;;
  esac
done
for ((i=1; i<=$#; i++)); do
  if [ "\${!i}" = "-w" ]; then
    next=$((i+1))
    write_out="\${!next}"
  fi
done
case "$url" in
  */readyz)
    printf '{"ready":true}\\n'
    ;;
  */healthz)
    printf '{"ok":true,"rollout":{"jiraEnabled":false,"publishingEnabled":false,"jiraSyncMode":"disabled"}}\\n'
    ;;
  */api/*)
    if [ "$write_out" = "%{http_code}" ]; then
      printf '401'
    fi
    ;;
  *)
    printf '{}'
    ;;
esac
`,
    { mode: 0o700 },
  );
  chmodSync(join(binDir, "curl"), 0o700);

  // Mock docker: emulate compose exec postgres psql/pg_restore/pg_isready, run, up, down, node scripts, ps, volume.
  writeFileSync(
    join(binDir, "docker"),
    `#!/usr/bin/env bash
set -euo pipefail
cmd="\${1:-}"
if [ "$cmd" = "ps" ] || [ "$cmd" = "volume" ] || [ "$cmd" = "rm" ]; then
  exit 0
fi
if [ "$cmd" != "compose" ]; then
  exit 0
fi
args=("$@")
joined=" \${args[*]} "
if [[ "$joined" == *" pg_isready "* ]] || [[ "$joined" == *" pg_restore "* ]] || \
   [[ "$joined" == *" up "* ]] || [[ "$joined" == *" down "* ]] || [[ "$joined" == *" run "* ]]; then
  cat >/dev/null || true
  exit 0
fi
if [[ "$joined" == *" psql "* ]]; then
  sql="\${args[\${#args[@]}-1]}"
  case "$sql" in
    *"MAX(id)"*) echo "7" ;;
    *"FROM schema_migrations"*) echo "7" ;;
    *"FROM runs WHERE ended_at IS NULL"*) echo "0" ;;
    *"FROM runs"*) echo "1" ;;
    *"FROM run_events"*) echo "2" ;;
    *"FROM commands"*) echo "1" ;;
    *"FROM audit_log"*) echo "3" ;;
    *"FROM work_items WHERE active"*) echo "0" ;;
    *"FROM work_items"*) echo "1" ;;
    *"FROM jira_outbox_operations"*) echo "1" ;;
    *"FROM jira_work_item_sync_states"*) echo "1" ;;
    *"FROM publication_requests"*) echo "1" ;;
    *"FROM publication_receipts"*) echo "1" ;;
    *"FROM checkpoint_artifacts"*) echo "0" ;;
    *"FROM checkpoints"*) echo "0" ;;
    *) echo "0" ;;
  esac
  exit 0
fi
if [[ "$joined" == *" node --input-type=module"* ]]; then
  script_body="$(cat)"
  if [[ "$script_body" == *"oldArtifactReadableWithRing"* ]]; then
    printf '{"oldArtifactReadableWithRing":true,"oldArtifactReadableWithPreviousOnly":true,"oldArtifactRejectedByNewActiveOnly":true,"newWriteReadableWithActiveOnly":true,"newWriteRejectedByOldOnly":true,"keyIdsDiffer":true}\\n'
  else
    printf '{"publicationArtifacts":1,"checkpointArtifacts":0,"verified":1,"failed":0,"missing":0}\\n'
  fi
  exit 0
fi
exit 0
`,
    { mode: 0o700 },
  );
  chmodSync(join(binDir, "docker"), 0o700);
}

function createFakeSshBin(binDir: string): void {
  mkdirSync(binDir, { recursive: true, mode: 0o700 });
  const sshPath = join(binDir, "ssh");
  writeFileSync(
    sshPath,
    `#!/usr/bin/env bash
set -euo pipefail
# Mock ssh for local disposable tests: verifies key-only flags and executes the remote command locally.
has_batch=false
has_id_only=false
while [ "$#" -gt 0 ]; do
  case "$1" in
    -i|-p) shift 2 ;;
    -o)
      case "$2" in
        BatchMode=yes) has_batch=true ;;
        IdentitiesOnly=yes) has_id_only=true ;;
      esac
      shift 2
      ;;
    --) shift; break ;;
    -*) shift ;;
    *) break ;;
  esac
done
if [ "$has_batch" != "true" ] || [ "$has_id_only" != "true" ]; then
  echo "mock-ssh: missing required BatchMode/IdentitiesOnly options" >&2
  exit 99
fi
shift # target user@host
exec bash -c "$*"
`,
    { mode: 0o700 },
  );
  chmodSync(sshPath, 0o700);
}

function runCmd(
  command: string,
  args: string[],
  options?: { env?: NodeJS.ProcessEnv; input?: Buffer },
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolveCmd, rejectCmd) => {
    const child = spawn(command, args, {
      env: options?.env ?? process.env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    child.stdout.on("data", (c: Buffer) => outChunks.push(c));
    child.stderr.on("data", (c: Buffer) => errChunks.push(c));
    child.on("error", rejectCmd);
    child.on("close", (code) => {
      resolveCmd({
        status: code,
        stdout: Buffer.concat(outChunks).toString("utf8"),
        stderr: Buffer.concat(errChunks).toString("utf8"),
      });
    });
    if (options?.input) {
      child.stdin.write(options.input);
    }
    child.stdin.end();
  });
}

const tempDirs: string[] = [];
const activeServers: Array<{ close: () => Promise<void> }> = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  chmodSync(dir, 0o700);
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (activeServers.length > 0) {
    const s = activeServers.pop();
    if (s) await s.close();
  }
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d) rmSync(d, { recursive: true, force: true });
  }
});

describe("Phase 5 off-host encrypted backup copy (S3 and SSH)", () => {
  it("records disabled local-only interim state when AAC_OFFHOST_ENABLED=false", async () => {
    const root = makeTempDir("aac-offhost-disabled-");
    const stateDir = join(root, "state");
    const genDir = createSyntheticGeneration(root, "20261229T033000Z");

    const res = await runCmd("bash", [OFFHOST_COPY, genDir], {
      env: {
        ...process.env,
        AAC_STATE_DIR: stateDir,
        AAC_LOG_DIR: join(stateDir, "logs"),
        AAC_OFFHOST_ENABLED: "false",
      },
    });

    expect(res.status, res.stderr).toBe(0);
    const skipped = JSON.parse(readFileSync(join(stateDir, "offhost-last-skipped.json"), "utf8"));
    expect(skipped.status).toBe("disabled");
    expect(skipped.generation).toBe("20261229T033000Z");
  });

  it("encrypts with GPG AES-256, uploads archive and .sha256 to S3 via SigV4, verifies remote checksum, and prunes only expired console objects across paginated listings", async () => {
    const root = makeTempDir("aac-offhost-s3-");
    const stateDir = join(root, "state");
    const genName = "20261229T033000Z";
    const genDir = createSyntheticGeneration(root, genName);

    const passFile = join(root, "backup-passphrase");
    writeFileSync(passFile, "unit-test-backup-passphrase-high-entropy\n", { mode: 0o600 });
    chmodSync(passFile, 0o600);

    const s3 = await startMockS3Server({ listPageSize: 2 });
    activeServers.push(s3);

    const credsFile = join(root, "offhost-s3.env");
    writeFileSync(
      credsFile,
      `AWS_ACCESS_KEY_ID=${s3.accessKey}\nAWS_SECRET_ACCESS_KEY=${s3.secretKey}\n`,
      { mode: 0o600 },
    );
    chmodSync(credsFile, 0o600);

    // Seed expired console backup, expired console manifest, recent console backup, and unrelated files.
    const prefix = "backups/console";
    const oldKey = `${prefix}/agent-actions-console-20200101T000000Z.tar.gz.gpg`;
    const oldShaKey = `${oldKey}.sha256`;
    const keepKey = `${prefix}/agent-actions-console-20990101T000000Z.tar.gz.gpg`;
    const unrelatedKey = `${prefix}/unrelated-20200101T000000Z.tar.gz.gpg`;
    const unrelatedNote = `${prefix}/notes.txt`;
    for (const k of [oldKey, oldShaKey, keepKey, unrelatedKey, unrelatedNote]) {
      s3.objects.set(k, {
        body: Buffer.from(`seed-${k}`),
        contentType: "application/octet-stream",
        etag: '"seed"',
        lastModified: "2020-01-01T00:00:00.000Z",
      });
    }

    // Also pre-seed a stale failure marker to verify success removes it.
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(stateDir, "offhost-last-failure.json"), '{"status":"failed"}\n', {
      mode: 0o600,
    });

    const res = await runCmd("bash", [OFFHOST_COPY, genDir], {
      env: {
        ...process.env,
        AAC_STATE_DIR: stateDir,
        AAC_LOG_DIR: join(stateDir, "logs"),
        AAC_OFFHOST_ENABLED: "true",
        AAC_OFFHOST_BACKEND: "s3",
        AAC_OFFHOST_S3_ENDPOINT: s3.endpoint,
        AAC_OFFHOST_S3_BUCKET: s3.bucket,
        AAC_OFFHOST_S3_PREFIX: prefix,
        AAC_OFFHOST_S3_REGION: s3.region,
        AAC_OFFHOST_S3_CREDENTIALS_FILE: credsFile,
        AAC_BACKUP_PASSPHRASE_FILE: passFile,
        AAC_BACKUP_OFFHOST_KEEP_DAYS: "30",
      },
    });

    expect(res.status, res.stderr).toBe(0);
    expect(s3.requests.length).toBeGreaterThanOrEqual(4);
    expect(s3.requests.every((r) => r.authOk)).toBe(true);

    const expectedArchive = `agent-actions-console-${genName}.tar.gz.gpg`;
    const expectedKey = `${prefix}/${expectedArchive}`;
    const expectedShaKey = `${expectedKey}.sha256`;

    const uploadedObj = s3.objects.get(expectedKey);
    const uploadedShaObj = s3.objects.get(expectedShaKey);
    expect(uploadedObj).toBeDefined();
    expect(uploadedShaObj).toBeDefined();

    const actualSha = sha256Hex(uploadedObj!.body);
    expect(uploadedObj!.metaSha256).toBe(actualSha);
    expect(uploadedShaObj!.body.toString("utf8").trim()).toBe(`${actualSha}  ${expectedArchive}`);

    // Verify encrypted object is genuinely GPG-encrypted (not plaintext tar/manifest) and decrypts cleanly.
    expect(uploadedObj!.body.includes(Buffer.from("PGDMP-synthetic-backup"))).toBe(false);
    const decCheck = await runCmd(
      "gpg",
      [
        "--batch",
        "--quiet",
        "--pinentry-mode",
        "loopback",
        "--passphrase-file",
        passFile,
        "--decrypt",
      ],
      { input: uploadedObj!.body },
    );
    expect(decCheck.status).toBe(0);

    // Scoped retention assertions across paginated listing.
    expect(s3.objects.has(oldKey)).toBe(false);
    expect(s3.objects.has(oldShaKey)).toBe(false);
    expect(s3.objects.has(expectedKey)).toBe(true);
    expect(s3.objects.has(expectedShaKey)).toBe(true);
    expect(s3.objects.has(keepKey)).toBe(true);
    expect(s3.objects.has(unrelatedKey)).toBe(true);
    expect(s3.objects.has(unrelatedNote)).toBe(true);

    // Verify content-free success state and removal of failure marker.
    expect(existsSync(join(stateDir, "offhost-last-failure.json"))).toBe(false);
    const successRaw = readFileSync(join(stateDir, "offhost-last-success.json"), "utf8");
    const success = JSON.parse(successRaw);
    expect(success.status).toBe("ok");
    expect(success.backend).toBe("s3");
    expect(success.generation).toBe(genName);
    expect(success.archive).toBe(expectedArchive);
    expect(success.sha256).toBe(actualSha);
    expect(success.prunedRemote).toBe(1);
    expect(successRaw).not.toContain(s3.secretKey);
    expect(successRaw).not.toContain(s3.accessKey);
    expect(successRaw).not.toContain(s3.endpoint);
    expect(res.stderr).not.toContain(s3.secretKey);
    expect(res.stderr).not.toContain("unit-test-backup-passphrase");
  });

  it("fails closed and records offhost-last-failure.json when S3 remote read-back checksum does not match", async () => {
    const root = makeTempDir("aac-offhost-s3-tamper-");
    const stateDir = join(root, "state");
    const genName = "20261229T033100Z";
    const genDir = createSyntheticGeneration(root, genName);

    const passFile = join(root, "backup-passphrase");
    writeFileSync(passFile, "passphrase-for-tamper-test\n", { mode: 0o600 });
    chmodSync(passFile, 0o600);

    const s3 = await startMockS3Server();
    activeServers.push(s3);
    s3.tamperGetKey = `agent-actions-console/agent-actions-console-${genName}.tar.gz.gpg`;

    const credsFile = join(root, "offhost-s3.env");
    writeFileSync(
      credsFile,
      `AWS_ACCESS_KEY_ID=${s3.accessKey}\nAWS_SECRET_ACCESS_KEY=${s3.secretKey}\n`,
      { mode: 0o600 },
    );
    chmodSync(credsFile, 0o600);

    const res = await runCmd("bash", [OFFHOST_COPY, genDir], {
      env: {
        ...process.env,
        AAC_STATE_DIR: stateDir,
        AAC_LOG_DIR: join(stateDir, "logs"),
        AAC_OFFHOST_ENABLED: "true",
        AAC_OFFHOST_BACKEND: "s3",
        AAC_OFFHOST_S3_ENDPOINT: s3.endpoint,
        AAC_OFFHOST_S3_BUCKET: s3.bucket,
        AAC_OFFHOST_S3_PREFIX: "agent-actions-console",
        AAC_OFFHOST_S3_REGION: s3.region,
        AAC_OFFHOST_S3_CREDENTIALS_FILE: credsFile,
        AAC_BACKUP_PASSPHRASE_FILE: passFile,
      },
    });

    expect(res.status).not.toBe(0);
    expect(existsSync(join(stateDir, "offhost-last-success.json"))).toBe(false);
    const failure = JSON.parse(readFileSync(join(stateDir, "offhost-last-failure.json"), "utf8"));
    expect(failure.status).toBe("failed");
    expect(failure.backend).toBe("s3");
    expect(failure.generation).toBe(genName);
  });

  it("rejects insecure S3 config (non-0600 credentials, non-HTTPS remote URL, CHANGE_ME placeholders)", async () => {
    const root = makeTempDir("aac-offhost-s3-badcfg-");
    const stateDir = join(root, "state");
    const genDir = createSyntheticGeneration(root, "20261229T033200Z");

    const passFile = join(root, "backup-passphrase");
    writeFileSync(passFile, "passphrase-for-badcfg-test\n", { mode: 0o600 });
    chmodSync(passFile, 0o600);

    const credsFile = join(root, "offhost-s3.env");
    writeFileSync(credsFile, "AWS_ACCESS_KEY_ID=abc\nAWS_SECRET_ACCESS_KEY=def\n", {
      mode: 0o644,
    });
    chmodSync(credsFile, 0o644);

    const baseEnv = {
      ...process.env,
      AAC_STATE_DIR: stateDir,
      AAC_LOG_DIR: join(stateDir, "logs"),
      AAC_OFFHOST_ENABLED: "true",
      AAC_OFFHOST_BACKEND: "s3",
      AAC_OFFHOST_S3_ENDPOINT: "https://example.r2.cloudflarestorage.com",
      AAC_OFFHOST_S3_BUCKET: "aac-backups",
      AAC_OFFHOST_S3_PREFIX: "agent-actions-console",
      AAC_OFFHOST_S3_REGION: "auto",
      AAC_OFFHOST_S3_CREDENTIALS_FILE: credsFile,
      AAC_BACKUP_PASSPHRASE_FILE: passFile,
    };

    const badMode = await runCmd("bash", [OFFHOST_COPY, genDir], { env: baseEnv });
    expect(badMode.status).not.toBe(0);

    chmodSync(credsFile, 0o600);
    const badHttp = await runCmd("bash", [OFFHOST_COPY, genDir], {
      env: { ...baseEnv, AAC_OFFHOST_S3_ENDPOINT: "http://evil.example.com" },
    });
    expect(badHttp.status).not.toBe(0);

    const badPlaceholder = await runCmd("bash", [OFFHOST_COPY, genDir], {
      env: { ...baseEnv, AAC_OFFHOST_S3_BUCKET: "CHANGE_ME_BUCKET" },
    });
    expect(badPlaceholder.status).not.toBe(0);
  });

  it("preserves SSH backend with .sha256 manifest verification and scoped remote pruning", async () => {
    const root = makeTempDir("aac-offhost-ssh-");
    const stateDir = join(root, "state");
    const remoteDir = join(root, "remote-backups");
    const binDir = join(root, "bin");
    createFakeSshBin(binDir);
    mkdirSync(remoteDir, { recursive: true, mode: 0o700 });

    const genName = "20261229T033300Z";
    const genDir = createSyntheticGeneration(root, genName);

    const keyFile = join(root, "offhost_ed25519");
    writeFileSync(keyFile, "dummy-private-key-material\n", { mode: 0o600 });
    chmodSync(keyFile, 0o600);
    const passFile = join(root, "backup-passphrase");
    writeFileSync(passFile, "passphrase-for-ssh-test\n", { mode: 0o600 });
    chmodSync(passFile, 0o600);

    // Seed an old console backup + manifest (dated 2020) and an unrelated file.
    const oldArchive = join(remoteDir, "agent-actions-console-20200101T000000Z.tar.gz.gpg");
    const oldSha = `${oldArchive}.sha256`;
    const unrelated = join(remoteDir, "keep-me.txt");
    writeFileSync(oldArchive, "old", { mode: 0o600 });
    writeFileSync(oldSha, "oldsha", { mode: 0o600 });
    writeFileSync(unrelated, "keep", { mode: 0o600 });
    execFileSync("touch", ["-d", "2020-01-01T00:00:00Z", oldArchive, oldSha, unrelated]);

    const res = await runCmd("bash", [OFFHOST_COPY, genDir], {
      env: {
        ...process.env,
        PATH: `${binDir}:${process.env.PATH ?? ""}`,
        AAC_STATE_DIR: stateDir,
        AAC_LOG_DIR: join(stateDir, "logs"),
        AAC_OFFHOST_ENABLED: "true",
        AAC_OFFHOST_BACKEND: "ssh",
        AAC_OFFHOST_SSH_USER: "backupuser",
        AAC_OFFHOST_SSH_HOST: "backup.internal",
        AAC_OFFHOST_SSH_PORT: "22",
        AAC_OFFHOST_REMOTE_DIR: remoteDir,
        AAC_OFFHOST_SSH_KEY: keyFile,
        AAC_OFFHOST_KNOWN_HOSTS: join(root, "known_hosts"),
        AAC_BACKUP_PASSPHRASE_FILE: passFile,
        AAC_BACKUP_OFFHOST_KEEP_DAYS: "30",
      },
    });

    expect(res.status, res.stderr).toBe(0);
    const expectedArchive = `agent-actions-console-${genName}.tar.gz.gpg`;
    const remoteArchivePath = join(remoteDir, expectedArchive);
    const remoteShaPath = `${remoteArchivePath}.sha256`;
    expect(existsSync(remoteArchivePath)).toBe(true);
    expect(existsSync(remoteShaPath)).toBe(true);
    const expectedSha = sha256Hex(readFileSync(remoteArchivePath));
    expect(readFileSync(remoteShaPath, "utf8").trim()).toBe(`${expectedSha}  ${expectedArchive}`);
    expect(existsSync(oldArchive)).toBe(false);
    expect(existsSync(oldSha)).toBe(false);
    expect(existsSync(unrelated)).toBe(true);

    const success = JSON.parse(readFileSync(join(stateDir, "offhost-last-success.json"), "utf8"));
    expect(success.status).toBe("ok");
    expect(success.backend).toBe("ssh");
    expect(success.sha256).toBe(expectedSha);
  });

  it("resets S3 verify-sha256 digest across mid-stream retries and reports accurate prunedRemote when S3 DELETE is denied", async () => {
    const root = makeTempDir("aac-offhost-s3-retry-prune-");
    const stateDir = join(root, "state");
    const genName = "20261229T033400Z";
    const genDir = createSyntheticGeneration(root, genName);

    const passFile = join(root, "backup-passphrase");
    writeFileSync(passFile, "passphrase-for-retry-prune\n", { mode: 0o600 });
    chmodSync(passFile, 0o600);

    const s3 = await startMockS3Server();
    activeServers.push(s3);

    const credsFile = join(root, "offhost-s3.env");
    writeFileSync(
      credsFile,
      `AWS_ACCESS_KEY_ID=${s3.accessKey}\nAWS_SECRET_ACCESS_KEY=${s3.secretKey}\n`,
      { mode: 0o600 },
    );
    chmodSync(credsFile, 0o600);

    const prefix = "agent-actions-console";
    const expectedKey = `${prefix}/agent-actions-console-${genName}.tar.gz.gpg`;
    const oldKey = `${prefix}/agent-actions-console-20200101T000000Z.tar.gz.gpg`;
    s3.objects.set(oldKey, {
      body: Buffer.from("old-bytes"),
      contentType: "application/octet-stream",
      etag: '"old"',
      lastModified: "2020-01-01T00:00:00.000Z",
    });

    // Drop the first streaming GET mid-way (forcing retry) and deny DELETE with HTTP 403.
    s3.dropFirstGetKey = expectedKey;
    s3.denyDelete = true;

    const res = await runCmd("bash", [OFFHOST_COPY, genDir], {
      env: {
        ...process.env,
        AAC_STATE_DIR: stateDir,
        AAC_LOG_DIR: join(stateDir, "logs"),
        AAC_OFFHOST_ENABLED: "true",
        AAC_OFFHOST_BACKEND: "s3",
        AAC_OFFHOST_S3_ENDPOINT: s3.endpoint,
        AAC_OFFHOST_S3_BUCKET: s3.bucket,
        AAC_OFFHOST_S3_PREFIX: prefix,
        AAC_OFFHOST_S3_REGION: s3.region,
        AAC_OFFHOST_S3_CREDENTIALS_FILE: credsFile,
        AAC_BACKUP_PASSPHRASE_FILE: passFile,
        AAC_BACKUP_OFFHOST_KEEP_DAYS: "30",
      },
    });

    expect(res.status, res.stderr).toBe(0);
    expect(res.stderr).toContain("WARN");
    const success = JSON.parse(readFileSync(join(stateDir, "offhost-last-success.json"), "utf8"));
    expect(success.status).toBe("ok");
    expect(success.prunedRemote).toBe(0);
    expect(s3.objects.has(oldKey)).toBe(true);
  });
});

describe("Phase 5 off-host fetch and restore-drill --from-offhost", () => {
  it("fetches, verifies .sha256, decrypts, and safely extracts latest and named generations from S3 and SSH", async () => {
    const root = makeTempDir("aac-offhost-fetch-");
    const stateDir = join(root, "state");
    const binDir = join(root, "bin");
    createFakePgRestoreBin(binDir);
    createFakeSshBin(binDir);

    const passFile = join(root, "backup-passphrase");
    writeFileSync(passFile, "passphrase-for-fetch-test\n", { mode: 0o600 });
    chmodSync(passFile, 0o600);

    const s3 = await startMockS3Server();
    activeServers.push(s3);

    const credsFile = join(root, "offhost-s3.env");
    writeFileSync(
      credsFile,
      `AWS_ACCESS_KEY_ID=${s3.accessKey}\nAWS_SECRET_ACCESS_KEY=${s3.secretKey}\n`,
      { mode: 0o600 },
    );
    chmodSync(credsFile, 0o600);

    const gen1 = "20261228T033000Z";
    const gen2 = "20261229T033000Z";
    const gen1Dir = createSyntheticGeneration(root, gen1);
    const gen2Dir = createSyntheticGeneration(root, gen2);

    const s3Env = {
      ...process.env,
      PATH: `${binDir}:${process.env.PATH ?? ""}`,
      AAC_STATE_DIR: stateDir,
      AAC_LOG_DIR: join(stateDir, "logs"),
      AAC_OFFHOST_ENABLED: "true",
      AAC_OFFHOST_BACKEND: "s3",
      AAC_OFFHOST_S3_ENDPOINT: s3.endpoint,
      AAC_OFFHOST_S3_BUCKET: s3.bucket,
      AAC_OFFHOST_S3_PREFIX: "agent-actions-console",
      AAC_OFFHOST_S3_REGION: s3.region,
      AAC_OFFHOST_S3_CREDENTIALS_FILE: credsFile,
      AAC_BACKUP_PASSPHRASE_FILE: passFile,
    };

    expect((await runCmd("bash", [OFFHOST_COPY, gen1Dir], { env: s3Env })).status).toBe(0);
    expect((await runCmd("bash", [OFFHOST_COPY, gen2Dir], { env: s3Env })).status).toBe(0);

    // Fetch latest -> should select gen2.
    const outLatest = join(root, "out-latest");
    const fetchLatest = await runCmd("bash", [OFFHOST_FETCH, "--out-dir", outLatest], {
      env: s3Env,
    });
    expect(fetchLatest.status, fetchLatest.stderr).toBe(0);
    const latestMeta = JSON.parse(fetchLatest.stdout.trim());
    expect(latestMeta.backend).toBe("s3");
    expect(latestMeta.generation).toBe(gen2);
    expect(latestMeta.path).toBe(join(outLatest, gen2));
    expect(existsSync(join(outLatest, gen2, "database.dump"))).toBe(true);
    expect(existsSync(join(outLatest, gen2, "artifacts.tgz"))).toBe(true);
    expect(existsSync(join(outLatest, gen2, "manifest.txt"))).toBe(true);

    // Fetch explicit older generation gen1.
    const outNamed = join(root, "out-named");
    const fetchNamed = await runCmd(
      "bash",
      [OFFHOST_FETCH, "--out-dir", outNamed, "--generation", gen1],
      { env: s3Env },
    );
    expect(fetchNamed.status, fetchNamed.stderr).toBe(0);
    const namedMeta = JSON.parse(fetchNamed.stdout.trim());
    expect(namedMeta.generation).toBe(gen1);

    // Also verify SSH fetch.
    const remoteDir = join(root, "ssh-remote");
    mkdirSync(remoteDir, { recursive: true, mode: 0o700 });
    const keyFile = join(root, "offhost_ed25519");
    writeFileSync(keyFile, "dummy-key\n", { mode: 0o600 });
    chmodSync(keyFile, 0o600);
    const sshEnv = {
      ...process.env,
      PATH: `${binDir}:${process.env.PATH ?? ""}`,
      AAC_STATE_DIR: stateDir,
      AAC_LOG_DIR: join(stateDir, "logs"),
      AAC_OFFHOST_ENABLED: "true",
      AAC_OFFHOST_BACKEND: "ssh",
      AAC_OFFHOST_SSH_USER: "backupuser",
      AAC_OFFHOST_SSH_HOST: "backup.internal",
      AAC_OFFHOST_SSH_PORT: "22",
      AAC_OFFHOST_REMOTE_DIR: remoteDir,
      AAC_OFFHOST_SSH_KEY: keyFile,
      AAC_OFFHOST_KNOWN_HOSTS: join(root, "known_hosts"),
      AAC_BACKUP_PASSPHRASE_FILE: passFile,
    };
    expect((await runCmd("bash", [OFFHOST_COPY, gen2Dir], { env: sshEnv })).status).toBe(0);
    const outSsh = join(root, "out-ssh");
    const fetchSsh = await runCmd("bash", [OFFHOST_FETCH, "--out-dir", outSsh], { env: sshEnv });
    expect(fetchSsh.status, fetchSsh.stderr).toBe(0);
    const sshMeta = JSON.parse(fetchSsh.stdout.trim());
    expect(sshMeta.backend).toBe("ssh");
    expect(sshMeta.generation).toBe(gen2);
  });

  it("fails closed on tampered checksum, wrong passphrase, or malicious tar path traversal/symlinks", async () => {
    const root = makeTempDir("aac-offhost-fetch-neg-");
    const stateDir = join(root, "state");
    const binDir = join(root, "bin");
    createFakePgRestoreBin(binDir);

    const passFile = join(root, "backup-passphrase");
    writeFileSync(passFile, "good-passphrase-123\n", { mode: 0o600 });
    chmodSync(passFile, 0o600);
    const wrongPassFile = join(root, "wrong-passphrase");
    writeFileSync(wrongPassFile, "wrong-passphrase-999\n", { mode: 0o600 });
    chmodSync(wrongPassFile, 0o600);

    const s3 = await startMockS3Server();
    activeServers.push(s3);

    const credsFile = join(root, "offhost-s3.env");
    writeFileSync(
      credsFile,
      `AWS_ACCESS_KEY_ID=${s3.accessKey}\nAWS_SECRET_ACCESS_KEY=${s3.secretKey}\n`,
      { mode: 0o600 },
    );
    chmodSync(credsFile, 0o600);

    const genName = "20261229T034000Z";
    const genDir = createSyntheticGeneration(root, genName);
    const baseEnv = {
      ...process.env,
      PATH: `${binDir}:${process.env.PATH ?? ""}`,
      AAC_STATE_DIR: stateDir,
      AAC_LOG_DIR: join(stateDir, "logs"),
      AAC_OFFHOST_ENABLED: "true",
      AAC_OFFHOST_BACKEND: "s3",
      AAC_OFFHOST_S3_ENDPOINT: s3.endpoint,
      AAC_OFFHOST_S3_BUCKET: s3.bucket,
      AAC_OFFHOST_S3_PREFIX: "agent-actions-console",
      AAC_OFFHOST_S3_REGION: s3.region,
      AAC_OFFHOST_S3_CREDENTIALS_FILE: credsFile,
      AAC_BACKUP_PASSPHRASE_FILE: passFile,
    };

    expect((await runCmd("bash", [OFFHOST_COPY, genDir], { env: baseEnv })).status).toBe(0);

    // 1) Tampered remote archive rejected before decrypt.
    const key = `agent-actions-console/agent-actions-console-${genName}.tar.gz.gpg`;
    s3.tamperGetKey = key;
    const outTamper = join(root, "out-tamper");
    const tamperRes = await runCmd("bash", [OFFHOST_FETCH, "--out-dir", outTamper], {
      env: baseEnv,
    });
    expect(tamperRes.status).not.toBe(0);
    expect(tamperRes.stderr).toContain("checksum mismatch");
    expect(existsSync(join(outTamper, genName))).toBe(false);
    s3.tamperGetKey = null;

    // 2) Wrong passphrase fails closed.
    const outWrongPass = join(root, "out-wrong-pass");
    const wrongPassRes = await runCmd("bash", [OFFHOST_FETCH, "--out-dir", outWrongPass], {
      env: { ...baseEnv, AAC_BACKUP_PASSPHRASE_FILE: wrongPassFile },
    });
    expect(wrongPassRes.status).not.toBe(0);
    expect(wrongPassRes.stderr).toContain("decryption failed");
    expect(existsSync(join(outWrongPass, genName))).toBe(false);

    // 3) Malicious tar containing path traversal (../escape.txt) fails closed even with valid SHA-256 and passphrase.
    const malTar = join(root, "malicious.tar.gz");
    const malGpg = join(root, "malicious.tar.gz.gpg");
    execFileSync("python3", [
      "-c",
      `
import io, tarfile, sys
with tarfile.open(sys.argv[1], "w:gz") as tf:
    info = tarfile.TarInfo("../escape.txt")
    data = b"pwned"
    info.size = len(data)
    tf.addfile(info, io.BytesIO(data))
`,
      malTar,
    ]);
    execFileSync("gpg", [
      "--batch",
      "--yes",
      "--quiet",
      "--pinentry-mode",
      "loopback",
      "--passphrase-file",
      passFile,
      "--symmetric",
      "--cipher-algo",
      "AES256",
      "--output",
      malGpg,
      malTar,
    ]);
    const malBytes = readFileSync(malGpg);
    const malSha = sha256Hex(malBytes);
    const archiveName = `agent-actions-console-${genName}.tar.gz.gpg`;
    s3.objects.set(key, {
      body: malBytes,
      contentType: "application/octet-stream",
      metaSha256: malSha,
      etag: '"mal"',
      lastModified: new Date().toISOString(),
    });
    s3.objects.set(`${key}.sha256`, {
      body: Buffer.from(`${malSha}  ${archiveName}\n`),
      contentType: "text/plain",
      etag: '"malsha"',
      lastModified: new Date().toISOString(),
    });

    const outMal = join(root, "out-mal");
    const malRes = await runCmd("bash", [OFFHOST_FETCH, "--out-dir", outMal], { env: baseEnv });
    expect(malRes.status).not.toBe(0);
    expect(malRes.stderr).toContain("unsafe or incomplete decrypted backup tar archive");
    expect(existsSync(join(root, "escape.txt"))).toBe(false);
    expect(existsSync(join(outMal, genName))).toBe(false);

    // 4) Malicious tar containing symlink inside generation dir fails closed.
    const symTar = join(root, "symlink.tar.gz");
    const symGpg = join(root, "symlink.tar.gz.gpg");
    execFileSync("python3", [
      "-c",
      `
import tarfile, sys
gen = sys.argv[2]
with tarfile.open(sys.argv[1], "w:gz") as tf:
    info = tarfile.TarInfo(f"{gen}/database.dump")
    info.type = tarfile.SYMTYPE
    info.linkname = "/etc/passwd"
    tf.addfile(info)
`,
      symTar,
      genName,
    ]);
    execFileSync("gpg", [
      "--batch",
      "--yes",
      "--quiet",
      "--pinentry-mode",
      "loopback",
      "--passphrase-file",
      passFile,
      "--symmetric",
      "--cipher-algo",
      "AES256",
      "--output",
      symGpg,
      symTar,
    ]);
    const symBytes = readFileSync(symGpg);
    const symSha = sha256Hex(symBytes);
    s3.objects.set(key, {
      body: symBytes,
      contentType: "application/octet-stream",
      metaSha256: symSha,
      etag: '"sym"',
      lastModified: new Date().toISOString(),
    });
    s3.objects.set(`${key}.sha256`, {
      body: Buffer.from(`${symSha}  ${archiveName}\n`),
      contentType: "text/plain",
      etag: '"symsha"',
      lastModified: new Date().toISOString(),
    });
    const outSym = join(root, "out-sym");
    const symRes = await runCmd("bash", [OFFHOST_FETCH, "--out-dir", outSym], { env: baseEnv });
    expect(symRes.status).not.toBe(0);
    expect(symRes.stderr).toContain("unsafe or incomplete decrypted backup tar archive");
    expect(existsSync(join(outSym, genName))).toBe(false);
  });

  it("runs restore-drill.sh --from-offhost against encrypted S3 backup, records content-free metadata, and cleans up temp dirs on success and failure", async () => {
    const root = makeTempDir("aac-restore-drill-offhost-");
    const stateDir = join(root, "state");
    const fakeRepo = join(root, "repo");
    const binDir = join(root, "bin");
    mkdirSync(join(fakeRepo, "deploy"), { recursive: true, mode: 0o700 });
    writeFileSync(
      join(fakeRepo, "docker-compose.yml"),
      readFileSync(resolve(ROOT, "docker-compose.yml"), "utf8"),
    );
    writeFileSync(join(fakeRepo, "deploy", "Caddyfile"), "localhost {}\n");
    const envFile = join(fakeRepo, ".env.production");
    writeFileSync(
      envFile,
      "ARTIFACT_ENCRYPTION_KEY=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=\n",
      { mode: 0o600 },
    );
    chmodSync(envFile, 0o600);
    createFakeRestoreDrillBin(binDir);

    const passFile = join(root, "backup-passphrase");
    writeFileSync(passFile, "passphrase-for-restore-drill\n", { mode: 0o600 });
    chmodSync(passFile, 0o600);

    const s3 = await startMockS3Server();
    activeServers.push(s3);

    const credsFile = join(root, "offhost-s3.env");
    writeFileSync(
      credsFile,
      `AWS_ACCESS_KEY_ID=${s3.accessKey}\nAWS_SECRET_ACCESS_KEY=${s3.secretKey}\n`,
      { mode: 0o600 },
    );
    chmodSync(credsFile, 0o600);

    const genName = "20261229T034500Z";
    const genDir = createSyntheticGeneration(root, genName);
    const drillEnv = {
      ...process.env,
      PATH: `${binDir}:${process.env.PATH ?? ""}`,
      AAC_REPO_DIR: fakeRepo,
      AAC_ENV_FILE: envFile,
      AAC_STATE_DIR: stateDir,
      AAC_LOG_DIR: join(stateDir, "logs"),
      AAC_OFFHOST_ENABLED: "true",
      AAC_OFFHOST_BACKEND: "s3",
      AAC_OFFHOST_S3_ENDPOINT: s3.endpoint,
      AAC_OFFHOST_S3_BUCKET: s3.bucket,
      AAC_OFFHOST_S3_PREFIX: "agent-actions-console",
      AAC_OFFHOST_S3_REGION: s3.region,
      AAC_OFFHOST_S3_CREDENTIALS_FILE: credsFile,
      AAC_BACKUP_PASSPHRASE_FILE: passFile,
    };

    expect((await runCmd("bash", [OFFHOST_COPY, genDir], { env: drillEnv })).status).toBe(0);
    const copySuccess = JSON.parse(readFileSync(join(stateDir, "offhost-last-success.json"), "utf8"));

    // Run restore-drill.sh --from-offhost (should succeed and clean up all drill.* temp dirs).
    const drillRes = await runCmd("bash", [RESTORE_DRILL, "--from-offhost"], { env: drillEnv });
    expect(drillRes.status, drillRes.stderr).toBe(0);

    const resultRaw = readFileSync(join(stateDir, "restore-drill-last-result.json"), "utf8");
    const result = JSON.parse(resultRaw);
    expect(result.status).toBe("ok");
    expect(result.source).toBe("offhost");
    expect(result.generation).toBe(genName);
    expect(result.offhostBackend).toBe("s3");
    expect(result.offhostArchive).toBe(`agent-actions-console-${genName}.tar.gz.gpg`);
    expect(result.offhostArchiveSha256).toBe(copySuccess.sha256);
    expect(resultRaw).not.toContain(s3.secretKey);
    expect(resultRaw).not.toContain("passphrase-for-restore-drill");

    // Verify zero leftover drill.* directories in stateDir.
    const leftoverAfterSuccess = execFileSync("find", [stateDir, "-maxdepth", "1", "-name", "drill.*"], {
      encoding: "utf8",
    }).trim();
    expect(leftoverAfterSuccess).toBe("");

    // Tamper remote archive and confirm failure also cleans up drill.* temp dirs.
    s3.tamperGetKey = `agent-actions-console/agent-actions-console-${genName}.tar.gz.gpg`;
    const failRes = await runCmd("bash", [RESTORE_DRILL, "--from-offhost"], { env: drillEnv });
    expect(failRes.status).not.toBe(0);
    const leftoverAfterFail = execFileSync("find", [stateDir, "-maxdepth", "1", "-name", "drill.*"], {
      encoding: "utf8",
    }).trim();
    expect(leftoverAfterFail).toBe("");
  });
});

describe("Phase 5 content-free alerts, recovery, and systemd OnFailure wiring", () => {
  it("delivers content-free payloads for generic, ntfy (with 0600 Bearer auth file), slack, and discord, and writes alert-last-success.json without leaking URLs or tokens", async () => {
    const root = makeTempDir("aac-alert-channels-");
    const stateDir = join(root, "state");
    const alertServer = await startMockAlertServer();
    activeServers.push(alertServer);

    const tokenFile = join(root, "alert-token");
    const bearerSecret = "tk_unit_test_private_ntfy_token_123456";
    writeFileSync(tokenFile, `${bearerSecret}\n`, { mode: 0o600 });
    chmodSync(tokenFile, 0o600);

    const baseEnv = {
      ...process.env,
      AAC_STATE_DIR: stateDir,
      AAC_LOG_DIR: join(stateDir, "logs"),
      AAC_ALERT_ENABLED: "true",
      AAC_ALERT_WEBHOOK_URL: alertServer.url,
    };

    // 1) generic
    const genericRes = await runCmd(
      "bash",
      [ALERT_SCRIPT, "send", "warning", "auth-denial-anomaly", "Authentication/authorization denials=25 in last 15 minutes (threshold=20)."],
      { env: { ...baseEnv, AAC_ALERT_CHANNEL_TYPE: "generic" } },
    );
    expect(genericRes.status, genericRes.stderr).toBe(0);
    const genericReq = alertServer.requests[0]!;
    const genericJson = JSON.parse(genericReq.rawBody) as Record<string, unknown>;
    expect(Object.keys(genericJson).sort()).toEqual([
      "check",
      "event",
      "message",
      "severity",
      "source",
      "text",
      "timestamp",
    ]);
    expect(genericJson.source).toBe("agent-actions-console");
    expect(genericJson.event).toBe("alert");
    expect(genericJson.severity).toBe("warning");
    expect(genericJson.check).toBe("auth-denial-anomaly");

    // 2) ntfy with 0600 Bearer token file
    const ntfyRes = await runCmd(
      "bash",
      [ALERT_SCRIPT, "send", "critical", "backup-failed", "Daily backup failed at stage offhost (exit 1)."],
      {
        env: {
          ...baseEnv,
          AAC_ALERT_CHANNEL_TYPE: "ntfy",
          AAC_ALERT_AUTH_TOKEN_FILE: tokenFile,
        },
      },
    );
    expect(ntfyRes.status, ntfyRes.stderr).toBe(0);
    const ntfyReq = alertServer.requests[1]!;
    expect(ntfyReq.headers.authorization).toBe(`Bearer ${bearerSecret}`);
    expect(ntfyReq.headers.title).toBe("Agent Actions Console critical");
    expect(ntfyReq.headers.priority).toBe("high");
    expect(ntfyReq.rawBody.trim()).toBe(
      "[critical] backup-failed: Daily backup failed at stage offhost (exit 1).",
    );

    // 3) slack
    const slackRes = await runCmd(
      "bash",
      [ALERT_SCRIPT, "send", "warning", "disk-usage", "Root filesystem usage=88% (warning threshold=85%)."],
      { env: { ...baseEnv, AAC_ALERT_CHANNEL_TYPE: "slack" } },
    );
    expect(slackRes.status, slackRes.stderr).toBe(0);
    const slackJson = JSON.parse(alertServer.requests[2]!.rawBody) as Record<string, unknown>;
    expect(Object.keys(slackJson)).toEqual(["text"]);
    expect(slackJson.text).toBe(
      "[AAC][warning] disk-usage: Root filesystem usage=88% (warning threshold=85%).",
    );

    // 4) discord
    const discordRes = await runCmd(
      "bash",
      [ALERT_SCRIPT, "send", "info", "offhost-age", "Latest off-host copy is 1 hours old."],
      { env: { ...baseEnv, AAC_ALERT_CHANNEL_TYPE: "discord" } },
    );
    expect(discordRes.status, discordRes.stderr).toBe(0);
    const discordJson = JSON.parse(alertServer.requests[3]!.rawBody) as Record<string, unknown>;
    expect(Object.keys(discordJson)).toEqual(["content"]);
    expect(discordJson.content).toBe(
      "[AAC][info] offhost-age: Latest off-host copy is 1 hours old.",
    );

    // Verify alert-last-success.json is content-free and never leaks URL or bearer secret.
    const stateRaw = readFileSync(join(stateDir, "alert-last-success.json"), "utf8");
    const stateJson = JSON.parse(stateRaw);
    expect(stateJson.status).toBe("ok");
    expect(stateJson.channelType).toBe("discord");
    expect(stateJson.httpStatus).toBe(200);
    expect(stateRaw).not.toContain(alertServer.url);
    expect(stateRaw).not.toContain(bearerSecret);

    const logRaw = readFileSync(join(stateDir, "logs", "alerts.log"), "utf8");
    expect(logRaw).not.toContain(alertServer.url);
    expect(logRaw).not.toContain(bearerSecret);
  });

  it("redacts accidental secret/URL patterns in alert messages and rejects non-0600 auth token files", async () => {
    const root = makeTempDir("aac-alert-redact-");
    const stateDir = join(root, "state");
    const alertServer = await startMockAlertServer();
    activeServers.push(alertServer);

    const badTokenFile = join(root, "bad-token");
    writeFileSync(badTokenFile, "secret\n", { mode: 0o644 });
    chmodSync(badTokenFile, 0o644);

    const baseEnv = {
      ...process.env,
      AAC_STATE_DIR: stateDir,
      AAC_LOG_DIR: join(stateDir, "logs"),
      AAC_ALERT_ENABLED: "true",
      AAC_ALERT_CHANNEL_TYPE: "generic",
      AAC_ALERT_WEBHOOK_URL: alertServer.url,
    };

    const badModeRes = await runCmd("bash", [ALERT_SCRIPT, "self-test"], {
      env: { ...baseEnv, AAC_ALERT_AUTH_TOKEN_FILE: badTokenFile },
    });
    expect(badModeRes.status).toBe(2);
    expect(alertServer.requests).toHaveLength(0);

    const leakMsg =
      "Check failed with Bearer abc123secret token ghp_0123456789abcdef0123456789abcdef0123 and https://user:pass@secret.example/hook";
    const redactRes = await runCmd(
      "bash",
      [ALERT_SCRIPT, "send", "warning", "redaction-check", leakMsg],
      { env: baseEnv },
    );
    expect(redactRes.status, redactRes.stderr).toBe(0);
    const body = alertServer.requests[0]!.rawBody;
    expect(body).not.toContain("abc123secret");
    expect(body).not.toContain("ghp_0123456789");
    expect(body).not.toContain("user:pass@secret.example");
    expect(body).toContain("[REDACTED]");
  });

  it("enforces cooldown, recovery notifications, AAC_ALERT_RECOVERY_ENABLED=false, failure state, self-test, and systemd-failure dedupe", async () => {
    const root = makeTempDir("aac-alert-lifecycle-");
    const stateDir = join(root, "state");
    const alertServer = await startMockAlertServer();
    activeServers.push(alertServer);

    const baseEnv = {
      ...process.env,
      AAC_STATE_DIR: stateDir,
      AAC_LOG_DIR: join(stateDir, "logs"),
      AAC_ALERT_ENABLED: "true",
      AAC_ALERT_CHANNEL_TYPE: "generic",
      AAC_ALERT_WEBHOOK_URL: alertServer.url,
      AAC_ALERT_COOLDOWN_MINUTES: "60",
      AAC_ALERT_RECOVERY_ENABLED: "true",
    };

    // First send delivers; immediate repeat is suppressed by cooldown.
    expect((await runCmd("bash", [ALERT_SCRIPT, "send", "critical", "health-public", "HTTP 503"], { env: baseEnv })).status).toBe(0);
    expect((await runCmd("bash", [ALERT_SCRIPT, "send", "critical", "health-public", "HTTP 503"], { env: baseEnv })).status).toBe(0);
    expect(alertServer.requests).toHaveLength(1);

    // systemd-failure is deduplicated within 5 minutes of an active alert.
    expect((await runCmd("bash", [ALERT_SCRIPT, "systemd-failure"], { env: baseEnv })).status).toBe(0);
    expect(alertServer.requests).toHaveLength(1);

    // Recovery sends once and clears active state; second recovery is a no-op.
    expect((await runCmd("bash", [ALERT_SCRIPT, "recovery", "health-public", "Check recovered."], { env: baseEnv })).status).toBe(0);
    expect((await runCmd("bash", [ALERT_SCRIPT, "recovery", "health-public", "Check recovered."], { env: baseEnv })).status).toBe(0);
    expect(alertServer.requests).toHaveLength(2);
    expect(JSON.parse(alertServer.requests[1]!.rawBody).event).toBe("recovery");

    // When AAC_ALERT_RECOVERY_ENABLED=false, recovery clears local active state without external POST.
    expect((await runCmd("bash", [ALERT_SCRIPT, "send", "warning", "disk-usage", "86%"], { env: baseEnv })).status).toBe(0);
    expect(alertServer.requests).toHaveLength(3);
    expect(
      (
        await runCmd("bash", [ALERT_SCRIPT, "recovery", "disk-usage", "Check recovered."], {
          env: { ...baseEnv, AAC_ALERT_RECOVERY_ENABLED: "false" },
        })
      ).status,
    ).toBe(0);
    expect(alertServer.requests).toHaveLength(3);
    expect(existsSync(join(stateDir, "alerts", "active", "disk-usage.active"))).toBe(false);

    // self-test succeeds on 200 and records failure state on 500.
    expect((await runCmd("bash", [ALERT_SCRIPT, "self-test"], { env: baseEnv })).status).toBe(0);
    expect(JSON.parse(alertServer.requests[3]!.rawBody).event).toBe("test");

    alertServer.nextStatus = 500;
    const failTest = await runCmd("bash", [ALERT_SCRIPT, "self-test"], { env: baseEnv });
    expect(failTest.status).toBe(3);
    const failState = JSON.parse(readFileSync(join(stateDir, "alert-last-failure.json"), "utf8"));
    expect(failState.status).toBe("failed");
    expect(failState.httpStatus).toBe(500);
  });

  it("wires OnFailure=agent-actions-console-alert.service on all scheduled console systemd services and invokes recovery on job success", () => {
    for (const unit of [
      "agent-actions-console-backup.service",
      "agent-actions-console-retention.service",
      "agent-actions-console-monitor.service",
    ]) {
      const content = readFileSync(resolve(ROOT, "deploy/systemd/user", unit), "utf8");
      expect(content, `${unit} must wire OnFailure`).toContain(
        "OnFailure=agent-actions-console-alert.service",
      );
      expect(content, `${unit} must load host ops.env`).toContain(
        "EnvironmentFile=-/home/acastillo/.config/agent-actions-console/ops.env",
      );
    }

    const schedBackup = readFileSync(resolve(ROOT, "scripts/ops/scheduled-backup.sh"), "utf8");
    const schedRetention = readFileSync(resolve(ROOT, "scripts/ops/scheduled-retention.sh"), "utf8");
    const monitor = readFileSync(resolve(ROOT, "scripts/ops/monitor.sh"), "utf8");
    expect(schedBackup).toContain('alert.sh" recovery "backup-failed"');
    expect(schedRetention).toContain('alert.sh" recovery "retention-failed"');
    expect(monitor).toContain("monitor-internal-error");
    expect(monitor).toContain("systemd-failure");
  });

  it("enforces cooldown on systemd-failure, refreshes active mtime during send cooldown, and never passes webhook URL or bearer token on curl argv", async () => {
    const root = makeTempDir("aac-alert-p1-fixes-");
    const stateDir = join(root, "state");
    const binDir = join(root, "bin");
    mkdirSync(binDir, { recursive: true, mode: 0o700 });
    const argvLog = join(root, "curl-argv.log");

    const realCurl = execFileSync("which", ["curl"], { encoding: "utf8" }).trim();
    writeFileSync(
      join(binDir, "curl"),
      `#!/usr/bin/env bash
printf '%s\\n' "$*" >> '${argvLog}'
exec '${realCurl}' "$@"
`,
      { mode: 0o700 },
    );
    chmodSync(join(binDir, "curl"), 0o700);

    const alertServer = await startMockAlertServer();
    activeServers.push(alertServer);

    const tokenFile = join(root, "alert-token");
    const bearerSecret = "tk_argv_isolation_secret_987654";
    writeFileSync(tokenFile, `${bearerSecret}\n`, { mode: 0o600 });
    chmodSync(tokenFile, 0o600);

    const baseEnv = {
      ...process.env,
      PATH: `${binDir}:${process.env.PATH ?? ""}`,
      AAC_STATE_DIR: stateDir,
      AAC_LOG_DIR: join(stateDir, "logs"),
      AAC_ALERT_ENABLED: "true",
      AAC_ALERT_CHANNEL_TYPE: "ntfy",
      AAC_ALERT_WEBHOOK_URL: alertServer.url,
      AAC_ALERT_AUTH_TOKEN_FILE: tokenFile,
      AAC_ALERT_COOLDOWN_MINUTES: "60",
    };

    // 1) systemd-failure honors cooldown on repeated calls (no 15-minute spam).
    expect((await runCmd("bash", [ALERT_SCRIPT, "systemd-failure"], { env: baseEnv })).status).toBe(0);
    // Age the active marker beyond 5 minutes so only cooldown suppresses a second systemd-failure.
    const sysActive = join(stateDir, "alerts", "active", "systemd-failure.active");
    execFileSync("touch", ["-d", "10 minutes ago", sysActive]);
    expect((await runCmd("bash", [ALERT_SCRIPT, "systemd-failure"], { env: baseEnv })).status).toBe(0);
    expect(alertServer.requests).toHaveLength(1);

    // 2) Cooldown-suppressed send refreshes .active mtime so immediate systemd-failure deduplicates.
    rmSync(join(stateDir, "alerts", "cooldown", "systemd-failure.alert"), { force: true });
    rmSync(sysActive, { force: true });
    expect((await runCmd("bash", [ALERT_SCRIPT, "send", "critical", "monitor-internal-error", "exit 1"], { env: baseEnv })).status).toBe(0);
    expect(alertServer.requests).toHaveLength(2);
    const monActive = join(stateDir, "alerts", "active", "monitor-internal-error.active");
    execFileSync("touch", ["-d", "10 minutes ago", monActive]);
    // Second send hits cooldown -> must touch monActive so systemd-failure sees it as recent.
    expect((await runCmd("bash", [ALERT_SCRIPT, "send", "critical", "monitor-internal-error", "exit 1"], { env: baseEnv })).status).toBe(0);
    expect((await runCmd("bash", [ALERT_SCRIPT, "systemd-failure"], { env: baseEnv })).status).toBe(0);
    expect(alertServer.requests).toHaveLength(2);

    // 3) Neither webhook URL nor bearer token appeared on curl argv.
    const capturedArgv = readFileSync(argvLog, "utf8");
    expect(capturedArgv).toContain("-K");
    expect(capturedArgv).not.toContain(alertServer.url);
    expect(capturedArgv).not.toContain(bearerSecret);
  });
});
