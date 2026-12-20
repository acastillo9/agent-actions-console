export interface PiResponseRecord {
  type: "response";
  id?: string;
  command?: string;
  success: boolean;
  data?: unknown;
  error?: string;
}

export interface PiModelInfo {
  id?: string;
  name?: string;
  provider?: string;
}

export interface PiGetStateData {
  model?: PiModelInfo;
  thinkingLevel?: string;
  isStreaming?: boolean;
  isCompacting?: boolean;
  steeringMode?: string;
  followUpMode?: string;
  sessionFile?: string;
  sessionId?: string;
  sessionName?: string;
  autoCompactionEnabled?: boolean;
  messageCount?: number;
  pendingMessageCount?: number;
}

export interface PiGetMessagesData {
  messages: PiMessage[];
}

export interface PiGetEntriesData {
  entries: unknown[];
  leafId?: string | null;
}

export interface PiPromptData {
  disposition?: "started" | "queued" | "handled" | string;
}

export interface PiClearQueueData {
  steering?: string[];
  followUp?: string[];
}

export interface PiMessage {
  role?: string;
  content?: unknown;
  timestamp?: number;
  stopReason?: string;
  errorMessage?: string;
  toolCallId?: string;
  toolName?: string;
  isError?: boolean;
}

export interface PiAssistantMessageEvent {
  type?: string;
  contentIndex?: number;
  delta?: string;
  content?: string;
  reason?: string;
  error?: unknown;
  id?: string;
  toolName?: string;
  toolCall?: {
    id?: string;
    name?: string;
    arguments?: unknown;
  };
  message?: unknown;
}

export interface PiSessionEvent {
  type: string;
  [key: string]: unknown;
}

export interface PiExtensionUiRequest {
  type: "extension_ui_request";
  id: string;
  method: string;
  title?: string;
  message?: string;
  options?: unknown;
  placeholder?: string;
  prefill?: string;
  timeout?: number;
  notifyType?: string;
  statusKey?: string;
  statusText?: string;
  widgetKey?: string;
  widgetLines?: unknown;
  widgetPlacement?: string;
  text?: string;
}

export interface PiExtensionUiResponse {
  type: "extension_ui_response";
  id: string;
  value?: string;
  confirmed?: boolean;
  cancelled?: boolean;
}

export interface PiCommandRecord {
  type: string;
  [key: string]: unknown;
}
