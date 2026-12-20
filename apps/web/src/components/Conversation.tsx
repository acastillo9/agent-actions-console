import type { UiMessage } from "../state/run";

export function Conversation({ messages }: { messages: UiMessage[] }) {
  return (
    <section className="panel conversation" aria-label="Conversation" data-testid="conversation">
      <h2>Conversation</h2>
      {messages.length === 0 ? (
        <p className="empty">No messages yet. Start the run and send a prompt.</p>
      ) : (
        <div className="messages">
          {messages.map((message) => (
            <article
              key={message.id}
              className={`message message-${message.role}`}
              data-testid={message.role === "user" ? "message-user" : "message-assistant"}
              data-message-id={message.id}
            >
              <header className="message-header">
                <span>{message.role === "user" ? "You" : "Pi"}</span>
                {message.streaming ? (
                  <span className="streaming" data-testid="streaming-indicator">
                    streaming…
                  </span>
                ) : null}
              </header>
              {message.thinking ? (
                <details className="thinking">
                  <summary>Thinking</summary>
                  <pre>{message.thinking}</pre>
                </details>
              ) : null}
              <div
                className="message-text"
                data-testid={message.role === "user" ? "user-text" : "assistant-text"}
              >
                {message.text}
              </div>
              {message.truncated ? <p className="muted">Output truncated.</p> : null}
              {message.errorMessage ? (
                <p className="error" data-testid="message-error">
                  {message.errorMessage}
                </p>
              ) : null}
              {message.stopReason === "aborted" ? (
                <p className="muted">Run aborted by operator.</p>
              ) : null}
            </article>
          ))}
        </div>
      )}
    </section>
  );
}
