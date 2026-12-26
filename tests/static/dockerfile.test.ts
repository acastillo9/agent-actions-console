import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = resolve(process.cwd());
const dockerfile = readFileSync(resolve(ROOT, "Dockerfile"), "utf8");

describe("production control-plane image", () => {
  it("installs git for the fixed publisher and keeps the non-root runtime", () => {
    expect(dockerfile).toMatch(
      /apt-get install -y --no-install-recommends[^\n]*\bgit\b[^\n]*ca-certificates/,
    );
    expect(dockerfile).toContain("rm -rf /var/lib/apt/lists/*");
    expect(dockerfile).toContain(
      "chmod 0755 /app/apps/control-plane/scripts/publisher-askpass.sh",
    );
    expect(dockerfile).toMatch(/^USER aac$/m);
    expect(dockerfile).toContain("NODE_ENV=production");
    expect(dockerfile).toContain('CMD ["node", "apps/control-plane/dist/cli.js"]');
  });
});
