import { createSign, generateKeyPairSync, verify as cryptoVerify } from "node:crypto";

export interface TestRsaKeyPair {
  privateKeyPem: string;
  publicKeyPem: string;
  jwk: Record<string, unknown>;
  kid: string;
}

export function generateTestRsaKeyPair(kid: string = "test-key-1"): TestRsaKeyPair {
  const pair = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const privateKeyPem = pair.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const publicKeyPem = pair.publicKey.export({ type: "spki", format: "pem" }).toString();
  const jwk = pair.publicKey.export({ format: "jwk" }) as Record<string, unknown>;
  return { privateKeyPem, publicKeyPem, jwk: { ...jwk, kid, use: "sig", alg: "RS256" }, kid };
}

export function signRs256Jwt(
  privateKeyPem: string,
  kid: string,
  claims: Record<string, unknown>,
): string {
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT", kid })).toString(
    "base64url",
  );
  const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
  const signingInput = `${header}.${payload}`;
  const signer = createSign("RSA-SHA256");
  signer.update(signingInput);
  signer.end();
  const signature = signer.sign(privateKeyPem).toString("base64url");
  return `${signingInput}.${signature}`;
}

export function verifyRs256Jwt(
  publicKeyPem: string,
  token: string,
): { valid: boolean; header: Record<string, unknown>; payload: Record<string, unknown> } {
  const parts = token.split(".");
  if (parts.length !== 3) return { valid: false, header: {}, payload: {} };
  const [headerPart, payloadPart, signaturePart] = parts;
  if (!headerPart || !payloadPart || !signaturePart) {
    return { valid: false, header: {}, payload: {} };
  }
  const header = JSON.parse(Buffer.from(headerPart, "base64url").toString("utf8")) as Record<string, unknown>;
  const payload = JSON.parse(Buffer.from(payloadPart, "base64url").toString("utf8")) as Record<string, unknown>;
  const valid = cryptoVerify(
    "RSA-SHA256",
    Buffer.from(`${headerPart}.${payloadPart}`),
    publicKeyPem,
    Buffer.from(signaturePart, "base64url"),
  );
  return { valid, header, payload };
}

export function baseOidcClaims(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const nowSeconds = Math.floor(Date.now() / 1000);
  const repository = typeof overrides.repository === "string" ? overrides.repository : "acastillo9/demo";
  const ref = typeof overrides.ref === "string" ? overrides.ref : "refs/heads/main";
  const workflowRef =
    typeof overrides.workflow_ref === "string"
      ? overrides.workflow_ref
      : `${repository}/.github/workflows/superpowers-agent.yml@${ref}`;
  const sha =
    typeof overrides.sha === "string"
      ? overrides.sha
      : "b".repeat(40);
  return {
    iss: "https://token.actions.githubusercontent.com",
    aud: "agent-actions-console-test",
    sub: `repo:${repository}:ref:${ref}`,
    repository,
    repository_id: "12345",
    repository_owner: "acastillo9",
    ref,
    sha,
    workflow_ref: workflowRef,
    job_workflow_ref: workflowRef,
    event_name: "workflow_dispatch",
    run_id: "1000",
    run_attempt: "1",
    jti: "unique-jti-1",
    iat: nowSeconds - 10,
    nbf: nowSeconds - 10,
    exp: nowSeconds + 300,
    ...overrides,
  };
}
