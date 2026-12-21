import type {
  BridgeEvent,
  BrowserCommand,
  DialogResponse,
  ErrorCode,
  StreamingMode,
} from "@agent-actions-console/protocol";
import type { DialogMethod } from "@agent-actions-console/protocol";
import type { PiExtensionUiResponse } from "./pi/types.js";

export interface CommandClientContext {
  sendDirect: (event: BridgeEvent) => void;
  /**
   * Called once replay has been sent (or when a malformed resume fails) so the
   * server can activate live delivery and flush buffered events without
   * duplicating anything replayed.
   */
  completeResume?: () => void;
}

export interface CommandHost {
  start(): Promise<unknown>;
  prompt(message: string, streamingMode?: StreamingMode): Promise<unknown>;
  steer(message: string): Promise<unknown>;
  followUp(message: string): Promise<unknown>;
  abort(clearQueue: boolean): Promise<unknown>;
  dialogResponse(requestId: string, response: DialogResponse): Promise<unknown>;
  resume(
    afterSequence: number,
    runId: string | undefined,
    client: CommandClientContext | undefined,
  ): Promise<unknown>;
  ping(nonce: string | undefined): Promise<unknown>;
  shutdown(): Promise<unknown>;
  checkpoint(reason?: string): Promise<unknown>;
}

export class RunCommandError extends Error {
  readonly code: ErrorCode;
  readonly details?: unknown;

  constructor(code: ErrorCode, message: string, details?: unknown) {
    super(message);
    this.name = "RunCommandError";
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}

export function validateDialogResponse(
  method: DialogMethod,
  response: DialogResponse,
): string | null {
  if ("cancelled" in response) {
    return response.cancelled === true ? null : "cancelled must be true when present";
  }
  if (method === "confirm") {
    if ("confirmed" in response) return null;
    return "confirm dialogs require a boolean confirmed response or cancelled: true";
  }
  if ("value" in response) return null;
  return `${method} dialogs require a string value response or cancelled: true`;
}

export function dialogResponseToPi(
  requestId: string,
  response: DialogResponse,
): PiExtensionUiResponse {
  if ("cancelled" in response) {
    return { type: "extension_ui_response", id: requestId, cancelled: true };
  }
  if ("confirmed" in response) {
    return {
      type: "extension_ui_response",
      id: requestId,
      confirmed: response.confirmed,
    };
  }
  return { type: "extension_ui_response", id: requestId, value: response.value };
}

export async function executeCommand(
  host: CommandHost,
  command: BrowserCommand,
  client: CommandClientContext | undefined,
): Promise<unknown> {
  switch (command.type) {
    case "start":
      return host.start();
    case "prompt":
      return host.prompt(command.message, command.streamingMode);
    case "steer":
      return host.steer(command.message);
    case "follow_up":
      return host.followUp(command.message);
    case "abort":
      return host.abort(command.clearQueue === true);
    case "dialog_response":
      return host.dialogResponse(command.requestId, command.response);
    case "resume":
      return host.resume(command.afterSequence, command.runId, client);
    case "ping":
      return host.ping(command.nonce);
    case "shutdown":
      return host.shutdown();
    case "checkpoint":
      return host.checkpoint(command.reason);
  }
}
