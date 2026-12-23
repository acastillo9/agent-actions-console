import { createHmac } from "node:crypto";

/**
 * Derives a stable, unguessable one-time dispatch binding from the control
 * plane session secret and the durable run id. It can be recomputed for
 * idempotent Jira/retry dispatches without persisting the capability value.
 */
export function checkoutNonceForRun(sessionSecret: string, runId: string): string {
  return createHmac("sha256", sessionSecret)
    .update(`checkout-dispatch:v1:${runId}`)
    .digest("base64url");
}
