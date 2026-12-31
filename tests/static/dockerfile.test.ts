import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = resolve(process.cwd());
const dockerfile = readFileSync(resolve(ROOT, "Dockerfile"), "utf8");
const compose = readFileSync(resolve(ROOT, "docker-compose.yml"), "utf8");
const proxyCompose = readFileSync(
  resolve(ROOT, "deploy/docker-compose.proxy.example.yml"),
  "utf8",
);

describe("production control-plane image and compose hardening", () => {
  it("uses a slim multi-stage build with prod-only deps, git, askpass helper, and non-root runtime", () => {
    expect(dockerfile).toMatch(/^FROM node:22\.23\.1-bookworm-slim AS builder$/m);
    expect(dockerfile).toMatch(/^FROM node:22\.23\.1-alpine AS runtime$/m);
    expect(dockerfile).toContain(
      "pnpm --filter @agent-actions-console/control-plane deploy --prod --legacy /prod/control-plane",
    );
    expect(dockerfile).toContain('org.opencontainers.image.revision="${VCS_REF}"');

    const runtimeStage = dockerfile.split(/^FROM node:22\.23\.1-alpine AS runtime$/m)[1] ?? "";
    expect(runtimeStage.length).toBeGreaterThan(0);
    expect(runtimeStage).not.toContain("corepack");
    expect(runtimeStage).not.toContain("pnpm install");
    expect(runtimeStage).toMatch(/apk add --no-cache[^\n]*\bgit\b[^\n]*\bca-certificates\b/);
    expect(runtimeStage).toContain(
      "--chmod=0755 /app/apps/control-plane/scripts/publisher-askpass.sh /app/apps/control-plane/scripts/publisher-askpass.sh",
    );
    expect(runtimeStage).toMatch(/^USER aac$/m);
    expect(runtimeStage).toContain("ENV NODE_ENV=production");
    expect(runtimeStage).toContain('CMD ["node", "apps/control-plane/dist/cli.js"]');
  });

  it("enforces healthchecks, resource caps, and pinned ingress image in Compose templates", () => {
    // restore-drill.sh rewrites single-line `build: .` in docker-compose.yml.
    expect(compose).toMatch(/^\s+build:\s+\.\s*$/m);
    expect(compose).toContain("fetch('http://127.0.0.1:4320/healthz')");
    expect(compose).toContain("mem_limit: 1g");
    expect(compose).toContain("cpus: 1.5");
    expect(compose).toContain("pids_limit: 256");
    expect(compose).toContain("read_only: true");
    expect(compose).toContain("- ALL");

    expect(proxyCompose).toContain("image: caddy:2.10.2-alpine");
    expect(proxyCompose).not.toMatch(/image:\s+caddy:2-alpine\b/);
    expect(proxyCompose).toContain("healthcheck:");
    expect(proxyCompose).toContain("mem_limit: 256m");
    expect(proxyCompose).toContain("cpus: 0.5");
    expect(proxyCompose).toContain("pids_limit: 128");
  });
});
