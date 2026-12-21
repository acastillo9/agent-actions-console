import { vi } from "vitest";
import type {
  PiContextEvent,
  PiExtensionApi,
  PiExtensionContext,
  PiToolCallEvent,
  PiToolDefinition,
  PiToolResult,
} from "../src/types.js";

export interface FakePi {
  api: PiExtensionApi;
  tools: Map<string, PiToolDefinition>;
  commands: Map<string, { description?: string; handler: (args: string, ctx: PiExtensionContext) => Promise<void> | void }>;
  contextHandlers: Array<(event: PiContextEvent, ctx: PiExtensionContext) => unknown>;
  sessionHandlers: Array<(event: unknown, ctx: PiExtensionContext) => unknown>;
  toolCallHandlers: Array<(event: PiToolCallEvent, ctx: PiExtensionContext) => unknown>;
  callTool: (name: string, params: unknown, ctx: PiExtensionContext) => Promise<PiToolResult>;
  callToolCall: (event: PiToolCallEvent, ctx: PiExtensionContext) => Promise<unknown>;
  callContext: (event: PiContextEvent, ctx: PiExtensionContext) => Promise<unknown>;
}

export function createFakePi(): FakePi {
  const tools = new Map<string, PiToolDefinition>();
  const commands = new Map<
    string,
    { description?: string; handler: (args: string, ctx: PiExtensionContext) => Promise<void> | void }
  >();
  const contextHandlers: Array<(event: PiContextEvent, ctx: PiExtensionContext) => unknown> = [];
  const sessionHandlers: Array<(event: unknown, ctx: PiExtensionContext) => unknown> = [];
  const toolCallHandlers: Array<(event: PiToolCallEvent, ctx: PiExtensionContext) => unknown> = [];

  const api = {
    on(event: string, handler: (...args: never[]) => unknown) {
      if (event === "context") contextHandlers.push(handler as never);
      else if (event === "session_start" || event === "session_compact") {
        sessionHandlers.push(handler as never);
      } else if (event === "tool_call") toolCallHandlers.push(handler as never);
      return () => undefined;
    },
    registerTool(tool: PiToolDefinition) {
      tools.set(tool.name, tool);
    },
    registerCommand(
      name: string,
      options: { description?: string; handler: (args: string, ctx: PiExtensionContext) => Promise<void> | void },
    ) {
      commands.set(name, options);
    },
  } as unknown as PiExtensionApi;

  const callTool = async (name: string, params: unknown, ctx: PiExtensionContext) => {
    const tool = tools.get(name);
    if (!tool) throw new Error(`Unknown tool ${name}`);
    return tool.execute("call-1", params, undefined, undefined, ctx);
  };
  const callContext = async (event: PiContextEvent, ctx: PiExtensionContext) => {
    let result: unknown;
    for (const handler of contextHandlers) result = await handler(event, ctx);
    return result;
  };
  const callToolCall = async (event: PiToolCallEvent, ctx: PiExtensionContext) => {
    let result: unknown;
    for (const handler of toolCallHandlers) {
      const candidate = await handler(event, ctx);
      if (candidate !== undefined) result = candidate;
    }
    return result;
  };

  return {
    api,
    tools,
    commands,
    contextHandlers,
    sessionHandlers,
    toolCallHandlers,
    callTool,
    callToolCall,
    callContext,
  };
}

export function mockContext(overrides: Partial<PiExtensionContext> = {}): PiExtensionContext & {
  ui: PiExtensionContext["ui"] & {
    select: ReturnType<typeof vi.fn>;
    confirm: ReturnType<typeof vi.fn>;
    input: ReturnType<typeof vi.fn>;
    editor: ReturnType<typeof vi.fn>;
    notify: ReturnType<typeof vi.fn>;
  };
} {
  const ui = {
    select: vi.fn(async () => undefined),
    confirm: vi.fn(async () => false),
    input: vi.fn(async () => undefined),
    editor: vi.fn(async () => undefined),
    notify: vi.fn(),
  };
  return {
    ui,
    mode: "rpc",
    hasUI: true,
    cwd: process.cwd(),
    ...overrides,
    ...(overrides.ui !== undefined ? { ui: { ...ui, ...overrides.ui } } : {}),
  } as never;
}
