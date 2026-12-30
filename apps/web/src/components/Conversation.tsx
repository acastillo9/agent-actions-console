import { useCallback, useEffect, useRef, useState } from "react";
import type { UiMessage } from "../state/run";
import { CopyButton } from "./CopyButton";
import { ChevronDown, Terminal } from "./Icons";

type FontMode = "sans" | "mono";

const NEAR_BOTTOM_THRESHOLD_PX = 48;

function formatTimestamp(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  try {
    return date.toLocaleTimeString([], {
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
  } catch {
    return iso;
  }
}

function countLines(text: string): number {
  if (text.length === 0) return 0;
  return text.split(/\r\n|\r|\n/).length;
}

export function Conversation({ messages }: { messages: UiMessage[] }) {
  const [fontMode, setFontMode] = useState<FontMode>("sans");
  const [showJumpToLatest, setShowJumpToLatest] = useState(false);
  const messagesRef = useRef<HTMLDivElement | null>(null);
  const isNearBottomRef = useRef(true);

  const lastMessage = messages[messages.length - 1];
  const scrollSignal = `${messages.length}:${lastMessage?.id ?? ""}:${lastMessage?.text.length ?? 0}:${lastMessage?.thinking.length ?? 0}:${lastMessage?.streaming ? "1" : "0"}`;

  const handleScroll = useCallback((): void => {
    const el = messagesRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    const nearBottom = distanceFromBottom <= NEAR_BOTTOM_THRESHOLD_PX;
    isNearBottomRef.current = nearBottom;
    setShowJumpToLatest(!nearBottom);
  }, []);

  useEffect(() => {
    const el = messagesRef.current;
    if (!el) {
      isNearBottomRef.current = true;
      setShowJumpToLatest(false);
      return;
    }
    if (isNearBottomRef.current) {
      el.scrollTop = el.scrollHeight;
    }
  }, [scrollSignal]);

  const handleJumpToLatest = useCallback((): void => {
    const el = messagesRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
    isNearBottomRef.current = true;
    setShowJumpToLatest(false);
  }, []);

  return (
    <section
      className={`panel conversation conversation-font-${fontMode}`}
      aria-label="Conversation"
      data-testid="conversation"
      data-font-mode={fontMode}
    >
      <div className="conversation-header">
        <div className="conversation-title-group">
          <h2>Conversation</h2>
          <span
            className="count-pill tabular-nums"
            data-testid="conversation-count"
            aria-label={`${messages.length} ${messages.length === 1 ? "message" : "messages"}`}
          >
            {messages.length}
          </span>
        </div>
        <div className="font-toggle" role="group" aria-label="Conversation typography">
          <button
            type="button"
            className={`font-toggle-button${fontMode === "sans" ? " font-toggle-button-active" : ""}`}
            aria-pressed={fontMode === "sans"}
            onClick={() => setFontMode("sans")}
          >
            Sans
          </button>
          <button
            type="button"
            className={`font-toggle-button${fontMode === "mono" ? " font-toggle-button-active" : ""}`}
            aria-pressed={fontMode === "mono"}
            onClick={() => setFontMode("mono")}
          >
            Mono
          </button>
        </div>
      </div>

      {messages.length === 0 ? (
        <p className="empty">No messages yet. Start the run and send a prompt.</p>
      ) : (
        <div className="messages-viewport">
          <div className="messages" ref={messagesRef} onScroll={handleScroll}>
            {messages.map((message) => {
              const isUser = message.role === "user";
              const thinkingLines = message.thinking ? countLines(message.thinking) : 0;
              const formattedTime = formatTimestamp(message.createdAt);

              return (
                <article
                  key={message.id}
                  className={`message message-${message.role}`}
                  data-testid={isUser ? "message-user" : "message-assistant"}
                  data-message-id={message.id}
                >
                  <header className="message-header">
                    <div className="message-author">
                      {!isUser ? (
                        <span className="message-role-icon" aria-hidden="true">
                          <Terminal size={13} />
                        </span>
                      ) : null}
                      <span
                        className={`message-badge ${isUser ? "message-badge-user" : "message-badge-assistant"}`}
                      >
                        {isUser ? "You" : "Pi"}
                      </span>
                      {message.streaming ? (
                        <span className="streaming" data-testid="streaming-indicator">
                          <span className="streaming-dot" aria-hidden="true" />
                          streaming…
                        </span>
                      ) : null}
                    </div>
                    <div className="message-meta">
                      <time
                        className="message-time tabular-nums"
                        dateTime={message.createdAt}
                        title={message.createdAt}
                      >
                        {formattedTime}
                      </time>
                      <CopyButton
                        value={message.text}
                        label={`Copy ${isUser ? "user" : "Pi"} message`}
                        className="message-copy-button"
                      />
                    </div>
                  </header>

                  {message.thinking ? (
                    <details className="thinking">
                      <summary className="thinking-summary">
                        <span className="thinking-label">Thinking</span>
                        <span className="thinking-lines tabular-nums">
                          {thinkingLines} {thinkingLines === 1 ? "line" : "lines"}
                        </span>
                      </summary>
                      <pre>{message.thinking}</pre>
                    </details>
                  ) : null}

                  <div
                    className="message-text"
                    data-testid={isUser ? "user-text" : "assistant-text"}
                  >
                    {message.text}
                  </div>

                  {message.truncated ? <p className="muted message-notice">Output truncated.</p> : null}
                  {message.errorMessage ? (
                    <p className="error message-notice" data-testid="message-error">
                      {message.errorMessage}
                    </p>
                  ) : null}
                  {message.stopReason === "aborted" ? (
                    <p className="muted message-notice">Run aborted by operator.</p>
                  ) : null}
                </article>
              );
            })}
          </div>

          {showJumpToLatest ? (
            <button
              type="button"
              className="jump-to-latest"
              data-testid="jump-to-latest"
              onClick={handleJumpToLatest}
            >
              <ChevronDown size={14} />
              <span>Jump to latest</span>
            </button>
          ) : null}
        </div>
      )}
    </section>
  );
}
