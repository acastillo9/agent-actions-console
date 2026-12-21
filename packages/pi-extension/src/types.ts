/**
 * Minimal structural types for the pinned Pi 1.10.0 extension API surface used
 * by this companion extension. Keeping them local lets the extension load via
 * Pi's jiti loader without requiring host packages in its own node_modules.
 */

export type PiMode = "tui" | "rpc" | "json" | "print";
export type PiDialogMethod = "select" | "confirm" | "input" | "editor";

export interface PiDialogOptions {
  timeout?: number;
  signal?: AbortSignal;
  blockedKind?: "permission" | "question" | "auth";
}

export interface PiUiContext {
  select(title: string, options: string[], opts?: PiDialogOptions): Promise<string | undefined>;
  confirm(title: string, message: string, opts?: PiDialogOptions): Promise<boolean>;
  input(title: string, placeholder?: string, opts?: PiDialogOptions): Promise<string | undefined>;
  editor(title: string, prefill?: string, opts?: PiDialogOptions): Promise<string | undefined>;
  notify(message: string, type?: "info" | "warning" | "error"): void;
}

export interface PiExtensionContext {
  ui: PiUiContext;
  mode: PiMode;
  hasUI: boolean;
  cwd: string;
}

export interface PiToolResult {
  content: Array<{ type: "text"; text: string }>;
  details?: unknown;
}

export interface PiToolDefinition {
  name: string;
  label: string;
  description: string;
  promptSnippet?: string;
  promptGuidelines?: string[];
  parameters: Record<string, unknown>;
  executionMode?: "sequential" | "parallel";
  execute(
    toolCallId: string,
    params: unknown,
    signal: AbortSignal | undefined,
    onUpdate: ((update: unknown) => void) | undefined,
    ctx: PiExtensionContext,
  ): Promise<PiToolResult>;
}

export interface PiContextEvent {
  type: "context";
  messages: Array<Record<string, unknown>>;
}

export interface PiContextResult {
  messages?: Array<Record<string, unknown>>;
}

export interface PiToolCallEvent {
  type: "tool_call";
  toolCallId: string;
  toolName: string;
  input: Record<string, unknown>;
}

export interface PiToolCallResult {
  block?: boolean;
  reason?: string;
}

export type PiCommandContext = PiExtensionContext;

export interface PiExtensionApi {
  on(event: "context", handler: (event: PiContextEvent, ctx: PiExtensionContext) => unknown): () => void;
  on(event: "session_start" | "session_compact", handler: (event: unknown, ctx: PiExtensionContext) => unknown): () => void;
  on(event: "tool_call", handler: (event: PiToolCallEvent, ctx: PiExtensionContext) => unknown): () => void;
  registerTool(tool: PiToolDefinition): void;
  registerCommand(
    name: string,
    options: {
      description?: string;
      handler: (args: string, ctx: PiCommandContext) => Promise<void> | void;
    },
  ): void;
}
