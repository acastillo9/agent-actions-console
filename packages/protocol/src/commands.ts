export const PROTOCOL_VERSION = 1 as const;
export type ProtocolVersion = typeof PROTOCOL_VERSION;

export const COMMAND_TYPES = [
  "start",
  "prompt",
  "steer",
  "follow_up",
  "abort",
  "dialog_response",
  "resume",
  "ping",
  "shutdown",
  "checkpoint",
] as const;
export type CommandType = (typeof COMMAND_TYPES)[number];

export const STREAMING_MODES = ["steer", "follow_up"] as const;
export type StreamingMode = (typeof STREAMING_MODES)[number];

export interface CommandBase<TType extends CommandType> {
  protocolVersion: ProtocolVersion;
  commandId: string;
  type: TType;
}

export type StartCommand = CommandBase<"start">;

export interface PromptCommand extends CommandBase<"prompt"> {
  message: string;
  /**
   * Required when the agent is already streaming. Never inferred implicitly.
   */
  streamingMode?: StreamingMode;
}

export interface SteerCommand extends CommandBase<"steer"> {
  message: string;
}

export interface FollowUpCommand extends CommandBase<"follow_up"> {
  message: string;
}

export interface AbortCommand extends CommandBase<"abort"> {
  clearQueue?: boolean;
}

export type DialogResponse =
  | { cancelled: true }
  | { value: string }
  | { confirmed: boolean };

export interface DialogResponseCommand extends CommandBase<"dialog_response"> {
  requestId: string;
  response: DialogResponse;
  /** Optional UI binding to the exact displayed publication candidate. Server revalidates. */
  publicationRequestId?: string;
  candidateHash?: string;
}

export interface ResumeCommand extends CommandBase<"resume"> {
  afterSequence: number;
  runId?: string;
}

export interface PingCommand extends CommandBase<"ping"> {
  nonce?: string;
}

export type ShutdownCommand = CommandBase<"shutdown">;

export interface CheckpointCommand extends CommandBase<"checkpoint"> {
  /** Optional operator-supplied reason for the run checkpoint. */
  reason?: string;
}

export type BrowserCommand =
  | StartCommand
  | PromptCommand
  | SteerCommand
  | FollowUpCommand
  | AbortCommand
  | DialogResponseCommand
  | ResumeCommand
  | PingCommand
  | ShutdownCommand
  | CheckpointCommand;

export type CommandFor<T extends CommandType> = Extract<BrowserCommand, { type: T }>;
