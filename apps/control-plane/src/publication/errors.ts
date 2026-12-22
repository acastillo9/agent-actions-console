import type { PublicationFailure, PublicationFailureCode } from "@agent-actions-console/protocol";

export class PublicationError extends Error {
  constructor(
    readonly code: PublicationFailureCode,
    message: string,
    readonly retryable: boolean = false,
  ) {
    super(message);
    this.name = "PublicationError";
  }
}

export function publicationError(
  code: PublicationFailureCode,
  message: string,
  retryable = false,
): PublicationError {
  return new PublicationError(code, message.slice(0, 2_000), retryable);
}

export function toPublicationFailure(error: unknown, fallbackMessage = "Publication failed"): PublicationFailure {
  if (error instanceof PublicationError) {
    return {
      code: error.code,
      message: error.message.slice(0, 2_000),
      retryable: error.retryable,
    };
  }
  return {
    code: "internal_error",
    message: (error instanceof Error ? error.message : fallbackMessage).slice(0, 2_000),
    retryable: true,
  };
}

export function isTransientHttpStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}
