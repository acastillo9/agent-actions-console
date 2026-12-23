import { z } from "zod";
import { PROTOCOL_VERSION } from "./commands.js";

export const CHECKOUT_GRANT_LIMITS = {
  maxTokenChars: 8_192,
  maxRefChars: 200,
  defaultTokenTtlMs: 60 * 60 * 1_000,
} as const;

const repositorySchema = z
  .object({
    owner: z.string().regex(/^[A-Za-z0-9_.-]{1,100}$/),
    name: z.string().regex(/^[A-Za-z0-9_.-]{1,100}$/),
    id: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  })
  .strict();

export const RunnerCheckoutGrantRequestSchema = z
  .object({
    protocolVersion: z.literal(PROTOCOL_VERSION),
    controlPlaneRunId: z.string().uuid(),
    checkoutNonce: z
      .string()
      .min(43)
      .max(128)
      .regex(/^[A-Za-z0-9_-]+$/, "checkoutNonce must be base64url"),
    repository: repositorySchema,
    ref: z
      .string()
      .min(1)
      .max(CHECKOUT_GRANT_LIMITS.maxRefChars)
      .regex(/^[A-Za-z0-9._/-]+$/)
      .refine(
        (ref) =>
          !ref.startsWith("/") &&
          !ref.endsWith("/") &&
          !ref.includes("..") &&
          !ref.includes("//"),
      ),
    githubRunId: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    githubRunAttempt: z.number().int().positive().max(10_000),
  })
  .strict();

export interface RunnerCheckoutGrantRequest {
  protocolVersion: typeof PROTOCOL_VERSION;
  controlPlaneRunId: string;
  checkoutNonce: string;
  repository: { owner: string; name: string; id: number };
  ref: string;
  githubRunId: number;
  githubRunAttempt: number;
}

export const RunnerCheckoutGrantResponseSchema = z
  .object({
    token: z
      .string()
      .min(32)
      .max(CHECKOUT_GRANT_LIMITS.maxTokenChars)
      .regex(/^[^\s]+$/, "checkout token must not contain whitespace"),
    expiresAt: z.string().min(1).max(64),
    repository: repositorySchema,
    permission: z.literal("contents:read"),
  })
  .strict();

export interface RunnerCheckoutGrantResponse {
  token: string;
  expiresAt: string;
  repository: { owner: string; name: string; id: number };
  permission: "contents:read";
}
